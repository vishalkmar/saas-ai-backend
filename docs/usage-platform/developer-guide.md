# Meters and limits: developer guide

How to count something new and how to put a limit on it. See `architecture.md` for the design.

## Count something (a meter)

1. Add it to `src/config/meters.js`: a key, the `UsageMetric`, its unit as stored, and a label.
2. Where the work happens, call `recordMeter` (`metering.service.js`):

   ```js
   await recordMeter({
     tenantId, metric: 'PAGES_PARSED', quantity: pages, feature: 'TRAINING',
     agentId, resourceType: 'data_source', resourceId: source.id,
     idempotencyKey: `parse:${source.id}:${version}`, // a retry must not count twice
   });
   ```

   Inside a request, the actor (who did it) and the channel come from the metering context
   (`withMetering`) on their own. Never record an end user's id: they are counted as `END_USER`.
3. Do not read `usage_records` for totals. Use the hourly totals (`usage_rollups_hourly`),
   `windowTotals()` for an exact window, or `entitlementsWithUsage()`.

## Limit something

1. Add it to `src/config/limits.js`. Each limit has:
   - a key and a unit;
   - a `kind`: `level` (a count of things that exist) or `period` (per usage month, tied to a meter);
   - a default mode: `HARD`, `OVERAGE` or `SOFT`;
   - a `FREE_FALLBACK` value.
2. Admins set it per plan in the Plan Builder. In stored values, `0` means none, and only
   `unlimited` means unlimited.
3. Enforce it before the work:
   - **Things that exist** (agents, bots, seats): `withLimitSlot(tenantId, key, () => create())`.
     It holds a slot while counting, so two parallel creates cannot both pass.
   - **Per-month allowances** checked before a job: `assertRoom` / `monthlyRoom`, then
     `monthlyLimitReached(key, room)` to stop the job with a message the customer can act on.
   - **Learning that grows storage**: `assertLearningFits(tenantId, bytes)`.
4. Every refusal is `QuotaExceededError` → HTTP 402 `QUOTA_EXCEEDED`, with `details.limit`,
   `used` and `value`. The web app's toast links to My plan.
5. Add the key to the tests that list limits (`entitlements`, `plan-builder`) and to the copy on
   the pricing page if customers should see it.

## What a workspace gets

`resolveEntitlements(tenantId)` returns, in order of precedence:

1. a staff override (`TenantLimitOverride`, which may end on a date);
2. the plan version's `plan_limits`;
3. plus active add-ons.

Without a live subscription, the Free plan applies. Results are cached for 15 seconds and dropped
on any subscription write (`lib/subscription-events.js`). Tests that change plans call
`forgetEntitlements()`.

## Jobs

| Job | When | Does |
|---|---|---|
| `usage:hourly` | every 5 min | Rolls new usage rows into hourly totals, from a cursor |
| `storage:reconcile` | nightly | Re-measures storage, writes the daily snapshot, records unaccounted files |
| `alarms:evaluate` | every 5 min | Workspace alarms and budgets |
| `overrides:expire` | daily | Removes staff overrides past their end date |
| `usage:retention` | daily | Deletes old usage data (see `launch-readiness.md` §2) |
| `api-logs:purge`, `signup:purge`, `checkout:expire` | daily / 5 min | Housekeeping |
