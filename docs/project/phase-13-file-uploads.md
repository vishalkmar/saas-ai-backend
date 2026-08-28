# Phase 13 — AI Training Studio: File Upload Infrastructure

**Goal:** a customer can put their own documents into the product, and see what
happens to each one.
**Status:** complete. All 11 modules.
**Date:** 2026-08-28

---

## What was built

### The browser uploads; this server signs and then verifies

Three steps, and the middle one does not involve the API at all:

1. `POST /v1/tenant/uploads` — the server picks the folder and the id, checks
   the type, the size and the plan's storage allowance, and signs those choices.
   A `DataSource` row is created **now**, before the file exists.
2. The browser posts the file straight to Cloudinary.
3. `POST /v1/tenant/uploads/:id/complete` — the server reads back from
   Cloudinary what actually landed and checks the allowance **again**.

Step 3 is not belt-and-braces. Step 1 trusts a number the client typed, and a
client that wants more storage than it pays for simply reports a smaller one.
The only figure worth enforcing on is the one the storage provider reports, and
that figure does not exist until the file is there.

Routing a 200MB video through Express would cost the bandwidth twice, occupy a
request worker for minutes, and hit body-size limits that exist for good
reasons — hence the direct upload. The cost is that the client reports the
result, so **the client can lie**; the signature is what constrains it. `folder`,
`public_id` and the limits are inside the signed material, so a client cannot
move its file into another customer's folder or raise its own cap.

A file that lands and then fails the real check is **deleted**. An orphaned blob
nobody has a live row for is a bill nobody can explain.

### The row exists before the file

Creating the `DataSource` up front is what makes `completeUpload` able to tell
an upload it authorised from one it did not — the id is the only thing the
client contributes, and it is scoped to the caller's tenant. It also means a
browser that dies mid-upload leaves a visible trace rather than nothing.

### Development works without a Cloudinary account

With the credentials unset, `prepareUpload` returns `strategy: 'direct'` and the
browser posts to this API instead, which stores through the local driver and
confirms in the same request. Same three steps from the client's point of view;
only the destination changes. The whole pipeline is therefore testable, and
runs on a laptop, with no third-party account.

`storage.js` gained the `cloudinaryDriver` that Phase 4 deferred to this phase,
behind the same `put`/`get`/`remove` it already had. No caller changed.

### The queue is a table; Redis is a doorbell

`ingestion_jobs` is the job. BullMQ, when `REDIS_URL` is set, only tells a
worker "there is something to do, now" instead of it finding out on the next
sweep. Everything BullMQ knows is reconstructible from the table; nothing in the
table depends on BullMQ having remembered anything.

That split is what makes Redis genuinely optional rather than
optional-until-it-matters. A customer waiting sixty seconds for a document to
start processing is a worse product. A customer whose document vanished because
Redis was flushed is a worse company.

BullMQ's own retry and backoff are deliberately unused: they would put the
attempt count in Redis while the customer-visible status lives in Postgres, and
the two disagree the first time Redis restarts. Attempts and backoff are
columns. BullMQ is told to try once.

The worker runs on **every** instance, unlike the cron jobs, which must run on
exactly one. Charging a card twice is unrecoverable; processing more documents
in parallel is the point of a queue.

### Stages are registered, and a missing one ends the run honestly

`UPLOADED → SCANNING → PARSING → CHUNKING → EMBEDDING → INDEXED`. Each stage is
registered by the phase that implements it, and the runner walks them in order.
Phase 13 registers `SCANNING`.

**A stage nobody has registered ends the run cleanly**, with a status message
naming what is missing. The alternative — leaving rows in `PARSING` with nothing
coming — is a lie in the database that looks exactly like a stuck queue, and the
person telling them apart at 2am has no way to.

### Claiming, and what happens when a worker dies

Claiming is a conditional `updateMany`: a worker takes a job only if it is still
`QUEUED`, and Postgres decides who won. The loser gets `count: 0`. A `RUNNING`
job whose claim is older than `INGESTION_LEASE_MS` is treated as a crashed
worker and may be taken over — otherwise one `kill -9` strands a customer's
document forever.

`FAILED` and `DEAD` stay distinct. "This will be retried" and "nobody is coming"
are different facts, and a queue screen showing them the same way is one where a
dead job sits unnoticed for a week. Only `DEAD` notifies the customer — telling
somebody about a failure that resolves itself two minutes later is how
notifications get muted.

An error marked `permanent` skips the retries entirely. An infected or corrupt
file will still be infected in four minutes; retrying it burns the attempts a
genuinely transient failure would need.

### Scanning, described honestly

With `CLAMAV_HOST` set this is ClamAV over clamd's INSTREAM protocol — a real
signature engine, and the intended production configuration.

Without it, it is **not** an antivirus and the code says so. It is a short list
of structural checks for what is dangerous in this product specifically:
executable magic bytes, the shebang, macro-enabled Office formats, a modern
Office extension over the legacy binary format, a declared PDF that does not
begin like one, and EICAR. It will not catch a novel payload inside a genuine
PDF. The verdict carries which engine produced it, so an operator looking at a
`clean` result can tell whether a scanner actually looked.

**A scanner that is down does not become a scanner that says "clean".** ClamAV
being unreachable holds the file for retry rather than passing it. A queue that
backs up while clamd restarts is recoverable; an unscanned file in the knowledge
base is the outcome the scanner exists to prevent.

### One catalog for what is accepted

`src/config/upload-types.js` is the single source for extensions, MIME types,
per-type size limits and Cloudinary resource types. The alternative is an
extension list in the validator, a MIME list in the signer, an `accept`
attribute in the UI and a switch in the parser — four places that drift until a
customer can upload something nothing downstream can read.

