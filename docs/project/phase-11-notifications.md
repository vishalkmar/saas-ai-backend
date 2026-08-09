# Phase 11 — In-App & Cross-Channel Notification System

**Goal:** one place that says what happened, and one place that decides who
hears about it and how.
**Status:** complete. All 11 modules.
**Date:** 2026-08-09

---

## What was built

Full reference in `docs/events.md`. The decisions worth repeating:

### Emitting is not sending

A caller says `emitEvent('contract.signed', {...})` and nothing more. The
notification service decides who is told and through which channels, so routing
changes without touching the twenty places that emit. An event carries a
`payload`, not a rendered message, because the same event becomes an in-app
line, an email and a webhook body with three different shapes.

### Emitting must never break the thing that emitted

The contract is signed, the invoice is paid, the workspace is live — all already
committed. Every channel is wrapped individually, so a webhook endpoint being
down does not stop the in-app notification, a failing email does not stop the
webhook, and none of them turn a successful request into a 500.

The `NotificationEvent` row is written **first and unconditionally**. Writing it
after a successful fan-out would mean the events most worth investigating — the
ones where delivery failed — are the ones with no row.

### The catalog is the floor, not a starting point

Preferences resolve personal → system default → code catalog. An event that does
not list a channel is **never** delivered on it, whatever a preference row says.
Without that, an admin could enable `WEBHOOK` on an ADMIN-scoped event and start
posting internal business to a customer's endpoint.

One preference table serves both the system default (subject null) and a
person's own choice (subject set). Two tables would mean two resolvers and a way
for them to disagree.

### Email is delegated entirely to Phase 10

That pipeline already owns suppression, idempotency, retries and the log.
Re-implementing any of it here would create two places that can disagree about
whether somebody unsubscribed.

Only three events send their own email — the ones with no owning service. A
payment receipt comes from `settleInvoice`, which knows the invoice; duplicating
it in the fan-out would send two.

### SSE, not WebSockets

The traffic is one-way. WebSockets buy bidirectional framing nothing here uses
and cost a second protocol, a second auth path, and a connection proxies treat
differently from HTTP. SSE is an HTTP response that never ends — it inherits the
auth middleware already in place and survives a proxy that only understands
HTTP.

**The stream is never the source of truth.** Every notification is a row before
it is published, so a browser that is disconnected, asleep or behind a buffering
proxy loses nothing. That is what allows the whole module to be a `Map` and a
`publish` function.

It is in-process only: a browser on instance A does not see an event emitted on
instance B until it refetches, which it does every sixty seconds.
`/v1/admin/notifications/health` reports `stream.crossInstance: false` so the
limitation is visible rather than assumed.

### Webhooks are built the way Cashfree's are

The properties that made _their_ webhooks survivable in Phase 7 are the ones our
customers need from ours:

- **The timestamp is inside the signed material.** Signing the body alone lets
  anyone who captures one delivery replay it forever.
- **`id` in the envelope** is the receiver's idempotency handle. The same
  delivery may arrive twice, and without a stable id there is no way to tell a
  retry from a second event.
- **DEAD, not FAILED**, once retries are exhausted — the difference between a
  queue and a graveyard.
- **The secret is returned once.** Every later read gives a hint; somebody who
  loses it rotates rather than reads.

`assertDeliverableUrl` is an **SSRF guard, not a formatting check**. A tenant
controls the URL and the server fetches it, so without the private-range block
`http://169.254.169.254/latest/meta-data/` turns the feature into a way to read
cloud instance credentials. Redirects are not followed, because a 302 to an
internal address would walk straight around it.

### Digesting defers the interruption, not the information

A digestible event still creates its in-app notification immediately; only the
email waits. The digest excludes anything already read — a digest full of things
you dealt with yesterday is one you stop opening.

---

## Verified

```
backend   npx eslint .   → clean
backend   npx vitest run → 485 passed (17 files; 46 new)
frontend  lint clean · 10 tests · build ✓
```

Live:

