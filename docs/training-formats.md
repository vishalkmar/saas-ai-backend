# Training formats

What the platform accepts, what it does with each format, and where it stops.
Written for whoever has to answer "why didn't the agent know that?" — the
answer is nearly always in here.

Phase 14 covers documents. Media (image, audio, video) arrives in Phase 15 and
web pages in Phase 16; both are listed below with what they do today.

---

## The pipeline

```
UPLOADED → SCANNING → PARSING → CHUNKING → EMBEDDING → INDEXED
           Phase 13   Phase 14   Phase 14   Phase 17    Phase 17
```

Each stage is registered by the phase that implements it. **A stage nobody has
registered ends the run cleanly**, with a status message on the data source
saying what is missing. A document currently finishes at `EMBEDDING` and says
so — it does not sit in a status that will never change.

The stages, and the code:

| Stage      | Does                                     | Lives in                                          |
| ---------- | ---------------------------------------- | ------------------------------------------------- |
| `SCANNING` | malware check                            | `src/lib/virus-scan.js`                           |
| `PARSING`  | file → `ParsedDocument`, then cleaned    | `src/parsers/`, `src/services/parsing.service.js` |
| `CHUNKING` | `ParsedDocument` → `KnowledgeChunk` rows | `src/parsers/chunk.js`                            |

---

## What is accepted

The single source is `src/config/upload-types.js`. The per-type limit and the
platform ceiling (`MAX_UPLOAD_MB`, default 50MB) both apply — **the smaller
wins**.

| Type       | Extensions              | Limit | Parser                     |
| ---------- | ----------------------- | ----- | -------------------------- |
| `PDF`      | `.pdf`                  | 50MB  | `pdf.parser.js` (unpdf)    |
| `DOCX`     | `.docx`, `.doc`         | 25MB  | `docx.parser.js` (mammoth) |
| `XLSX`     | `.xlsx`, `.xls`         | 25MB  | `tabular.parser.js`        |
| `CSV`      | `.csv`, `.tsv`          | 25MB  | `tabular.parser.js`        |
| `PPTX`     | `.pptx`, `.ppt`         | 50MB  | `pptx.parser.js`           |
| `RAW_TEXT` | `.txt`, `.md`           | 10MB  | `text.parser.js`           |
| `IMAGE`    | `.png`, `.jpg`, `.webp` | 15MB  | Phase 15                   |
| `AUDIO`    | `.mp3`, `.wav`, `.m4a`  | 50MB  | Phase 15                   |
| `VIDEO`    | `.mp4`, `.mov`, `.webm` | 50MB  | Phase 15                   |

**The extension decides the type, not the MIME type.** `file.type` in a browser
is a guess from the OS registry: empty for `.md` on most machines, wrong for
`.csv` on many. A MIME type that contradicts the extension is logged, not acted
on — except in the scanner, where a file _declared_ as a PDF whose bytes are not
a PDF is refused.

Uploading is open to every member of a workspace, not only Owners. Training the
agent is the job an Editor exists to do.

---

## `ParsedDocument` — the shared format

Every parser produces the same thing: an ordered list of **blocks**, not a
string. See `src/parsers/parsed-document.js`.

| kind        | carries                                    |
| ----------- | ------------------------------------------ |
| `heading`   | `level` 1–6; starts a new section          |
| `paragraph` | ordinary prose                             |
| `list_item` | prose, on its own line                     |
| `table_row` | `cells`, plus the sheet and row it is from |
| `notes`     | speaker notes, kept apart from slide text  |

Blocks additionally carry `page`, `slide`, `sheet`, `row` and `section` —
whichever the format actually knows. **A parser never invents one to look
complete.**

`section` is the full heading path (`Refunds › Exceptions`), not the nearest
heading. "Exceptions" alone is useless as a citation.

The parsed document is written to object storage at
`tenants/<tenantId>/parsed/<dataSourceId>.json`, so re-chunking never requires
re-parsing. Reading a 40MB PDF again to change a chunk size is minutes per file.

---

## Per format

### PDF

Pages are extracted separately and never merged. The page number is the most
useful thing a PDF carries: it makes a citation checkable.

**Line rebuilding.** A PDF has no paragraphs — extraction returns one string per
_rendered_ line, and a wrapped sentence arrives as three fragments. A line is
joined to the previous one when the previous line looks like it ran out of room
(long, and not ending in sentence punctuation). A trailing hyphen is removed
when joining: `custo-\nmer` is one word, and joined naively it becomes two that
nothing will ever match.

