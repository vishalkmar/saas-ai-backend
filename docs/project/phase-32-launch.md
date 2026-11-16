# Phase 32: QA, load testing, deployment and launch readiness

The last phase. It makes the product deployable, observable and recoverable, and puts every
critical path under concurrent load. Load is where it found its bugs. The launch plan is in
[`launch-readiness.md`](launch-readiness.md).

## What shipped

| Module                              | Where                                                                                                                                                                    |
| ----------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 32.01 Regression suite              | `npm test` (1,433), `npm run test:load` (6 scenarios), `npm run test:all`; frontend 247                                                                                  |
| 32.02 Load tests                    | `tests/load/` (chat, ingestion, webhooks) and `scripts/load-chat.mjs` for staging                                                                                        |
| 32.03 Isolation stress              | `tests/integration/tenant-isolation-stress.test.js`: 360 concurrent requests and 300 interleaved contexts                                                                |
| 32.04 CI/CD per environment         | `deploy.yml` in both repos (staging on green `master`, production by hand with reviewers), `rollback.yml`, `scripts/smoke.mjs` in both repos, an advisory load job in CI |
| 32.05 Monitoring, alerting          | `GET /v1/health/metrics` (Prometheus, token-gated), Redis in readiness, `src/lib/alerts.js`, job-staleness gauges                                                        |
| 32.06 Log aggregation               | `requestId`, `tenantId` and `release` on every line (`src/lib/logger.js`); `docs/operations.md` §4                                                                       |
| 32.07 Staged rollout plan           | `launch-readiness.md` §3                                                                                                                                                 |
| 32.08 Phase roll-up                 | `launch-readiness.md` §1                                                                                                                                                 |
| 32.09 Go-live checklist, DoD review | `launch-readiness.md` §2 and §4                                                                                                                                          |
| 32.10 Rollback plan                 | `docs/operations.md` §6, `.github/workflows/rollback.yml`                                                                                                                |

Migration `20261116150000_phase32_vector_table_statistics` tunes autoanalyze on the two
retrieval tables. It changes storage parameters only.

New environment variables: `METRICS_TOKEN`, `ALERT_WEBHOOK_URL`, `ALERT_THROTTLE_MINUTES`,
`RELEASE`. `RELEASE` falls back to the host's own commit variable (Render, Railway, Heroku, Fly,
Cloud Run).

## Found under load

Each item has a test that fails without the fix. Details are in `docs/load-testing.md`.

1. **Concurrent duplicate webhooks** wrote the audit record, the receipt email and the payment
   event once per copy. Settlement now locks the invoice and claims the payment atomically.
2. **Concurrent public-API documents overwrote each other.** The code read `prepared.id` where the
   field is `dataSourceId`. Prisma drops an undefined filter, so it matched any pending upload in
   the workspace. `requireId()` now guards the upload paths.
3. **Vector search pegged the database CPU** under concurrency when table statistics were stale:
   306 ms against 5 ms per query, and 14 s stalls. The threshold moved out of SQL (same result),
   and autoanalyze is tuned.
4. **The global limiter counts by IP**, so one customer server is held to `RATE_LIMIT_MAX`
   across all of its keys. This is pinned by a test and left for the owner to decide.

## Decisions

**The model is stubbed in the in-repo load suite.** It measures our time. Provider latency and
quota belong to staging runs with `load-chat.mjs`, which refuses a production URL.

**The load suite is advisory in CI.** A shared runner's p95 is not ours. A correctness failure in
it is still a bug.

**Redis is reported in readiness but is not critical.** The API works without it, and a critical
Redis check would drain the whole fleet on a blip.

**Metrics answer 404, not 401, without the token.** A 401 would confirm the endpoint exists.

**The hosting platform is still open.** Deploys go through one deploy hook. Everything that makes
a deploy safe lives in the repo: test first, migrate at boot, and a smoke test that waits for the
new `release`.

**Rollback never touches the database.** Migrations are expand-then-contract, so the previous
release can always run against the current schema.

## Not done

- No browser E2E (Playwright). Every flow is tested over HTTP, but nothing drives a browser.
  Recommended before GA.
- Nothing deployed, so there has been no staging load run, no deploy rehearsal, and no metrics
  scraped from a real host. These are stage-0 items in the checklist.
- Phase docs for 21–27 are still missing.
- One pre-existing lint error in `sdks/node/src/index.js:268` (`no-promise-executor-return`). That
  file was not touched in this phase.

## Tests

Backend 1,433 (was 1,424), with the load suite of 6 scenarios on top; frontend 247.
