# Phase 15 — AI Training Studio: Media Pipeline (Image, Audio, Video)

**Goal:** an agent that can answer from a screenshot, a recorded call and a
training video, not only from documents.
**Status:** complete. All 9 modules.
**Date:** 2026-08-28

Reference: `docs/training-formats.md`.

---

## What was built

Three parsers registered on the existing pipeline — `IMAGE`, `AUDIO`, `VIDEO` —
behind a provider seam, plus a per-plan duration limit, progress reporting on
long stages, and a screen for correcting what the machine heard.

### Images: read first, describe second

An image in a knowledge base is one of two things, wanting opposite treatment.
A screenshot of a pricing table must be **quoted** — summarised, every figure in
it is lost. A photograph of a warehouse must be **described** — transcribed, it
produces nothing.

So the text is read first, and if there is very little of it the image is
described instead. Both are kept when both exist, because a photo of a shopfront
with a sign on it is legitimately both. A description is prefixed
`Image description:` so a retrieved passage cannot be read back as something the
customer wrote.

### Tesseract, so images work with nothing configured

`tesseract.js` runs in-process with its language data vendored as a dependency.
No account, no network, no per-image cost, and it is genuinely good at the
commonest case — a screenshot of a document. A vision model is preferred when
configured, because it reads handwriting and awkward layouts far better, but it
costs money per image and needs an account.

That choice is what makes images work on a deployment that has configured
nothing at all, which is the difference between a feature and a feature flag.

### Audio: timestamps, not a wall of text

Transcription goes through any OpenAI-compatible `/audio/transcriptions`
endpoint — Whisper's shape, which every hosted provider copied, so switching
providers is three environment variables.

`verbose_json` returns timestamped segments at no extra cost, and they are worth
a great deal. Grouped into paragraph-length blocks, each keeps its start time
**in the passage text**:

```
[14:32] The returns window is thirty days from delivery, not from order.
```

In the text, not only in metadata, because that is what the model reads when it
composes a citation — and a customer can then scrub to 14:32 and check. A
transcript stored as one string throws that away and no later processing gets it
back.

**There is no local fallback for speech, deliberately.** Whisper in-process
means a multi-gigabyte model or a native binary, and a CPU transcription of a
40-minute recording takes longer than the recording. Configured, it works;
unconfigured, it says which three variables to set.

### Video: audio plus a few stills

ffmpeg pulls the audio track out as mono 16kHz MP3 — what every speech model
resamples to anyway, so stereo 48kHz would be four times the upload for
identical output. Four stills spread across the recording are described and
appear inline at their timestamps.

Frames are a supplement, not a requirement: a video is overwhelmingly its audio,
so a missing vision model produces a warning rather than losing everything that
was said.

ffmpeg is **detected, not bundled**, the way ClamAV is in Phase 13.
`ffmpeg-static` is an 80MB platform binary in `node_modules` for a capability
most deployments will not use, and every distribution already packages ffmpeg.

### A duration limit, because size is not a cost control

A 50MB file is roughly six hours of speech at a modest bitrate, and
transcription is billed **by the minute**. The upload limit therefore controls
nothing that matters: one person uploading a day-long conference recording can
cost more than that customer's monthly subscription.

`maxMediaMinutes` on the plan, `MAX_MEDIA_MINUTES` as the platform ceiling, both
applied at the start of parsing — the first moment the duration is knowable, and
still before a provider is paid. A duration that cannot be read is not treated as
a violation: the size limit has already applied, and rejecting working audio
because ffprobe was unhappy is a reason the customer cannot act on.

### Progress, because a spinner is not an answer

Transcribing a forty-minute recording is one stage that takes twenty minutes.
Without a number, the customer's screen cannot tell "working" from "stuck", and
neither can whoever they ask about it.

Stages now receive a `reportProgress(percent, note)` callback. It throttles —
otherwise describing video frames would be a database write per frame — and is
fire-and-forget, because a hiccup while reporting progress must never fail the
transcription that was going fine. The final `100` is written in `finish()`,
where it is awaited.

### Correcting a transcript

A document's text is what the document says. A transcript is a **guess**: speech
models mishear product names, spell people's names phonetically, and turn jargon
into the nearest common word. Those errors become the passages the agent answers
from, so it repeats them confidently — and "our BLOOM filter" becoming "our
bloom filter" is the kind of mistake nobody traces back to an upload three weeks
earlier.

The customer is the only person who knows what was actually said.
`PATCH /v1/tenant/data-sources/:id/transcript` replaces the extracted text and
rebuilds the passages. The **original file is untouched** — it is the evidence,
and an edit is a correction to our reading of it. Documents are refused:
"fixing" a PDF into disagreeing with itself is not a correction.

The editor is one plain textarea, not per-segment fields. Somebody correcting a
transcript reads it top to bottom fixing words as they go; a form that makes
them click into each of forty timestamped rows turns a two-minute job into a
twenty-minute one, and they stop doing it.

---

## Bugs found and fixed while building

**OCR hung forever instead of failing.** `langPath` pointed at the
`@tesseract.js-data/eng` package root; the data lives in a version subdirectory
(`4.0.0/eng.traineddata.gz`). Tesseract requests a file that is not there and
simply never finishes initialising — no error, no timeout, just a job that runs
until the lease expires. Found by running the real thing rather than trusting
the wiring; the package exports its own `langPath` and that is now what is used.