**Headings are guessed.** A PDF has no structure, so a line is promoted to a
heading when it is numbered (`3.2 Refund window`), shouted (`SHIPPING`), or a
short Title Case line of two or more words. Depth comes from the numbering:
`3.2.1` is level 3. This is deliberately the least confident part of the
pipeline; being wrong costs a slightly wrong section path, while catching
nothing costs every passage its section.

**A PDF with no text is refused**, with a message saying it is probably a scan.
Accepting it would tell the customer their file is ready when the agent learned
nothing from it. OCR is Phase 15.

### DOCX

Uses `mammoth`, which resolves Word's named styles onto heading levels — the one
genuinely hard part, and the most valuable thing a Word document carries.
Mammoth's HTML output is walked back into blocks; its `extractRawText` is not
used because it discards the structure.

Tables become one `table_row` block per row. Mammoth's conversion warnings
(unrecognised styles, embedded objects it could not read) are surfaced to the
customer, because "why is that table missing" is otherwise unanswerable.

The document's own first heading becomes the title, falling back to the
filename: a file that opens with "Employee Handbook" has told us its title, and
`handbook-v3-FINAL.docx` has not.

### XLSX and CSV

**Each row is one block, carrying its own header:**

```
Plan: Enterprise | Price: 9999 | Seats: 25
```

A spreadsheet chunked as flowing text is useless — the header lands in the first
chunk and every other chunk is a wall of numbers. Ask "what does Enterprise
cost" and you get `9999 | 25` from a passage that never mentions a plan. The
repeated header costs tokens and is the difference between a spreadsheet that
answers questions and one that just occupies the index.

**Empty cells are resolved by reference, not by position.** A spreadsheet omits
empty cells entirely, so `A1` and `C1` arrive adjacent. Without reading each
cell's `r="C1"`, every value after a gap shifts one column left and lands under
the wrong header — `Seats: 2999`, which is confident, plausible and wrong.

**Formulas are not evaluated.** `<v>` holds the value Excel last computed, which
is what the person who saved the file saw on their screen. Evaluating them would
mean implementing a spreadsheet engine.

**The header row is skipped when the sheet starts with data** — otherwise every
row is labelled with a number (`1500: 1600`).

**CSV separators** are detected from the first line: comma, semicolon or tab.
Semicolon matters — it is the default in every European Excel locale, and such a
file read as comma-separated is one column of nonsense. Quoting is RFC 4180:
`"Mumbai, Maharashtra"` stays one field, `""` is a literal quote, and a quoted
field may contain newlines.

### PPTX

**Speaker notes are extracted and kept.** A slide says "Refunds: 30 days"; the
notes under it say "30 days from delivery, not from order. Exchanges are 60."
The slide is the headline, the notes are the content, and a deck ingested
without them is a list of headlines that answers nothing. They are labelled
`Speaker notes:` in the chunk so the model can tell them from slide text.

**Slide order comes from `presentation.xml`, not filenames.** `slide7.xml` is
the seventh slide ever created, not the seventh presented. Any deck that has
been rearranged — which is most of them — gets wrong slide numbers otherwise.

The first line of each slide is promoted to a heading (`Slide 3: Pricing`),
which gives every block on that slide a section path and gives chunking its
boundary.

### Text and Markdown

Markdown is read directly, not converted to HTML first: `#` already is a heading
level and `-` already is a list item. Fenced code blocks are preserved verbatim
— a `#` in a shell snippet is a comment, and treating it as a heading drops a
false section boundary into the middle of an example.

A binary file renamed to `.txt` decodes to replacement characters and is
refused, rather than filling the index with rubbish.

---

## Cleaning

`src/parsers/clean.js` removes what appears on every page and says nothing:
running headers, footers and page numbers.

**Repetition is the signal, not a pattern list.** A pattern list (`Page N`,
`Confidential`, `©`) misses the customer's own footer and deletes a genuine
sentence about copyright from a legal document. What identifies furniture is
that the same short line appears on most pages — a property of the document, in
any language.

The rules:

- At least **4 pages** before detection runs at all. A three-page memo can
  repeat itself legitimately.
- A line must appear on **60%** of pages.
- At most **8 words**. Longer than that and a repeated line is a repeated
  paragraph.