**The extension decides the type, not the MIME type.** `file.type` in a browser
is a guess from the OS registry: empty for `.md` on most machines, wrong for
`.csv` on many. A contradiction is recorded, not silently resolved either way.

Note for later: **PDFs are Cloudinary `image` resources**, not `raw`. Filing
them as raw stores them but loses page counts and thumbnails.

### The client-side queue

Dropping twelve files starts one upload, not twelve. Twelve saturates the
customer's upstream, makes every progress bar crawl, and turns one flaky
connection into twelve failures. They queue and go in order, so the first
finishes quickly and the person sees it worked.

Failed files keep their row with the server's reason. Clearing them
automatically would leave somebody who looked away with no idea that four of
their nine files never made it.

Progress uses `XMLHttpRequest` rather than `fetch` — not because `fetch` cannot
send a file, but because it cannot report how far it has got, and an upload with
no progress bar is one the customer assumes has frozen.

---

## Bugs found and fixed while testing

**`emitEvent` was called with the wrong shape.** The signature is
`emitEvent(type, payload, { tenantId })`; ingestion called it as
`emitEvent(type, { tenantId, payload })`. The tenant id was therefore
`undefined`, the service logged "a tenant-scoped event was emitted without a
tenantId", and **every training-failure notification was silently dropped**.
Nothing threw. Caught by the test that asserts a customer is actually told.

**`formatBytes(null)` returned `0 B`, `formatDuration(null)` returned `0ms`.**
`Number(null)` is `0`, which is finite, so the guard never fired. A file whose
size is not yet known read as "this file is empty", and a queued job read as
"finished instantly". Both now return `—`.

---

## Decisions worth remembering

| Decision                                            | Why                                                                       |
| --------------------------------------------------- | ------------------------------------------------------------------------- |
| Browser uploads direct; server signs                | 200MB through Express costs the bandwidth twice and blocks a worker       |
| Quota checked twice — claimed size, then real size  | The client reports its own size, so the first check is advisory           |
| `DataSource` row created before the file exists     | Gives the upload an id to report against, and a crash leaves a trace      |
| Claimed size not written to `sizeBytes`             | The quota must never be enforced on a number the client chose             |
| A rejected file is deleted from storage             | An orphan nobody has a row for is a bill nobody can explain               |
| The job row is the queue; Redis is a doorbell       | A queue that lives only in Redis loses everything when Redis is flushed   |
| BullMQ retries unused; attempts are a column        | Otherwise the count and the customer's status disagree after a restart    |
| Worker on every instance; cron on exactly one       | Double-charging is unrecoverable; double-consuming is throughput          |
| Stale claim can be taken over                       | Otherwise one `kill -9` strands a document forever                        |
| `FAILED` ≠ `DEAD`, and only `DEAD` notifies         | "Will retry" and "nobody is coming" are different facts                   |
| Infected/corrupt marked permanent, not retried      | It will still be infected in four minutes                                 |
| An unreachable scanner holds the file               | A scanner that is down must never become one that says "clean"            |
| Unregistered stage ends the run with a message      | A row stuck in PARSING is indistinguishable from a stuck queue            |
| Extension decides the type, MIME mismatch is logged | `file.type` is empty for `.md` and wrong for `.csv` on many machines      |
| One file at a time on the client                    | Twelve at once saturates the upstream and multiplies one flaky connection |
| `XMLHttpRequest` for the transfer                   | `fetch` cannot report upload progress                                     |
| Uploading is not Owner-only                         | Training the agent is the job an Editor exists to do                      |

---

## Tests

- `backend/tests/integration/ingestion.test.js` — 30 tests. The full journey
  (sign → transfer → confirm → process), plus: the quota enforced against the
  real size when the client under-reports, the discarded file not counting
  against the allowance, EICAR killing a job in one attempt rather than three,
  three concurrent workers where exactly one claims, the sweep picking up
  undispatched work, retry resetting attempts, and four cross-tenant attempts.
- `frontend/tests/upload-zone.test.jsx` — 7 tests. One file at a time on the
  wire, a failure that keeps its row, the queue continuing past a failure, the
  disabled state, and the two formatters.

**Backend: 535 tests passing** (19 files). **Frontend: 36 passing** (4 files).
Both lint clean, frontend builds.

---

## Follow-ups

- **Cloudinary is still unprovisioned.** Everything runs on the local driver,
  which refuses to start in production. Set `CLOUDINARY_CLOUD_NAME`,
  `CLOUDINARY_API_KEY` and `CLOUDINARY_API_SECRET` before deploying.
- **No ClamAV.** `CLAMAV_HOST` is blank, so the built-in structural checks run.
  Set it before going live — see the honest description above.
- **Deleted blobs are removed, soft-deleted rows are not.** A source removed by
  the customer deletes the stored file immediately. A source discarded during a
  failed upload does too. Nothing yet sweeps blobs whose row was deleted by the
  tenant retention job.
- **No resumable upload.** A 45MB video on a flaky connection restarts from
  zero. Cloudinary supports chunked upload; worth adding once real files and
  real connections are involved.
- **Parsing arrives in Phase 14.** Documents currently stop at `PARSING` with a
  message saying so. `chunkCount`, `tokenCount` and `pageCount` stay at their
  defaults until then.
- **The sweep is sequential and capped at 20.** Fine now; a workspace uploading
  hundreds of files at once will want the BullMQ path, which means Redis in
  production.
- **Brevo still rejects every send** (`401 unrecognised IP address`). The
  training-failure email is generated correctly and fails at the provider.