```
catalog        17 events — 5 ADMIN, 8 BOTH, 4 TENANT
               9 webhook-subscribable, 0 of them ADMIN-scoped
rendering      34 of 34 title/body pairs render on an empty payload
SSRF           169.254.169.254, localhost, 10.*, .internal, ftp: all refused
signature      verifies · tampered body false · wrong secret false
               replayed after 1 hour false
stream         publishes, closes cleanly, reports crossInstance: false
preferences    an unlisted channel cannot be enabled
scheduler      webhooks:deliver every minute · digest 08:00 · 16 jobs total
```

---

## Three things worth writing down

**Prisma cannot upsert into a compound unique containing nulls.** `upsert`
throws "Argument `tenantUserId` must not be null" on exactly the case that
matters most — the system default. Postgres would not have enforced it either,
since `NULL` is distinct from `NULL` in a unique index. `setPreference` does
`findFirst` then create-or-update instead. A duplicate is benign because every
read goes through `findFirst`; a sentinel value standing in for "nobody" would
trade a real foreign key for a magic string and be worse.

**`EventSource` cannot send an `Authorization` header.** This API takes a bearer
token in memory, not a cookie, so the client opens the stream with `fetch` and
reads the body as a stream. That costs `EventSource`'s automatic reconnect, so
the reconnect is written by hand — with a backoff that **gives up after four
tries** and leaves the sixty-second poll to carry on. A stream that reconnects
forever against a server that is down is a client hammering a server that is
down.

**The admin bell must not link to the Notification Center.** The Center
configures what _everybody_ receives; an admin's bell is their own inbox. The
first wiring sent them to the config screen, which is the obvious wrong turn and
would have read as a bug. Admin inboxes live at `/admin/my-notifications`.

---

## Deliberate decisions

| Decision                                                | Why                                                                                       |
| ------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| Emit says what happened, never what to send             | Routing changes without touching every emitter                                            |
| The event row is written first, unconditionally         | The failures worth investigating would otherwise have no row                              |
| Every channel wrapped separately                        | One broken channel must not silence the others                                            |
| The catalog is the floor for preferences                | Otherwise an admin can post ADMIN business to a customer endpoint                         |
| One preference table, subject nullable                  | Two tables means two resolvers that can disagree                                          |
| Email delegated wholly to Phase 10                      | Suppression and retries must have exactly one implementation                              |
| Only three events email from the fan-out                | The rest have an owning service that already emails; two would send two                   |
| Everyone gets admin events, minus opt-outs              | Role routing means Support cannot answer "did my payment go through"                      |
| SSE, not WebSockets                                     | The traffic is one-way; WebSockets cost a protocol for framing nothing uses               |
| The stream may drop messages                            | Every notification is a row first, so a drop costs latency, not information               |
| `X-Accel-Buffering: no`                                 | nginx buffers proxied responses; without it a stream shows nothing until the buffer fills |
| Heartbeat every 25s                                     | Under the 60s idle timeout most proxies apply                                             |
| Timestamp inside the webhook signature                  | Signing the body alone permits infinite replay                                            |
| Redirects not followed on delivery                      | A 302 to an internal address bypasses the SSRF check                                      |
| Webhook secret returned exactly once                    | It is a credential; rotation is the recovery path                                         |
| DEAD is a distinct status from FAILED                   | "Will be retried" and "nobody will ever retry this" are different facts                   |
| Digest excludes anything already read                   | Otherwise it is a list of things you have dealt with                                      |
| A dash, not a disabled switch, for unavailable channels | A switch that cannot move reads as a bug                                                  |

---

## Follow-ups

- **SSE is single-instance.** Redis pub/sub when there is a second instance.
  Reported on the admin screen rather than hidden.
- **DNS rebinding on webhook URLs** is not covered — a hostname that resolves to
  a private address at delivery time still gets through. Needs connect-time
  address checking, worth doing before this is public.
- **Six events are catalogued but not yet emitted** — `usage.quota_*` (Phase 29),
  `support.ticket_*` (Phase 31), `agent.training_*` (Phase 13). They exist so
  routing can be configured and reviewed before the phase that fires them lands.
- **No per-endpoint rate limiting.** One tenant with many events and a slow
  endpoint can occupy the delivery sweep. The per-run `limit` caps the blast
  radius; fairness is worth adding with volume.
- **Brevo still rejects every send** (Phase 3 onwards), so the digest and the
  three fan-out emails are generated correctly and fail at the provider.
