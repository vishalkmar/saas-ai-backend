# Phase 14 — AI Training Studio: Document Parsing Pipeline

**Goal:** turn the files a customer uploaded into passages an agent can answer
from, without losing the structure that makes those passages worth retrieving.
**Status:** complete. All 10 modules.
**Date:** 2026-08-28

Reference: `docs/training-formats.md`.

---

## What was built

Two stages registered on the Phase 13 pipeline — `PARSING` and `CHUNKING` — plus
a parser per format, a shared intermediate document, a cleaner and a per-type
chunking strategy. A document now runs from upload to stored `KnowledgeChunk`
rows and stops at `EMBEDDING`, which Phase 17 owns.

### Blocks, not a string

The obvious intermediate format is "the text of the document". It is also the
one that throws away exactly what the next step needs.

Chunking a PDF well means knowing which page a passage came from. Chunking a
spreadsheet well means keeping a row intact and repeating its header. Chunking a
deck well means one slide at a time with its notes attached. None of that is
recoverable from a string; all of it is trivial from a list of typed blocks.

It matters at answer time too. A citation that says "page 4" or "the Pricing
sheet, row 118" is worth far more to the person reading the agent's answer than
one that can only say "your handbook".

### Every parser produces the same shape

`DocumentBuilder` collects blocks and tracks the heading trail, so the section
path is computed in one place rather than four. `section` is the **whole path**
— `Refunds › Exceptions` — because "Exceptions" on its own is useless as a
citation.

### The parsed document is stored, not passed along

`PARSING` writes the result to object storage and `CHUNKING` reads it back. The
two could trivially be one function; they are not, because:

- **Re-chunking is common, re-parsing is expensive.** Changing the spreadsheet
  row limit means re-running every document. Reading a 40MB PDF again to do that
  is minutes per file.
- **Phase 15 needs it.** The transcript review screen shows a customer what was
  extracted before it is committed.
- **A crash between the stages loses nothing.** The retry resumes at chunking.

### Reading OOXML directly rather than adding a library

`.xlsx` and `.pptx` are zips of XML. `exceljs` was installed, evaluated and
removed: it also writes files, handles styles, formulas and charts, and brought
a transitive advisory for a capability this product does not use. Reading the
handful of parts that matter is a few hundred lines in `src/lib/ooxml.js`.

`.docx` keeps `mammoth`, which earns its place: a Word paragraph does not say "I
am a heading", it says `<w:pStyle w:val="Heading2"/>`, and resolving that means
reading `styles.xml`, following `basedOn` chains and handling the localised
style names non-English Word installs write. That is the hard part and the
valuable part.

The XML is **scanned, not parsed into a DOM** — a DOM over a 40MB spreadsheet
costs more memory than reading text out of it needs, and an XML parser brings
entity expansion, which is its own way to be attacked by a document.

### Cleaning by repetition, not by pattern

A pattern list (`Page N`, `Confidential`, `©`) misses the customer's own footer
and deletes a genuine sentence about copyright from a legal document. What
identifies a running header is that the same short line appears on most pages —
a property of the document, needing no list, working in any language.

Left in, 90 pages of "Acme — Confidential" are not merely wasteful: they are
chunked and embedded like everything else, so the index fills with near-identical
vectors competing for top-k slots, and a question about confidentiality
retrieves the footer instead of the clause.

A safety valve: if cleaning would remove more than 60% of a document, nothing is
removed and a warning is recorded. Half-emptying somebody's handbook silently is
far worse than leaving a footer in it.

### Chunking is per type, because one size fits none

The default advice — 1,000 characters with 200 of overlap — is tuned for prose
and actively wrong for the rest. A spreadsheet row is already a complete fact; a
slide is a unit its author chose; a document with headings has boundaries
somebody decided on. The shared rule is **prefer a boundary the author put there
over one arithmetic would**, and **never split a block**.

Overlap is zero for rows and slides: they do not continue into one another, so
overlapping repeats a whole fact for nothing.

Content is hashed, so an unchanged passage is recognised on re-ingest — the
difference between re-running a large document cheaply and re-indexing it.

---

## Bugs found and fixed while building

**`attr(attrs, 'id')` matched `r:id`.** `<p:sldId id="256" r:id="rId1"/>` carries
both, and a pattern treating the namespace prefix as optional returned `256`
when asked for `r:id`. The relationship never resolved, slide order fell back to
filenames, and every slide in a rearranged deck was numbered by the order it was
created. Silent, and wrong in the one field a citation depends on. Found by a
fixture that writes its parts deliberately out of order.

**A whole PDF page collapsed into one block.** Paragraphs were split on blank
lines, but PDF extraction returns one string per _rendered_ line and often no
blank lines at all. The heading, the body and the running footer fused into a
single block — so no heading was ever detected and the cleaner could not
recognise a footer that was no longer its own line.

**The numbered outline of every document was deleted as a running header.** The
cleaner flattens digits so `Page 3 of 90` and `Page 4 of 90` compare equal.
`2. Refunds` and `3. Shipping` flatten the same way, appeared on most pages, and
were removed — leaving section paths pointing at headings no longer in the text.
Headings now compare verbatim, which still catches a document title repeated on
every page.