- Digits are flattened when comparing, so `Page 3 of 90` and `Page 4 of 90`
  match — **except in headings**, which compare verbatim. Flattening a heading
  makes `2. Refunds` and `3. Shipping` identical, and the whole numbered outline
  of the document is deleted as a running header.
- If cleaning would remove more than 60% of the document, **nothing is removed**
  and a warning is recorded. Half-emptying somebody's handbook silently is far
  worse than leaving a footer in it.

---

## Chunking

Strategy per type, in `src/config/chunking.js`. The shared rule: **prefer a
boundary the author put there over one arithmetic would**, and **never split a
block**.

| Type       | Mode  | Target | Max   | Overlap | Boundary                     |
| ---------- | ----- | ------ | ----- | ------- | ---------------------------- |
| `PDF`      | prose | 1,200  | 2,000 | 150     | headings, then size          |
| `DOCX`     | prose | 1,200  | 2,000 | 150     | headings (real, not guessed) |
| `RAW_TEXT` | prose | 1,000  | 1,800 | 120     | headings, then paragraphs    |
| `XLSX`     | row   | 1,500  | 2,400 | 0       | 20 rows, or a sheet change   |
| `CSV`      | row   | 1,500  | 2,400 | 0       | 20 rows                      |
| `PPTX`     | slide | 1,600  | 2,800 | 0       | one slide, notes included    |

Sizes are characters. Roughly four characters to a token, so 1,200 characters is
about 300 tokens — inside every embedding window, and small enough that ten
retrieved passages still leave room for the conversation.

**Overlap is zero for rows and slides.** Rows do not continue into one another,
so overlapping them repeats a whole fact for nothing. Prose needs it: the
sentence that answers a question often begins just before a boundary.

**The section path is repeated at the top of each chunk.** A retrieved passage
has no context of its own: "within 30 days" means nothing without
"Refunds › Exceptions" above it.

**A heading does not start a new chunk if the chunk so far is only headings.**
`Refund Policy` followed by `Exceptions` is a title and its subtitle, not two
sections — splitting between them produces a chunk whose entire content is
`# Refund Policy`.

**Content is hashed (SHA-256).** An unchanged passage is recognised on
re-ingest, which is what makes re-running a large document cheap rather than a
full re-index.

Re-ingesting **replaces** a document's chunks in one transaction. Appending
would leave the agent answering from text no longer in the customer's document,
and a concurrent search would otherwise see a document with half its passages.

---

## When a file cannot be read

`ParseError` (`src/parsers/parse-error.js`) is **permanent by default**. A
corrupt PDF is still corrupt in four minutes; a password-protected file still
needs a password. The ingestion runner treats permanent errors as final: one
attempt, then `DEAD`, then the customer is told. Retrying them wastes the
attempts a genuinely transient failure needs.

The message is written on the data source row and shown on the customer's
screen, so it says what is wrong with _their file_ and what to do about it.
Stack traces go to the log.

The dashboard shows the passages a document became, at
`GET /v1/tenant/data-sources/:id/content`. It is the only honest answer to "why
did it not know that?" — a document that parsed to three lines because it was a
scan is obvious there and invisible everywhere else.

---

## Limits worth knowing

- **Decompression bombs.** `.xlsx` and `.pptx` are zips. A 2MB archive can
  expand to gigabytes, and the upload limit applies to the compressed file. The
  declared uncompressed size is checked before inflating, and the actual total
  is checked again after — a declared size can lie. Cap: 400MB, 5,000 parts.
- **20,000 rows per sheet.** Excel produces sheets with a million empty rows
  effortlessly. Beyond the cap, a warning is recorded on the document.
- **XML is scanned, not parsed into a DOM.** A DOM over a 40MB spreadsheet costs
  more memory than reading text out of it needs, and an XML parser brings entity
  expansion — its own well-known way to be attacked by a document.

---

## Not yet

- **Images, audio and video** are accepted and stored but not read. Phase 15
  adds OCR, captioning and transcription. Attempting to parse one today fails
  with a message naming the capability rather than a generic error.
- **Web pages** are Phase 16.
- **Embeddings and retrieval** are Phase 17. Chunks are written with their
  namespace (`t_<tenantId>:a_<agentId>`) and no vector.
- **Resumable upload.** A 45MB file on a flaky connection restarts from zero.
- **PDF tables** are read as prose. A table in a PDF is glyphs at coordinates
  with no structure at all, and reconstructing one properly needs layout
  analysis. Rows may run together.
