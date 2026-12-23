# Events

> Phase 11 deliverable (module 11.11). Implementation: `src/config/events.js`,
> `src/services/notification.service.js`, `src/services/webhook.service.js`.

Every internal event, who hears about it, and through which channels. A test
asserts that every key in the code catalog appears in this document — the two
cannot drift.

---

## 1. What an event is

**A statement that something happened**, past tense, carrying the facts needed
to describe it. It is not an instruction to send anything.

The emitter says `billing.payment_succeeded`. The notification service decides
who is told and how, and that decision is configurable without touching the
twenty places that emit. An event carries `payload` rather than a rendered
message, because the same event becomes an in-app line, an email, and a webhook
body with three different shapes.

```
emitEvent(type, payload, { tenantId, actor })
  │
  ├─ write NotificationEvent  ← always, first, whatever happens next
  ├─ IN_APP  → a row per recipient, plus an SSE push to anyone connected
  ├─ EMAIL   → through the Phase 10 pipeline (suppression, retries, log)
  └─ WEBHOOK → queued, signed, delivered by the sweep
```

**Emitting never breaks the thing that emitted.** The contract is already
signed, the invoice already paid. Every channel is wrapped individually, so a
webhook endpoint being down does not stop the in-app notification, and neither
stops the request succeeding.

---

## 2. Scope

| Scope    | Who sees it                                                      |
| -------- | ---------------------------------------------------------------- |
| `ADMIN`  | Internal staff only. **Never** leaves the building — no webhooks |
| `TENANT` | The customer's own people                                        |
| `BOTH`   | Both, with different wording per side                            |

Getting this wrong leaks in one direction or the other: a `TENANT` event marked
`ADMIN` puts a customer's business in the internal feed; the reverse puts
internal commentary in front of a customer.

---

## 3. The catalog

| Event                             | Scope  |  Level   | Channels               | Digest |
| --------------------------------- | :----: | :------: | ---------------------- | :----: |
| `lead.submitted`                  | ADMIN  |   INFO   | in-app, email          |   —    |
| `contract.sent`                   | ADMIN  |   INFO   | in-app                 |   ✅   |
| `contract.signed`                 | ADMIN  | SUCCESS  | in-app, email          |   —    |
| `tenant.activated`                |  BOTH  | SUCCESS  | in-app, webhook        |   —    |
| `tenant.signed_up`                | ADMIN  | INFO     | in-app                 |   —    |
| `tenant.suspended`                |  BOTH  | CRITICAL | in-app, webhook        |   —    |
| `billing.payment_succeeded`       |  BOTH  | SUCCESS  | in-app, webhook        |   ✅   |
| `billing.payment_failed`          |  BOTH  | WARNING  | in-app, webhook        |   —    |
| `billing.invoice_overdue`         |  BOTH  | WARNING  | in-app                 |   ✅   |
| `subscription.plan_changed`       |  BOTH  |   INFO   | in-app, webhook        |   ✅   |
| `subscription.expiring`           |  BOTH  | WARNING  | in-app                 |   ✅   |
| `subscription.cancelled`          | ADMIN  | WARNING  | in-app, email          |   —    |
| `usage.quota_warning`             | TENANT | WARNING  | in-app, webhook        |   —    |
| `usage.quota_requested`           | ADMIN  | INFO     | in-app                 |   —    |
| `usage.quota_request_decided`     | TENANT | INFO     | in-app                 |   —    |
| `usage.alarm`                     | TENANT | WARNING  | in-app, email          |   —    |
| `usage.quota_exceeded`            |  BOTH  | CRITICAL | in-app, webhook        |   —    |
| `usage.margin_low`                | ADMIN  | WARNING  | in-app                 |   —    |
| `usage.storage_drift`             | ADMIN  | WARNING  | in-app                 |   —    |
| `support.ticket_raised`           | ADMIN  |   INFO   | in-app, email          |   —    |
| `support.ticket_updated`          | TENANT |   INFO   | in-app, email          |   —    |
| `support.ticket_customer_replied` | ADMIN  |   INFO   | in-app                 |   —    |
| `support.sla_breached`            | ADMIN  | CRITICAL | in-app                 |   —    |
| `agent.training_completed`        | TENANT | SUCCESS  | in-app, webhook        |   ✅   |
| `agent.training_failed`           | TENANT | CRITICAL | in-app, email, webhook |   —    |
| `voice.transfer_requested`        | TENANT | CRITICAL | in-app, email, webhook |   —    |
| `report.completed`                | TENANT | SUCCESS  | in-app, webhook        |   ✅   |
| `report.failed`                   | TENANT | WARNING  | in-app                 |   —    |

`voice.transfer_requested` is the one event here where a delay costs something
irrecoverable: a caller is on the line _now_, and by the time a digest goes out
they have hung up. That is why it is CRITICAL, emailed, and not digestible.

Every event above is emitted. Support events (Phase 31): a ticket raised goes to
staff in-app and by email; a **public** staff reply goes to the customer — an
internal note sends nothing; a breach is announced once per ticket per clock.

---

## 4. Who is told

**Admin events go to every active staff member**, minus anyone who turned that
event off. Role-based routing was considered and rejected: "only Finance sees
payment events" sounds tidy and means a Support agent cannot answer _did my
payment go through_ without asking somebody. Preferences reach the same place by
consent rather than decree.

**Tenant events go to every active member of that workspace.** A workspace is
small and its events are about the workspace; narrowing by role would mean an
Editor never learning that training failed on the agent they are building.

---

## 5. Preferences

Three levels, resolved in order:

```
personal override  →  system default  →  the code catalog
```

