# Phase 43 — Data Sync: keeping an agent in step with the customer's platform

Asked by the owner on 2026-12-11: an agent trained once goes stale as the customer's website, app
and database change; registering one Live API per GET route does not scale; and a database that is
not on the internet (reachable only over SSH) could not be used at all. Wanted: a way, per agent in
the Training Studio, for the agent to stay trained automatically — read-only.

## What was built

A **Data Sync** tab in the Training Studio, per agent, with three ways in. All of them produce
**records**: a `DataSource` of type `RECORD`, keyed by (sync, the customer's own id), parsed, chunked
and embedded by the normal pipeline — so retrieval, citations and tenant isolation need nothing new.
A record whose content hash has not changed is skipped, so a large hourly sync only pays for what
changed.

| Way in | How it works | Read-only how |
| --- | --- | --- |
| **Push API** | `PUT /v1/knowledge/records` (≤200 per call), `DELETE` by ids, `GET` to list. The customer calls it after a save, from a queue or a cron. | The **sync key** has scope `train` only (cannot chat or read conversations), is bound to one agent, and is replaced (old one revoked) when a new one is made. |
| **One URL** | One JSON endpoint of theirs (or an existing list endpoint), fetched hourly / 6-hourly / daily / by hand. Mapping: records path, id/title/text/link fields, next-page field, an auth header (encrypted). Every other field of an item is learned too. | GET only, through the SSRF guard with connect-time address checks; next pages must stay on the same origin; 10 MB per page, 50 pages, 5,000 records per run. |
| **Database** | A `SELECT` on the connected database, on a schedule; rows become records. | The existing three layers: parser-based SQL guard (allow-listed functions, only shared tables), read-only transaction, read-only DB user. |

**SSH tunnel** for the database connection (Integrations → Your own database → "Connect through an
SSH tunnel"): SSH host/port/user, private key (+ passphrase) or password — all secrets encrypted. The
SSH host must be public; the database host is resolved on the customer's server (so `localhost`
there works). The server's **host key is pinned** (SHA-256 fingerprint) on the first successful
check and every later connection must match — a changed key is refused, not silently trusted.

"Forget records that disappear from the source" removes records a URL/database run no longer sees.
Deleting a sync removes everything it brought in. Records are excluded from the Documents list and
from document counts.

Migration `20261211100000_data_sync`. Scheduler job `data-sync:run` every 10 minutes (≤10 due syncs
per sweep, one run per sync at a time).

## Verified

- `tests/integration/data-sync.test.js` (16): key once/rotation/scope boundaries, push create /
  unchanged / changed / delete, Documents list unaffected, batch and id validation, a key cannot push
  to another agent, URL preview mapping, URL sync with secret header and delete-missing, failures
  recorded not thrown, scheduler sweep, private address refused, other workspace gets 404s, deleting a
  sync forgets its records.
- `database-connector.test.js`: a database sync over real Postgres; a SELECT on an unshared table is
  refused; data unchanged after the run.
- `tenant-isolation-http.test.js` now attacks every new route; it found `preview` answering for
  another workspace's agent id (no data leaked) — fixed to 404.
- SSH tunnel checked live against a throwaway `openssh-server` container: tunnelled query works,
  host key recorded; a wrong pinned key is refused; a `DELETE` through the tunnel is refused by the
  read-only transaction; wrong SSH credentials are refused.
- Fixed on the way: the dashboard's database form was rejected (422) because the connect schema did
  not list `DATABASE`.

## Limits and decisions

- 20,000 records per agent; 200 per push call; 50,000 characters of text per record.
- A sync's work runs in the scheduler/request, not the ingestion queue; learning (embedding) is queued.
- The SDKs do not have a `records` method yet — the Data Sync tab and docs show `fetch`/`curl`.