**A new plan quota did nothing.** `maxMediaMinutes` was added to the schema and
to the plan version, but not to `PLAN_QUOTAS` in `src/config/feature-flags.js`.
`getQuota` therefore returned `0`, which every caller reads as _unlimited_, and
the limit silently passed a twelve-minute recording on a five-minute plan. The
registry is the thing that makes a column a quota.

**Every provider's message was replaced with a generic one.** `parseDocument`
wraps anything that is not a `ParseError` into "This file could not be read. It
may be corrupt…". The messages most worth showing come from below the parsers —
"install ffmpeg", "set STT_BASE_URL", "this video has no audio track" — and all
of them were being thrown away, sending an operator to inspect a file when the
problem was in the deployment's configuration. Fixed with an `expose` marker and
an `exposeMessage()` helper that the lower layers use.

**A finished job reported 0% progress.** Progress is per stage and reset when
the next one starts, so after the last stage the row read `0` — indistinguishable
from a job that had not started. Now set to `100` in `finish()`, where it is
awaited rather than left to the best-effort reporter.

**`chunkCount` was missing from the data source API.** The list screen decides
whether to offer the review panel from it, so the button appeared only by
accident of a status check.

---

## Decisions worth remembering

| Decision                                          | Why                                                                         |
| ------------------------------------------------- | --------------------------------------------------------------------------- |
| Read text first, describe only if there is little | A screenshot must be quoted; a photograph must be described                 |
| Tesseract vendored and used by default            | Images work on a deployment that has configured nothing                     |
| Descriptions labelled `Image description:`        | Otherwise a generated sentence reads back as the customer's own writing     |
| No local speech fallback                          | CPU Whisper on 40 minutes takes longer than 40 minutes                      |
| Timestamps inside the passage text                | Metadata never reaches the model that writes the citation                   |
| Audio extracted as mono 16kHz                     | What every speech model resamples to; stereo is 4× the upload for nothing   |
| Frames are a supplement, their absence a warning  | A video is overwhelmingly its audio                                         |
| ffmpeg detected, not bundled                      | 80MB per platform for a capability most deployments will not use            |
| Duration limit enforced at the start of parsing   | The first moment it is knowable, and still before a provider is paid        |
| An unreadable duration is not a violation         | The size limit already applied; the customer cannot act on "ffprobe failed" |
| Progress throttled and fire-and-forget            | Reporting it must never fail the work it is reporting on                    |
| Transcripts editable, documents not               | One is a guess; the other is what the file says                             |
| The original file is never rewritten by an edit   | It is the evidence for what we read                                         |
| One textarea, not per-segment fields              | A twenty-minute form is a form nobody uses                                  |
| Lower layers mark messages with `exposeMessage`   | Their messages name the fix; the generic wrapper hides it                   |

---

## Tests

- `backend/tests/unit/media.test.js` — 22 tests. Timestamp formatting, segment
  grouping, the image read-versus-describe decision and all four of its
  outcomes, the OCR driver matrix, ffmpeg absence, media chunk strategies, and
  **one test against real Tesseract** that guards the hang described above.
- `backend/tests/integration/media-pipeline.test.js` — 14 tests. An image and a
  transcript carried to stored passages, the duration limit biting and not
  biting, an unreadable duration passing, progress reaching the queue endpoint,
  and the transcript edit replacing passages, refusing to empty one, refusing a
  document, and refusing another workspace's file.
- `tests/helpers/text-image.js` builds a real PNG from a bitmap font, so the OCR
  fixture is visible in the test rather than committed as a blob.

Speech and vision are stubbed — third parties behind an API key, same posture as
Cashfree and Brevo. Tesseract is not, because it runs in-process and had a real
regression worth guarding.

**Backend: 633 tests passing** (23 files). **Frontend: 36 passing.** Both lint
clean, frontend builds.

---

## Follow-ups

- **No speech provider is configured**, so audio and video fail with a message
  naming `STT_BASE_URL`, `STT_MODEL` and `STT_API_KEY`. Any Whisper-compatible
  endpoint works.
- **No vision model is configured**, so an image with no readable text cannot be
  described, and video frames are skipped with a warning.
- **ffmpeg is not installed on this machine**, so video fails with a message
  saying so.
- **Scanned PDFs are still refused** rather than routed through OCR. A 90-page
  scan is 90 vision calls, and the cost needs a decision nobody has made.
- **A media job occupies a worker for minutes.** With `INGESTION_CONCURRENCY=3`,
  three long recordings block every document behind them. A separate media
  worker, or a higher concurrency, is worth doing before this is offered widely.
- **Only English OCR data is vendored.** Another language in `OCR_LANGUAGES` is
  fetched from Tesseract's CDN, which needs egress — and its failure mode is the
  same silent hang that was fixed this phase.
- **Transcript edits are not versioned.** The previous text is replaced, and the
  audit log records the word counts either side but not the text itself.
- **No speaker diarisation.** A two-person call transcribes as one voice, which
  makes a recorded interview harder to use than it should be.
