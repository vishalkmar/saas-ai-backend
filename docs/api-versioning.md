# API versioning

What the `v1` in `/v1/chat` promises, and what it does not.

---

## The promise

**Inside `v1`, nothing that exists will change under you.**

Concretely, for every endpoint under `/v1` that this document lists as public:

- a field is **never** removed;
- a field is **never** renamed;
- a field's type **never** changes — a string stays a string, a nullable field
  stays nullable, a number never becomes a string;
- a required request field is **never** added;
- a status code for a given outcome **never** changes;
- an error `code` **never** changes meaning.

An integration written against `v1` today keeps working.

## What may change without a new version

These are the things a client must tolerate, and every official SDK does:

- **A new optional response field.** Ignore what you do not recognise.
- **A new optional request field.** You are not required to send it.
- **A new value in an enum.** Do not write an exhaustive `switch` on `status`,
  `type` or `channel` without a default branch — a new document type or channel
  is added without a major version.
- **A new endpoint.**
- **Wording.** `error.message` is written for a human and may be improved.
  Branch on `error.code`, never on the message text.
- **Ordering**, except where an endpoint documents it. `/conversations` is
  newest-first and says so; nothing else guarantees an order.

## What forces a v2

Anything in the first list. If we ever need to remove a field or change a type,
it happens at `/v2` and `/v1` keeps working for at least **12 months** after
`/v2` is announced, with the end date published before the clock starts.

---

## How the freeze is actually enforced

Not by this document. By
[`tests/integration/public-api.test.js`](../tests/integration/public-api.test.js),
which asserts the **exact key set** of every public response:

```js
expect(sortedKeys(res.body.data)).toEqual([
  'answer', 'answered', 'citations', 'conversationId',
  'messageId', 'reason', 'usage',
]);
```

A missing field fails. An *unexpected* field fails too — which is the point,
because the usual way a frozen API stops being frozen is that somebody adds a
database column, a presenter grows a field, and nobody notices until an
integration sees something no one designed.

The second enforcement is
[`src/services/public-api.service.js`](../src/services/public-api.service.js):
nothing there returns a Prisma record. Every response goes through a `present`
function that names its fields explicitly, so a new column cannot leak into a
public response by accident.

**If this document and that test ever disagree, the test is right.**

---

## The public surface

This is the whole of it. Everything else under `/v1` — in particular everything
under `/v1/tenant` and `/v1/admin` — is **internal**: it serves the dashboard,
it changes whenever a screen changes, and it carries no compatibility promise
whatsoever. Do not build on it.

| Method | Path | Scope |
| --- | --- | --- |
| `GET` | `/v1/me` | — |
| `POST` | `/v1/chat` | `chat` |
| `POST` | `/v1/chat/stream` | `chat` |
| `GET` | `/v1/agents` | `read` |
| `GET` | `/v1/conversations` | `read` |
| `GET` | `/v1/conversations/:id` | `read` |
| `POST` | `/v1/conversations/:id/close` | `chat` |
| `GET` | `/v1/documents` | `train` |
| `POST` | `/v1/documents` | `train` |
| `POST` | `/v1/documents/website` | `train` |
| `DELETE` | `/v1/documents/:id` | `train` |
| `GET` | `/v1/usage` | `reports` |

`/v1/widget/*` is public but is not part of this contract: it exists for the
embed script, and its shape follows that script.

---

## Authentication

An API key, as a bearer token:

```
Authorization: Bearer sk_live_…
```

A dashboard session (a JWT) is **rejected** on these endpoints, deliberately.
A session belongs to a person sitting at a screen and expires accordingly;
building a server integration on one produces an outage nobody can explain.

`sk_test_` keys behave identically and are meant for your non-production
environment. `pk_web_` keys are the widget's, are restricted to `chat`, and are
locked to the domains their owner registered.

---

## Responses

Every success:

```json
{ "data": … }
```

Every failure, without exception:

```json
{
  "error": {
    "code": "FORBIDDEN",
    "message": "This API key does not have the \"read\" scope.",
    "details": null,
    "requestId": "8f3c…"
  }
}
```

`details` and `requestId` are always present, even when null, so a client can
read them without checking first.

**Quote `requestId` when reporting a problem.** It is in the platform's logs
against that exact request, which is the difference between "it sometimes
fails" and something somebody can look up.

### Status codes

| Code | Meaning |
| --- | --- |
| `200` | Fine. |
| `202` | Accepted, not finished — a document is queued for indexing, not yet searchable. |
| `401` | No credential, an invalid one, or a session where a key is required. |
| `403` | A valid key without the scope, or reaching outside what it is bound to. |
| `404` | No such record, **or** a record belonging to somebody else. |
| `422` | The body parsed but did not validate. `details` lists the fields. |
| `429` | Rate limited. Honour `Retry-After`. |
| `5xx` | Ours. Retryable. |

`404` for another customer's record is deliberate: a `403` would confirm the
record exists, which is itself a leak.

### `answered: false` is a 200

The agent declining to guess is the product working, not an error. It has its
own field and its own `reason`, and it is never a 4xx — an error status there
would make every SDK throw on a correct refusal, and every integration would
learn to catch and ignore it, which is how a real error gets swallowed later.

---

## Rate limits

Per key, per minute, from the key's own `rateLimitPerMin` — which follows the
plan, so an upgrade raises it without anybody deploying anything. `GET /v1/me`
tells you your limit.

Standard `RateLimit-*` headers are sent on every response. On a `429`, wait for
`Retry-After` rather than guessing; guessing shorter just spends another
request.

The buckets are per key, not per IP, so one noisy key cannot spend another
customer's budget — and your own team behind one office address is not sharing
one allowance.

---

## Deprecation, if it ever happens

1. Announced in the changelog and by email to every workspace with an active key.
2. A `Deprecation` header on the affected endpoints, with the date.
3. At least **12 months** before removal.
4. `/v2` available throughout, so migration is never a same-day job.

Nothing has been deprecated. This section exists so that the process is written
down before it is needed rather than invented under pressure.

---

## SDK versions

| SDK | Version | Tracks |
| --- | --- | --- |
| [`nexatechinnovationagent`](../sdks/node) | `1.x` | `v1` |
| [`nexatechinnovationagent`](../sdks/python) | `1.x` | `v1` |
| [`nexatechinnovationagent/sdk`](../sdks/php) | `1.x` | `v1` |

Each SDK's major version tracks the API's. A `1.x` SDK will never require a `v2`
endpoint, and upgrading within `1.x` will never require a code change on your
side.
