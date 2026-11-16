# Phase 29 — Usage metering & AI cost monitoring

Know what every tenant costs to run against what they pay. The reference is
[`docs/cost-model.md`](../cost-model.md); this is what was decided while building it.

## What shipped

| Module                          | Where                                                                                                                         |
| ------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| 29.01 Capture on every event    | `lib/metering.js` seam; `lib/llm.js` and `lib/embeddings.js` meter every call; `DOCUMENTS_INGESTED` in `ingestion.service.js` |
| 29.02 Daily rollups             | `runUsageRollup` in `services/usage-rollup.service.js`, hourly `usage:rollup` job                                             |
| 29.03 Quota vs usage → warnings | `runQuotaChecks`; `assertMessageAllowance` in `usage.service.js` enforces the message quota                                   |
| 29.04 Model cost per tenant     | `config/cost-model.js` (`COST_RATES` override)                                                                                |
| 29.05 Admin monitor             | `GET /v1/admin/usage`, `/tenants/:id`; `frontend/src/pages/admin/UsageCostMonitor.jsx`                                        |
| 29.06 Tenant usage screen       | `GET /v1/tenant/usage`; `frontend/src/pages/tenant/UsagePage.jsx`                                                             |
| 29.07 Margin alerting           | `runMarginChecks`, daily `usage:margin` job, `usage.margin_low` event                                                         |
| 29.08 Aggregation tests         | `tests/integration/usage.test.js`, `tests/unit/metering.test.js`, `tests/unit/cost-model.test.js`                             |
| 29.09 Docs                      | `docs/cost-model.md`                                                                                                          |

No migration: `usage_records` and `usage_rollups` have existed since Phase 1. New env (all optional):
`QUOTA_WARNING_PCT` (80), `MARGIN_ALERT_PCT` (30), `COST_RATES`.

## Decisions

**Meter in the libraries, not in the features.** A dozen services call a model. Metering in each is
a dozen places to forget; metering in `llm.js` and `embeddings.js` covers all of them and every one
added later. A library cannot import a service, so `lib/metering.js` is a small seam the usage
service registers into. The tenant comes from the request context every customer path already sets;
ingestion, which runs outside a request, names it with `withMeteringTenant` — a separate scope so
that attributing cost does not change how the database scopes queries.

**Cost is not stored per call.** One call is a fraction of a paisa; an integer `cost_minor` rounds
every one of them to zero. Raw records carry tokens and the model. The rollup prices a day per model
and rounds once.

**Rollups are recomputed, not incremented.** Today and yesterday are rebuilt from raw records each
hour and replaced in one transaction. Idempotent by construction, and a corrected rate takes effect
within the hour. Older days keep the rates they were costed at.

**Margin is projected.** A month-to-date margin is flattering on the 2nd and worse every day after,
because the fee is earned on day one. Cost is run forward at the month's rate so far. Tenants with no
revenue show "no revenue" and do not alert.

**The message quota is enforced, but only where the plan never priced overage.** A plan with an
overage rate has said what going over costs, so it is billed (Phase 8). A plan without one has a
ceiling — the quota warning email already said "the limit simply applies". Enforced on the widget,
WhatsApp, email and the public API, before a conversation is opened. The playground is never blocked
or counted; voice is metered in minutes.

**Counted live for quotas, from rollups for cost.** The warning, the tenant's screen and the
enforcement read raw records for the current period so they agree to the message; an hourly rollup
would let a busy widget run an hour past the limit. Cost views read rollups.

**The tenant never sees our cost.** The tenant endpoint is separate and carries no cost field; a test
asserts the response contains none. The Admin monitor is Finance (and Super Admin) only.

**`getMargin` on the Revenue dashboard now reads rollups.** It summed `usage_records.cost_minor`,
which is zero for tokens by design, so it would have stayed "not measured" forever.

## Found along the way

- `resolvePlanForTenant` now also returns the billing `period`, which the allowance needs.
- `retrieval.test.js` "does not get slower as the index grows" fails occasionally under full-suite
  load and passes alone; embeddings are mocked there, so metering is not involved. Same family as the
  known digest flake.
- The model chain in `.env` is still dead (Phase 28 finding). Metering is unaffected — it records
  whatever model answers — but nothing answers until it is replaced.

## Tests

Backend 1,380 (+28), frontend 239 (+6).
