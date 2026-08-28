# Training formats

What the platform accepts, what it does with each format, and where it stops.
Written for whoever has to answer "why didn't the agent know that?" — the
answer is nearly always in here.

Documents, images, audio, video and web pages all read today.

---

## The pipeline

```
UPLOADED → SCANNING → PARSING → CHUNKING → EMBEDDING → INDEXED
           Phase 13   Phase 14   Phase 14   Phase 17    Phase 17
                      + Phase 15 media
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
| `IMAGE`    | `.png`, `.jpg`, `.webp` | 15MB  | `image.parser.js`          |
| `AUDIO`    | `.mp3`, `.wav`, `.m4a`  | 50MB  | `media.parser.js`          |
| `VIDEO`    | `.mp4`, `.mov`, `.webm` | 50MB  | `media.parser.js` + ffmpeg |

Two more types are not uploads at all:

| Type           | Added by                | Read by                                       |
| -------------- | ----------------------- | --------------------------------------------- |
| `WEBPAGE`      | `POST /tenant/websites` | `crawl.service.js` (many pages, over minutes) |
| `HTML_SNIPPET` | `POST /tenant/html`     | `html.parser.js`                              |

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
nothing from it. A scan needs OCR, which reads images — so re-save it as a
PNG, or use a PDF that has a text layer.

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

### Images

An image in a knowledge base is one of two things, wanting opposite treatment:

- **A screenshot of a document** — its value is the text, and the text is
  _quoted_, not summarised.
- **A photograph** — its value is a _description_.

The text is read first. If there is less than `OCR_MIN_CHARS` of it, the image
is described instead. Both are kept when both exist, because a photo of a
shopfront with a sign on it is legitimately both. A description is prefixed
`Image description:` so a retrieved passage cannot be mistaken for something the
customer wrote.

Two engines, chosen by `OCR_DRIVER`:

| Driver   | Engine     | Needs      | Good at                                     |
| -------- | ---------- | ---------- | ------------------------------------------- |
| `local`  | Tesseract  | nothing    | screenshots, printed scans, invoices        |
| `vision` | your model | `VISION_*` | handwriting, photographs, awkward layouts   |
| `auto`   | either     | —          | vision when configured, Tesseract otherwise |
| `off`    | none       | —          | disabling image reading entirely            |

Tesseract runs in-process with its language data vendored in `node_modules`, so
images with text work on a deployment that has configured nothing. Only English
is vendored; another language in `OCR_LANGUAGES` is fetched from Tesseract's CDN
and therefore needs egress from the server.

An image with no readable text **and** no vision model fails, rather than being
stored as an empty document that would tell the customer their file is ready.

### Audio

Transcribed through any OpenAI-compatible `/audio/transcriptions` endpoint
(`STT_*`) — Whisper's shape, which every hosted provider copied.

**There is no local fallback, deliberately.** Running Whisper in-process means a
multi-gigabyte model or a native binary, and a CPU transcription of a 40-minute
recording takes longer than the recording. With nothing configured, audio fails
with a message naming the three variables to set.

Transcripts are stored as **timestamped paragraphs**, grouped from the
provider's segments at roughly 45 seconds or 600 characters:

```
[14:32] The returns window is thirty days from delivery, not from order.
```

The timestamp is in the passage text, not only in metadata — it is what the
model reads when it composes a citation, and metadata never reaches it. A
customer can then scrub to 14:32 and check.

### Video

`ffmpeg` extracts the audio track as mono 16kHz MP3 — what every speech model
resamples to anyway, so sending stereo 48kHz would be four times the bytes for
identical output. The transcript is then produced exactly as for audio.

`VIDEO_KEYFRAMES` stills (default 4) are taken at evenly spread timestamps and
described by the vision model, appearing inline as
`On screen at 3:20: …`. Frames are a supplement: a video is overwhelmingly its
audio, so a missing vision model produces a warning, not a failure.

ffmpeg is **detected, not bundled**. `ffmpeg-static` is an 80MB platform binary
in `node_modules` for a capability most deployments will not use, and every
distribution already packages ffmpeg. Without it, video uploads fail with a
message saying exactly that.

### Cost and latency (module 15.09)

The document formats are free and fast — parsing is local and a large PDF is
seconds. Media is neither, and the difference is worth understanding before
turning it on.

| Path                | Cost driver                | Rough latency                       |
| ------------------- | -------------------------- | ----------------------------------- |
| OCR (Tesseract)     | CPU only, no per-image fee | 1–5s per image, first call ~2s more |
| OCR / caption (VLM) | per image, per token       | 2–10s per image                     |
| Transcription       | **per minute of audio**    | roughly 5–20% of the duration       |
| Video               | transcription + N images   | audio extraction adds 5–30s         |

**Transcription is billed by the minute, so the upload size limit is not a cost
control.** A 50MB file is about six hours of speech at a modest bitrate; one
person uploading a day-long conference recording can cost more than that
customer's monthly subscription. Hence `maxMediaMinutes` on the plan and
`MAX_MEDIA_MINUTES` as a platform ceiling, both applied at the start of parsing
— the first moment the duration is knowable, and still before a provider is
paid.

Two consequences worth planning for:

- **A media job occupies a worker for minutes.** With `INGESTION_CONCURRENCY=3`,
  three long recordings block every other document behind them. Raise
  concurrency, or run a separate worker for media, before offering it widely.
- **The first Tesseract call in a process is slower**, because it instantiates
  WASM and loads the language data. The worker is then reused for the process'
  lifetime.

### Correcting a transcript

A document's text is what the document says. A transcript is a guess: speech
models mishear product names, spell people's names phonetically, and turn jargon
into the nearest common word — and those errors become the passages the agent
answers from, so it repeats them confidently.

`PATCH /v1/tenant/data-sources/:id/transcript` replaces the extracted text and
rebuilds the passages from it. The **original file is untouched** — it is the
evidence, and an edit is a correction to our reading of it. Available for
`AUDIO`, `VIDEO` and `IMAGE` only; a document is refused, because "fixing" a PDF
into disagreeing with itself is not a correction.

Edited transcripts are marked `generated: 'transcript-edited'`, so the review
screen stops telling the customer to check what they have already checked.

### Web pages

One data source, many pages. A customer adds "docs.acme.com, two levels deep"
as **one** thing — they re-crawl it as one and delete it as one — so the crawl
is a single `DataSource` whose parsed document holds every page, each block
carrying the URL it came from. Each page is a level-1 heading, so a passage's
section path names the page it came from and a citation can say _which_ page
said it.

**Finding the article.** A documentation page is perhaps 15% article and 85%
navigation, sidebar, cookie banner and footer. `script`, `style`, `nav`,
`header`, `footer`, `aside`, `form` and anything marked
`role="navigation"` are dropped with their contents; then `<main>`,
`role="main"` or `<article>` is preferred over `<body>`. Without that, the
same navigation appears on all forty crawled pages and the index fills with
forty near-identical passages that outrank the real content.

**JavaScript is not run.** A page that draws its content client-side yields
nothing, and says so rather than storing an empty document. That is what
`HTML_SNIPPET` is for, along with pages behind a login.

### Crawler limits and etiquette (module 16.08)

A crawler makes requests to somebody else's server **from our IP address**. If
it misbehaves the complaint, and the block, lands on us rather than on the
customer who typed the URL.

| Limit                 | Default | Setting            |
| --------------------- | ------- | ------------------ |
| Pages per crawl       | 50      | `CRAWL_MAX_PAGES`  |
| Depth                 | 3       | `CRAWL_MAX_DEPTH`  |
| Delay between fetches | 1s      | `CRAWL_DELAY_MS`   |
| Per-page timeout      | 20s     | `CRAWL_TIMEOUT_MS` |
| Page size             | 5MB     | —                  |
| Same host only        | on      | per crawl          |

**`robots.txt` is obeyed**, and it is fetched once per origin per crawl rather
than once per page — re-reading it forty times is itself the rudeness the file
exists to prevent. The rules implemented are the ones sites actually use:
`User-agent` groups with a named group beating `*`, `Allow`/`Disallow`
with **longest match winning**, `Crawl-delay` (honoured up to 10 seconds), and
`*`/`# Training formats

