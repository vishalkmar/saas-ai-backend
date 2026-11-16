# Load testing

What the platform is held to under load, how that is measured, what was measured, and what the
measuring found. Phase 32 (modules 32.02 and 32.03).

## Two kinds of load test

| Suite                              | What it measures                                                                             | Where                                                                       |
| ---------------------------------- | -------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------- |
| `npm run test:load` (`tests/load`) | **Our** time and **our** correctness under concurrency. The model and embeddings are stubbed | Any machine with the test database; CI on `master` (advisory)               |
| `scripts/load-chat.mjs`            | The full round trip with the real model, network and database                                | Staging only. It spends tokens and refuses a URL that looks like production |

The in-repo suite stubs the model with a fixed 250 ms delay. Provider latency belongs to the
provider and would hide everything else, and a load test must not spend real quota. **Platform
overhead** = measured latency − 250 ms.

Rate limits are **on** in the load suite (`tests/load/setup.js`). They are off in the ordinary
suite. A load test that bypasses the limiter measures a system that does not exist.

## SLOs

Asserted by the load suite, on the platform's own time:

| Path                     | SLO                                                                                                                                 |
| ------------------------ | ----------------------------------------------------------------------------------------------------------------------------------- |
| `POST /v1/chat`          | 0 errors; platform overhead p95 < 1.5 s at 15 concurrent clients; every answer persisted and metered exactly once                   |
| `POST /v1/documents`     | 0 errors; p95 < 2 s at 10 concurrent; each document stored under its own name                                                       |
| Ingestion workers        | Each job claimed by exactly one of 4 competing workers; every document `INDEXED`; no chunk written twice                            |
| Cashfree webhook         | Every delivery acknowledged (2xx); each payment, audit record and receipt exactly once when one event arrives 4× at once; p95 < 3 s |
| Per-key rate limit       | Exactly the key's budget succeeds under a 75-request burst, no more and no fewer                                                    |
| Tenant isolation (32.03) | 360 concurrent requests across 6 workspaces and 300 interleaved service contexts: zero cross-tenant rows                            |

With the real model, on staging (`load-chat.mjs` exits non-zero otherwise): ≥ 99 % success,
end-to-end p95 < 8 s.

## Results (2026-11-16)

Measured on a development laptop: 8 cores, Postgres 16 with pgvector in Docker, and the API in
the same process as the load generator. These numbers are an upper bound for one instance on
that hardware, not a capacity plan. Repeat on staging before GA.

| Scenario                                  | Requests | Concurrency | p50         | p95             | p99         | Throughput         |
| ----------------------------------------- | -------- | ----------- | ----------- | --------------- | ----------- | ------------------ |
| Chat (model stubbed at 250 ms)            | 210      | 15          | ~350 ms     | ~450–570 ms     | ~500–600 ms | ~35–42 req/s       |
| → platform overhead                       |          |             |             | **~200–320 ms** |             |                    |
| Document intake                           | 40       | 10          | ~100–150 ms | ~150–260 ms     | ~290 ms     | ~60–95 req/s       |
| Ingestion (4 workers, real parse + chunk) | 40 docs  | 8           |             |                 |             | ~25–37 docs/s      |
| Cashfree webhooks, each event ×4 at once  | 160      | 40          | ~180–310 ms | ~1.0–1.8 s      | ~1.9 s      | ~65–105 req/s      |
| Chat burst, one key (budget 60/min)       | 75       | 75          | —           | —               | —           | 60 × 200, 15 × 429 |

The webhook p95 is the duplicates queueing on the invoice's row lock, and that is the intended
behaviour (see finding 1). Cashfree allows about 30 s before it retries.

## What load testing found

Four defects. None of them showed up in the 1,424 sequential tests that already existed, which
is the argument for this phase.

**1. Concurrent duplicate webhooks settled a payment several times over.** The money was right,
because the total is recomputed from payment rows. But every copy arriving at the same moment
passed the "already recorded?" check, and each one wrote an audit record, sent the customer a
receipt and emitted a `billing.payment_succeeded` event. Gateways under load do exactly this.
Fixed in `settleInvoice`: the invoice row is locked first, the payment is claimed atomically, and
the unique index turns every copy but the first into a duplicate.

**2. Documents added at the same time through the public API overwrote each other.** This was
serious. `addPublicDocument` read `prepared.id`, but the field is `dataSourceId`. Prisma treats
`where: { id: undefined }` as no filter, so the lookup matched _any_ pending upload in the
workspace. One request at a time, that happened to be the right row. Several at once meant one
document's text stored under another's name, documents that never indexed, chunks written twice,
409s, and the wrong document returned in the response. It stayed inside one workspace and never
crossed tenants. Fixed, with a regression test in the ordinary suite. `requireId()`
(`src/lib/errors.js`) now refuses a missing id before it reaches a query, as a loud 500 rather
than a quiet wrong row.

**3. Vector search could take the database's CPU.** The similarity threshold was a `WHERE`
predicate. With stale table statistics, which is exactly the state of a workspace that has just
ingested a few hundred chunks, the planner put it on the inner side of a nested loop and
recomputed a 2048-dimension distance for every embedding once per chunk. Measured with `EXPLAIN
ANALYZE`, it took 306 ms per query instead of 5 ms. Fifteen concurrent chats drove Postgres to
400–600 % CPU and stalled every request for about 14 s, in about one run in three. This is the
launch-day shape: small tables, new customers, bulk uploads. Fixed by applying the threshold
after `LIMIT` in JavaScript. That gives an identical result, because rows arrive nearest-first and
the ones above the threshold are always a prefix of them. A migration also makes autovacuum
re-analyse both retrieval tables after 2 % churn instead of 10 %. Afterwards: 8 of 8 runs clean,
p99 under 500 ms.

**4. The global rate limit counts by address, not by key.** This is _recorded, not changed_, and
is an owner decision. The global limiter (`RATE_LIMIT_MAX`, 300/min) runs before authentication,
so it can only key on the IP address. A customer whose backend calls the API from one server is
therefore capped at 300 requests a minute across **all** of its keys, even when a key's own
`rateLimitPerMin` is higher. A test pins this behaviour (`chat.load.js`, "caps one address"). The
options are:

- size `RATE_LIMIT_MAX` for the largest single-server integration, or
- exempt requests carrying an API key from the IP limit. Each key then has its own limit after
  authentication, but unauthenticated key-shaped requests would need another ceiling, such as
  Cloudflare's.

Also measured and fine: the per-key limiter held exactly 60 of 75 under contention, and tenant
isolation held under 660 interleaved operations.

## Running it

```sh
npm run test:load            # all scenarios, against TEST_DATABASE_URL
npm run test:all             # ordinary suite, then the load suite
LOAD_API_KEYS=sk_test_a,sk_test_b node scripts/load-chat.mjs https://api.staging.example.com --requests 300 --concurrency 20
```

Each scenario prints one line (`[load] …`) with p50/p95/p99, throughput and status counts. When
p99 exceeds 4 × p50, it also prints the slowest requests with their start offsets and the
event-loop lag. Slow requests all starting at 0 ms point to a cold start. Slow requests clustered
mid-run with low event-loop lag point to the database. That distinction is how finding 3 was
diagnosed.
