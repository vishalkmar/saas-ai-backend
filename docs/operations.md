# Operations

How the API is watched, what pages someone, where the logs are, and what to do when a release goes
wrong. Phase 32 (modules 32.04–32.06, 32.10). The load numbers behind the thresholds are in
[`load-testing.md`](load-testing.md); the pre-launch list is in
[`project/launch-readiness.md`](project/launch-readiness.md).

## 1. Health endpoints

| Endpoint                 | Answers                                     | Use it for                                   |
| ------------------------ | ------------------------------------------- | -------------------------------------------- |
| `GET /v1/health`         | The process is up. Touches nothing external | Platform liveness probe. Restart on failure  |
| `GET /v1/health/ready`   | Critical dependencies work                  | Load-balancer readiness. Drain on 503        |
| `GET /v1/health/metrics` | Prometheus metrics. Needs the bearer token  | Scraping. A 404 without the token, by design |

`/v1/health` also reports `release`, which is the commit being served. The deploy's smoke test
waits for this value to change, and so should a person.

`/v1/health/ready` checks the database (critical) and Redis (not critical). If Redis goes down,
the response is `200 degraded`, not `503`. Every Redis caller falls back to memory (Phase 30),
so the API keeps serving. Draining every instance because of a Redis blip would turn a degraded
service into an outage. Alert on `checks.redis.status` instead, as in §3.

## 2. Metrics

Set `METRICS_TOKEN` (24+ characters). Scrape `GET /v1/health/metrics` with
`Authorization: Bearer <token>`. Each instance is its own target, and the scraper adds them up.

| Metric                                                                              | Type      | Labels                                      |
| ----------------------------------------------------------------------------------- | --------- | ------------------------------------------- |
| `http_requests_total`                                                               | counter   | `method`, `route`, `status` (class: `2xx`…) |
| `http_request_duration_seconds`                                                     | histogram | `method`, `route`                           |
| `errors_captured_total`                                                             | counter   | `kind`: `request`, `job`, `process`         |
| `scheduled_job_runs_total`                                                          | counter   | `job`, `status`                             |
| `scheduled_job_last_success_timestamp_seconds`                                      | gauge     | `job`                                       |
| `process_uptime_seconds`, `process_resident_memory_bytes`, `nodejs_heap_used_bytes` | gauge     | —                                           |

`route` is always the pattern, for example `/v1/tickets/:id`, never the URL itself. Otherwise
every ticket id would become its own time series. A request rejected before it reaches a route,
such as an unknown path or a failed auth check in a router's own middleware, is counted as
`unmatched`. Tenants are never a label. Per-tenant numbers live in the usage tables (Phase 29).

## 3. Alerts

### Sent by the API

Set `ALERT_WEBHOOK_URL` to anything that accepts `{"text": "…"}`, such as a Slack or Google Chat
incoming webhook or a pager bridge. These are sent:

| What                                 | Severity | Fingerprint (one alert per window)    |
| ------------------------------------ | -------- | ------------------------------------- |
| A scheduled job failed               | critical | `job:<name>`                          |
| The process crashed (unhandled)      | critical | `process:<kind>`; awaited before exit |
| A request ended in an unexpected 5xx | warning  | error name and message                |

The same fingerprint is sent at most once per `ALERT_THROTTLE_MINUTES` (default 15). The next
message reports how many were held back. When `ALERT_WEBHOOK_URL` is unset, alerts are only
logged. That is fine for development and is a launch blocker for production.

### Set up in the monitoring tool

The API cannot report its own death, a silent job, or a slow database, so these rules belong in
the monitoring tool. Thresholds come from `load-testing.md`.

| Rule                                                                                    | For    | Severity |
| --------------------------------------------------------------------------------------- | ------ | -------- |
| External uptime check on `/v1/health` fails                                             | 2 min  | critical |
| `/v1/health/ready` returns 503                                                          | 2 min  | critical |
| `/v1/health/ready` reports `redis` down                                                 | 5 min  | warning  |
| 5xx ratio of `http_requests_total` above 2 %                                            | 5 min  | critical |
| p95 of `http_request_duration_seconds{route="/v1/chat"}` above 8 s                      | 10 min | warning  |
| `time() - scheduled_job_last_success_timestamp_seconds{job=~"billing:.*"}` above 26 h   | —      | critical |
| `time() - scheduled_job_last_success_timestamp_seconds{job="support:sla"}` above 30 min | —      | warning  |
| `process_resident_memory_bytes` above 80 % of the instance limit                        | 15 min | warning  |
| Payment webhooks rejected (log line `Webhook signature did not verify`)                 | any    | critical |