The catalog is the **floor**, not a starting point. An event that does not list
a channel is never delivered on it, whatever a preference row says — otherwise
an admin could enable `WEBHOOK` on an ADMIN-scoped event and start posting
internal business to a customer's endpoint.

One table serves both levels, distinguished by whether a subject is set. Two
tables would mean two resolvers and a way for them to disagree.

| Screen                         | Sets                                                |
| ------------------------------ | --------------------------------------------------- |
| Admin → Notification Center    | The system default (subject null). Super Admin only |
| Anyone → their own preferences | A personal override                                 |

`*` as an event type means "every event", and sits below a specific entry.

---

## 6. Digesting

`digestible: true` means the **email** is batched; the in-app notification still
appears immediately. What is deferred is the interruption, not the information.

The `notifications:digest` job runs at 08:00 local and sends one email per
person with unread, undigested notifications. **Already read means already
seen** — a digest full of things you dealt with yesterday is one you stop
opening.

Marked digested whether or not the provider accepted the email: the Phase 10
pipeline owns its own retries, and re-including these tomorrow would mean
somebody eventually gets the same item three times.

---

## 7. Real-time delivery

Server-Sent Events at `GET /v1/notifications/stream`.

**Not WebSockets.** The traffic is one-way. WebSockets buy bidirectional framing
that nothing here uses and cost a second protocol, a second auth path, and a
connection proxies treat differently from HTTP. SSE is an HTTP response that
never ends: it inherits the cookie, the CORS policy and the auth middleware
already in place, and `EventSource` reconnects on its own.

**The stream is never the source of truth.** Every notification is a database
row before it is published. A browser that is disconnected, asleep, or behind a
buffering proxy loses nothing — it sees the row on its next fetch. That is what
lets this be as simple as it is.

Two things worth knowing:

- `X-Accel-Buffering: no` is what makes it work behind nginx, which buffers
  proxied responses by default. Invisible in development, where there is no
  proxy.
- A heartbeat every 25 seconds keeps the connection under the 60-second idle
  timeout most proxies apply.

**In-process only.** Subscribers live in a Map in one process, so a browser
connected to instance A does not receive an event emitted on instance B — until
it refetches, which it does. Cross-instance means Redis pub/sub, worth adding
when there is a second instance. `/v1/admin/notifications/health` reports
`stream.crossInstance: false` so the limitation is visible rather than assumed.

---

## 8. Outbound webhooks

### Signing

```
X-Signature: t=<unix seconds>,v1=<hex>
v1 = HMAC-SHA256(secret, "<t>.<raw body>")
```

The timestamp is **inside** the signed material. Signing the body alone lets
anyone who captures one delivery replay it forever; including the timestamp lets
a receiver reject anything old, and the attacker cannot move the clock without
breaking the signature.

Verify with a **constant-time** comparison and a tolerance of a few minutes.
`verifySignature` in `src/services/webhook.service.js` is the reference
implementation, and it is the code the developer docs will show.

### The envelope

```json
{
  "id": "<event id>",
  "type": "billing.payment_succeeded",
  "createdAt": "2026-08-09T…Z",
  "data": { … }
}
```

`id` is the receiver's idempotency handle. The same delivery may arrive twice,
and without a stable id there is no way to tell a retry from a second event.

### Retries

| Attempt | Delay      |
| ------- | ---------- |
| 1 → 2   | 1 minute   |
| 2 → 3   | 5 minutes  |
| 3 → 4   | 30 minutes |
| 4 → 5   | 2 hours    |
| 5 → 6   | 6 hours    |
| 6 → 7   | 12 hours   |

Six attempts over roughly a day, then the delivery is marked **DEAD** rather
than retried forever. `DEAD` is a different status from `FAILED` on purpose: it
distinguishes "will be tried again" from "nobody is going to try this again",
which is the difference between a queue and a graveyard.

An endpoint that fails 50 times in a row is **disabled**, and the customer
re-enables it once fixed. Not a punishment — a broken subscribed endpoint means
every event queues work nobody wants done. Any edit resets the counter, because
somebody editing an endpoint has presumably just fixed it.

### Security

`assertDeliverableUrl` refuses loopback, `10.*`, `192.168.*`, `172.16–31.*`,
`169.254.*`, `.internal` and `.local`. **This is an SSRF guard, not a formatting
check**: a tenant controls the URL and the server fetches it, so without it
`http://169.254.169.254/latest/meta-data/` turns webhooks into a way to read
cloud instance credentials.

Redirects are **not** followed. A 302 to an internal address would walk straight
around that check.

DNS rebinding is not covered — a hostname that resolves to a private address at
delivery time still gets through. Closing that needs resolution at connect time,
worth doing before this is exposed publicly.

### The secret

Returned **in full exactly once**, on create. Every later read gives a hint
(`whsec_abc…`). Somebody who loses it rotates rather than reads, and rotation
invalidates the old one immediately.

---

## 9. Known gaps

| Gap                              | Plan                                                                                                                                                             |
| -------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| SSE is single-instance           | Redis pub/sub when there is a second instance. Reported, not hidden                                                                                              |
| DNS rebinding on webhook URLs    | Needs connect-time address checking                                                                                                                              |
| No `webhook.test` in the catalog | It is a delivery, not an event — it never fans out, so it is deliberately not catalogued                                                                         |
| Six events not yet emitted       | Phases 13, 29 and 31 own them                                                                                                                                    |
| No per-endpoint rate limiting    | A tenant with many events and a slow endpoint can occupy the sweep. The `limit` per run caps the blast radius; per-endpoint fairness is worth adding with volume |