What the platform accepts, what it does with each format, and where it stops.
Written for whoever has to answer "why didn't the agent know that?" — the
answer is nearly always in here.

Documents, images, audio, video and web pages all read today.

---

## The pipeline

```
UPLOADED → SCANNING → PARSING → CHUNKING → EMBEDDING → INDEXED
           Phase 13   Phase 14   Phase 14   Phase 17    Phase 17
                      + Phase 15 media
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
| `IMAGE`    | `.png`, `.jpg`, `.webp` | 15MB  | `image.parser.js`          |
| `AUDIO`    | `.mp3`, `.wav`, `.m4a`  | 50MB  | `media.parser.js`          |
| `VIDEO`    | `.mp4`, `.mov`, `.webm` | 50MB  | `media.parser.js` + ffmpeg |

Two more types are not uploads at all:

| Type           | Added by                | Read by                                       |
| -------------- | ----------------------- | --------------------------------------------- |
| `WEBPAGE`      | `POST /tenant/websites` | `crawl.service.js` (many pages, over minutes) |
| `HTML_SNIPPET` | `POST /tenant/html`     | `html.parser.js`                              |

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
nothing from it. A scan needs OCR, which reads images — so re-save it as a
PNG, or use a PDF that has a text layer.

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

### Images

An image in a knowledge base is one of two things, wanting opposite treatment:

- **A screenshot of a document** — its value is the text, and the text is
  _quoted_, not summarised.
- **A photograph** — its value is a _description_.

The text is read first. If there is less than `OCR_MIN_CHARS` of it, the image
is described instead. Both are kept when both exist, because a photo of a
shopfront with a sign on it is legitimately both. A description is prefixed
`Image description:` so a retrieved passage cannot be mistaken for something the
customer wrote.

Two engines, chosen by `OCR_DRIVER`:

| Driver   | Engine     | Needs      | Good at                                     |
| -------- | ---------- | ---------- | ------------------------------------------- |
| `local`  | Tesseract  | nothing    | screenshots, printed scans, invoices        |
| `vision` | your model | `VISION_*` | handwriting, photographs, awkward layouts   |
| `auto`   | either     | —          | vision when configured, Tesseract otherwise |
| `off`    | none       | —          | disabling image reading entirely            |

Tesseract runs in-process with its language data vendored in `node_modules`, so
images with text work on a deployment that has configured nothing. Only English
is vendored; another language in `OCR_LANGUAGES` is fetched from Tesseract's CDN
and therefore needs egress from the server.

An image with no readable text **and** no vision model fails, rather than being
stored as an empty document that would tell the customer their file is ready.

### Audio

Transcribed through any OpenAI-compatible `/audio/transcriptions` endpoint
(`STT_*`) — Whisper's shape, which every hosted provider copied.

**There is no local fallback, deliberately.** Running Whisper in-process means a
multi-gigabyte model or a native binary, and a CPU transcription of a 40-minute
recording takes longer than the recording. With nothing configured, audio fails
with a message naming the three variables to set.

Transcripts are stored as **timestamped paragraphs**, grouped from the
provider's segments at roughly 45 seconds or 600 characters:

```
[14:32] The returns window is thirty days from delivery, not from order.
```

The timestamp is in the passage text, not only in metadata — it is what the
model reads when it composes a citation, and metadata never reaches it. A
customer can then scrub to 14:32 and check.

### Video

`ffmpeg` extracts the audio track as mono 16kHz MP3 — what every speech model
resamples to anyway, so sending stereo 48kHz would be four times the bytes for
identical output. The transcript is then produced exactly as for audio.

`VIDEO_KEYFRAMES` stills (default 4) are taken at evenly spread timestamps and
described by the vision model, appearing inline as
`On screen at 3:20: …`. Frames are a supplement: a video is overwhelmingly its
audio, so a missing vision model produces a warning, not a failure.

ffmpeg is **detected, not bundled**. `ffmpeg-static` is an 80MB platform binary
in `node_modules` for a capability most deployments will not use, and every
distribution already packages ffmpeg. Without it, video uploads fail with a
message saying exactly that.

### Cost and latency (module 15.09)

The document formats are free and fast — parsing is local and a large PDF is
seconds. Media is neither, and the difference is worth understanding before
turning it on.

| Path                | Cost driver                | Rough latency                       |
| ------------------- | -------------------------- | ----------------------------------- |
| OCR (Tesseract)     | CPU only, no per-image fee | 1–5s per image, first call ~2s more |
| OCR / caption (VLM) | per image, per token       | 2–10s per image                     |
| Transcription       | **per minute of audio**    | roughly 5–20% of the duration       |
| Video               | transcription + N images   | audio extraction adds 5–30s         |

**Transcription is billed by the minute, so the upload size limit is not a cost
control.** A 50MB file is about six hours of speech at a modest bitrate; one
person uploading a day-long conference recording can cost more than that
customer's monthly subscription. Hence `maxMediaMinutes` on the plan and
`MAX_MEDIA_MINUTES` as a platform ceiling, both applied at the start of parsing
— the first moment the duration is knowable, and still before a provider is
paid.

Two consequences worth planning for:

- **A media job occupies a worker for minutes.** With `INGESTION_CONCURRENCY=3`,
  three long recordings block every other document behind them. Raise
  concurrency, or run a separate worker for media, before offering it widely.
- **The first Tesseract call in a process is slower**, because it instantiates
  WASM and loads the language data. The worker is then reused for the process'
  lifetime.

### Correcting a transcript

A document's text is what the document says. A transcript is a guess: speech
models mishear product names, spell people's names phonetically, and turn jargon
into the nearest common word — and those errors become the passages the agent
answers from, so it repeats them confidently.

`PATCH /v1/tenant/data-sources/:id/transcript` replaces the extracted text and
rebuilds the passages from it. The **original file is untouched** — it is the
evidence, and an edit is a correction to our reading of it. Available for
`AUDIO`, `VIDEO` and `IMAGE` only; a document is refused, because "fixing" a PDF
into disagreeing with itself is not a correction.

Edited transcripts are marked `generated: 'transcript-edited'`, so the review
screen stops telling the customer to check what they have already checked.

wildcards in paths. A **5xx on robots.txt means the whole site is
off-limits** — the standard's reading, and the right one: a site that is
struggling is the last one to start crawling.

The crawler identifies itself as `AgentPlatformBot`, so a site can allow or
block it specifically.

**Server-side request forgery is the real risk.** A crawler fetches a page,
follows the links inside it, and shows the customer what it found — so an SSRF
here is not a blind request, it is a read primitive with a UI attached. The
classic target is `169.254.169.254`, the cloud metadata service, which hands
credentials to anything asking from inside the network. `src/lib/url-guard.js`
therefore checks:

- **the scheme** — only http and https; no `file:`, `gopher:` or `ftp:`
- **the address, not the name** — DNS is resolved and _every_ answer must be
  public, because `evil.example.com` can have an A record of `127.0.0.1`
- **every redirect hop**, followed by hand, since a public URL that 302s to the
  metadata service passes any check done only on the first URL
- **every discovered link**, because links in a page are attacker-controlled
- **IPv4 smuggled inside IPv6** (`::ffff:127.0.0.1`, which the URL parser
  rewrites as `::ffff:7f00:1`), private, loopback, link-local, CGNAT,
  multicast and reserved ranges, and URLs carrying credentials

Not covered: a DNS rebind between the check and the connection. Closing that
needs the socket pinned to the validated address, which Node's `fetch` does not
expose.

### Re-crawling

A website changes; an uploaded PDF does not, which makes this the only source
that re-reads itself. `daily` or `weekly` per source; the sweep runs hourly so
"daily" means daily rather than drifting by up to a day. A re-crawl is a full
**replacement** — pages that no longer exist simply stop being in the result,
and their passages go when chunking replaces the set. Nothing is queued for a
source that already has a job running.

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
| `IMAGE`    | prose | 2,000  | 3,000 | 0       | one image is one passage     |
| `AUDIO`    | prose | 1,800  | 2,600 | 200     | timestamped paragraphs       |
| `VIDEO`    | prose | 1,800  | 2,600 | 200     | as audio, frames inline      |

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

- **Audio and video need configured**, and video additionally needs
  ffmpeg. Neither has a local fallback worth having. Images work with no
  configuration at all, through Tesseract.
- **Web pages** are Phase 16.
- **Embeddings and retrieval** are Phase 17. Chunks are written with their
  namespace (`t_<tenantId>:a_<agentId>`) and no vector.
- **Resumable upload.** A 45MB file on a flaky connection restarts from zero.
- **PDF tables** are read as prose. A table in a PDF is glyphs at coordinates
  with no structure at all, and reconstructing one properly needs layout
  analysis. Rows may run together.