The job-staleness gauges are read only from the instance running the scheduler, because
`SCHEDULER_ENABLED` is set on exactly one instance.

## 4. Logs

The API writes one JSON object per line to stdout. That is all the aggregation it needs: every
host collects stdout, and Better Stack, Grafana Loki, Datadog and CloudWatch all read JSON lines
without a parser.

Every line carries `service`, `env`, `release`, `module` and `level`. A line written during a
request also carries `requestId` and, once the caller is known, `tenantId`. That makes one
search for a request id return the HTTP line, every service line, and the error, across
instances. The id is in the `x-request-id` response header and in every error body
(`error.requestId`), so a customer's screenshot is enough to find the request.

Passwords, tokens, API keys, cookies and authorization headers are redacted before a line is
written (`src/lib/logger.js`). A test proves this (`tests/integration/observability.test.js`).
Health checks are not logged, to keep probes from drowning the logs.

Suggested retention: 30 days searchable, 1 year archived. Audit records are in the database
(Phase 30) and do not depend on log retention.

## 5. Deploying

| Environment | How                                                                       | Gate                                                                                   |
| ----------- | ------------------------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| staging     | Automatically when CI passes on `master` (`.github/workflows/deploy.yml`) | CI green                                                                               |
| production  | Actions → Deploy → Run workflow, with `production` and a commit           | CI green for that exact commit, plus the `production` environment's required reviewers |

The deploy calls the host's deploy hook with the commit and then runs `scripts/smoke.mjs`, which
waits until `/v1/health` reports that commit as `release`. A deploy that failed to start would
otherwise leave the old build answering every check. Migrations run at boot (`src/index.js`), so
a deploy is just starting the server.

The web app deploys the same way from its own repository. Its smoke test reads `version.json`
and also checks headers, SPA fallback and the `/v1` route to the API.

Per environment, in GitHub → Settings → Environments: secret `DEPLOY_HOOK_URL`, variable
`API_URL` (or `APP_URL`), and optionally secret `SMOKE_API_KEY`. Add required reviewers to
`production`.

## 6. Rolling back

**Decide in five minutes, not fifty.** Roll back first and investigate afterwards, whenever the
release is the likely cause and any of these holds: the smoke test failed after a production
deploy, the 5xx alert fired within an hour of a deploy, payments or webhooks are failing, or
customers see wrong data.

1. **API:** Actions → **Rollback** → environment, the last good commit (from the Deploy
   workflow's history), and one line of reason. It redeploys that commit and smoke-tests it.
2. **Web app:** Actions → Deploy in the frontend repository, with `ref` set to the last good
   commit. The app has no state, so that is a full rollback.
3. Confirm `release` on `/v1/health` is the old commit and the alert has cleared.
4. Post in the incident channel: what, when, rolled back to what, and who is investigating.

### The database is not rolled back

Migrations are forward-only. A rollback is safe only because of one rule that every migration
must follow: **the previous release must still run against the new schema.** That means expand,
then contract:

- Adding a column, table or index is always safe. The old code ignores it.
- Renaming or dropping happens in two releases. First ship code that stops using the old column,
  then drop it in a later release.
- A `NOT NULL` column must have a default, or be backfilled in an earlier release.

If a migration broke this rule and the old code cannot run, do not roll back the code. Fix
forward with a migration that restores what the old code needs, or restore the database from the
backup taken before the deploy (`npm run db:backup` before any risky migration, `docs/security.md`
§11). A restore loses every write since the backup, so it is the last resort and a decision for
the owner.

### When it is not the release

If it is a dependency outage (database, Redis, LLM provider, Cashfree, Brevo), a rollback changes
nothing. Check `/v1/health/ready` and the provider's status page. The API degrades on purpose:
LLM failover (Phase 18), memory rate limits without Redis (Phase 30), and webhook
acknowledgement with nightly reconciliation (Phase 7).