**`2. Exchanges` was filed as a list item.** The list-item check ran before the
heading check, and both match a leading number. Every numbered heading in every
PDF became a bullet, and no passage got a section.

**Chunks whose entire content was `# Refund Policy`.** A heading closed the
current chunk unconditionally, so a title followed by a subtitle produced a
chunk containing only the title — an embedding, a top-k slot, and no answer. A
heading now closes a chunk only if that chunk contains something other than
headings.

**A chunk's section was the chapter, not the subsection.** `finalise` took the
first block carrying a section, which is the H1 — whose own path is just
`Refunds`. It now takes the first non-heading block, so the passage is labelled
with the section it is actually in.

**Deleting a document left its passages behind.** `removeDataSource` soft-deleted
the row and cancelled the jobs but never touched `KnowledgeChunk`. The agent
would have carried on answering from a file the customer believed they had
removed.

**`classify` returned via the comma operator.** `return 'heading', { level }`
evaluates to the object, so every classified line came back without a `kind`.
Caught immediately, but worth recording: it is valid JavaScript and reads as
though it works.

---

## Decisions worth remembering

| Decision                                               | Why                                                                     |
| ------------------------------------------------------ | ----------------------------------------------------------------------- |
| Blocks, not a string, as the intermediate              | Page, sheet, slide and heading are unrecoverable from text              |
| `section` is the full heading path                     | "Exceptions" alone cannot be checked against anything                   |
| Parsed document stored, not passed in memory           | Re-chunking is common; re-parsing a 40MB PDF is minutes                 |
| Extension decides the type, MIME only warns            | `file.type` is empty for `.md` and wrong for `.csv` on many machines    |
| OOXML read directly; mammoth kept for DOCX             | Word style resolution is the hard part; the rest is a few hundred lines |
| XML scanned, never parsed into a DOM                   | Memory, and entity expansion is an attack surface a document controls   |
| Furniture found by repetition, not by pattern list     | A list misses the customer's footer and deletes real content            |
| Headings compare verbatim; other blocks flatten digits | Otherwise a numbered outline is deleted as a running header             |
| Cleaning stops if it would remove >60%                 | Silently gutting a handbook is worse than leaving a footer              |
| Chunk strategy per type; never split a block           | A row, a slide and a paragraph are each already a complete unit         |
| Zero overlap for rows and slides                       | They do not continue into one another                                   |
| Section path repeated at the top of each chunk         | A retrieved passage has no context of its own                           |
| Content hashed                                         | An unchanged passage need not be re-embedded                            |
| Re-ingest replaces chunks in one transaction           | Appending leaves the agent quoting text no longer in the document       |
| `ParseError` is permanent by default                   | A corrupt file is still corrupt in four minutes                         |
| A PDF with no text is refused, not ingested empty      | "Ready" would be a lie; the agent learned nothing                       |
| Fixtures built in code, not committed as binaries      | A committed `.docx` is a blob nobody can review or regenerate           |

---

## Tests

- `backend/tests/unit/parsing.test.js` — 51 tests. Every format against a real
  file: page separation, wrapped-line rebuilding, heading detection and the
  numbered-heading-versus-bullet distinction, DOCX heading levels and table
  rows, spreadsheet gaps that would shift columns, quoted commas, semicolon
  exports, slide order under rearrangement, speaker notes, Markdown code
  fences, the cleaner's five rules, chunking per mode, and the OOXML reader's
  own `id`/`r:id` and nesting behaviour.
- `backend/tests/integration/parsing-pipeline.test.js` — 11 tests. A real file
  uploaded through HTTP and carried to stored chunks, the namespace that Phase
  17 will search on, two agents in one workspace kept apart, cross-tenant
  refusal, re-ingest replacing rather than appending, deletion removing
  passages, and a corrupt file failing once with a message a customer can act
  on.
- `tests/helpers/fixtures.js` builds genuine PDFs (pdfkit) and genuine OOXML
  zips, including Word's `styles.xml` and `numbering.xml` — without those a
  fixture passes while the heading and list paths are broken.

Phase 13's ingestion tests were updated: they asserted the pipeline stopped at
`PARSING` and used `%PDF-1.4\n…\n%%EOF` as a "PDF". Both were correct for Phase
13 and are not now — the boundary moved to `EMBEDDING`, and something genuinely
reads the file.

**Backend: 597 tests passing** (21 files). Lint clean.

---

## Follow-ups

- **PDF tables are read as prose.** A table in a PDF is glyphs at coordinates
  with no structure at all; reconstructing one needs layout analysis. Rows may
  run together.
- **PDF headings are heuristic** and always will be. The rules are tuned to be
  conservative; a document with unusual typography will get some wrong.
- **No OCR**, so a scanned PDF is refused rather than read. Phase 15.
- **`.doc` and `.xls` (the legacy binary formats) are accepted by extension but
  will fail to parse.** The scanner already rejects one wearing a `.docx` name.
  Either add a converter or stop accepting the extensions — currently a customer
  can upload one and gets a parse failure rather than an upload rejection.
- **Chunk sizes are not configurable per tenant.** Fine now; a customer with
  unusual documents may eventually want to tune them.
- **The 20,000-row cap is silent beyond a warning on the document.** Nothing
  tells an admin that a customer is hitting it.
- **Cloudinary and ClamAV are still unprovisioned** (Phase 13's follow-ups).
