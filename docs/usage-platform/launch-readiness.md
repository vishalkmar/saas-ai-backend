# Usage, storage and plans: launch readiness (Phase 48.18)

Written 2026-12-24. This page covers the whole of Phase 48: what has been measured, how long usage
data is kept, how it gets to production, what was reviewed, and what only the owner can check.
**Nothing here is deployed or committed yet.**

## 1. Measured

All figures are from the local test database (Postgres 16 in Docker on a laptop).

| Path | Budget | Measured |
|---|---|---|
| `recordMeter` added to a request | p95 < 5 ms | ~4.5 ms |
| Dashboard read (overview, explorer, agents, activity), workspace with **1M events** | p95 < 300 ms | overview 256 ms (worst case: nothing rolled up yet), explorer 6, agents 8, activity 10, page 6 of activity 44 |
| Platform view, 1,000 workspaces | — | 82 ms |
| Hourly rollup of 1.1M new events | < 60 s | 2.7–3.3 s |

How to rerun it: `npx vitest run --config vitest.load.config.js tests/load/usage-scale.load.js`.
The run needs about **2 GB free** on the disk Postgres writes to. On 2026-12-24 it filled the
nearly full C: drive, and Postgres restarted. The insert rolled back and the test database was
cleaned up afterwards. Use `SCALE_EVENTS=200000` for a smaller run.

### Fixes this check produced

1. **Monthly allowances no longer sum a month of raw rows.** Limits, overview, enforcement
   (`monthlyRoom`), `usageThisPeriod` and `messagesSince` now use `windowTotals()`
   (`usage-hourly.service.js`). It adds three parts:
   - whole hours from `usage_rollups_hourly`;
   - rows written after the rollup cursor;
   - the part-hours at either end of the window.

   The answer is the same as before, at any size.
2. **The rollup counts exactly the rows up to its cursor** (a `recorded_at <= to` bound). Without
   this bound, rows written during a pass could be counted twice by a reader.
3. **The rollup ANALYZEs its temp table.** Autovacuum never analyzes temp tables. With real
   statistics on `usage_records`, the planner otherwise chose a nested loop that ran for minutes on a
   1M-row backlog.
4. **After a bulk load, run `ANALYZE usage_records`** (autovacuum does this soon after anyway).
   On fresh statistics the activity log reads `usage_records_tenant_id_occurred_at_idx` backwards
   (0.09 ms). On stale statistics it scanned the idempotency index.

## 2. Retention (`usage:retention`, daily 03:50)

| Data | Kept | Note |
|---|---|---|
| `usage_records` (raw) | 13 months | Never past the hourly rollup cursor: rows not yet counted stay, however old |
| `usage_rollups_hourly` | 13 months | Daily totals (`usage_rollups`) are kept for good |
| `storage_snapshots` | 2 years | GB-month billing reads the current month only |
| `alarm_events` | 1 year | |
| `api_request_logs` | 7 days | Its own job, `api-logs:purge` |

Deletes run in batches of 10,000, by indexed columns, at most 200 batches a night. A large backlog
is cleared over several nights rather than holding one long lock. Test: `usage-retention`.

## 3. Partitioning plan (written, not applied)

`usage_records` grows by roughly one row per metered event. At 1,000 active workspaces averaging
2,000 events a day, that is about 60M rows a year. Under 13-month retention it stays below 70M.
Indexes keep every read fast at that size, because no dashboard reads raw rows. So partitioning is
**not needed for launch**. When the table passes about 50M rows, or the nightly retention needs
more than one night to catch up:

1. Create `usage_records_p` as `PARTITION BY RANGE (recorded_at)`, with monthly partitions and the
   same indexes. The primary key becomes `(id, recorded_at)`.
2. Create next month's partition ahead of time (a monthly job). Retention becomes a
   `DROP TABLE` of the oldest partition instead of batched deletes.
3. Copy the data month by month, newest first, with the API still writing. Then rename the tables
   in a short transaction, keeping a view or trigger for writes during the copy.
4. Nothing in the services changes: they query by `tenant_id` + time, which prunes partitions.

The same applies to `usage_rollups_hourly`, but it is about 100× smaller, so it is unlikely to be
needed.

## 4. Old quota columns on `PlanVersion`

**Dropped** (2026-12-24, migration `20261224100000_drop_plan_quota_columns`). Before dropping, the
migration writes limit rows for any version that has none, from its columns. Responses that used
the old names (`quotas.maxAgents` …) still carry them, worked out from the limits by
`versionColumns()`. Old-style `quotas` and overage prices in the plan API are still accepted and
become limits.

## 5. Security review of the Phase 48 routes

| Area | Checked | Result |
|---|---|---|
| Workspace usage routes (`/v1/tenant/usage/*`) | Permission on every route, input validation, writes owner-only | ✅ Reads need `workspace:read`. Alarms and requests need `billing:manage`. The unit test `tenant-access` enforces owner-only writes |
| Cross-workspace access (IDOR) | Ids from another workspace | ✅ `tenant-isolation-http` includes checkout, alarms, add-ons and requests. Every query is tenant-scoped by the Prisma extension |
| Admin routes | Permission on every route | ✅ Platform usage needs `usage:read` (Finance, Super Admin). Overrides and deleting files need `customers:manage_limits`. Both are in the `admin-permissions` matrix |
| Exports | Formula injection, size | ✅ All CSV exports prefix `= + - @` cells. The explorer range is capped at 13 months; activity exports are capped |
| Sign-up | Abuse | ✅ `signupLimiter`, bot guard, disposable domains refused, email code, unverified sign-ups purged after a day, no account enumeration |
| Checkout | Price tampering, replay | ✅ The price is read on the server from the plan version. The plan changes only from a paid invoice (`onInvoicePaid`), and the webhook is idempotent |
| Public API metering | Bypass, flooding | ✅ Counted before the handler, with a plan-aware `apiKeyLimiter`. Logs keep no request bodies |
| Payment hand-over page (`/pay`) | Script injection, origin | ✅ Served on the API origin outside `/v1` (no sign-in cookie there). Its own CSP: nonce scripts plus `sdk.cashfree.com` only. The session id and mode are validated (400 otherwise), and the page is never cached |
| Unaccounted file delete | Deleting a file in use, the wrong store | ✅ Fixed in this review: the file is re-checked against records at delete time. A file in another store (Cloudinary vs local) is refused. A failed delete leaves the row for another try. Audited |

## 6. Production (Neon) rollout

No downtime. Every migration only adds tables, columns or indexes, or fills values. The previous
release keeps working on the new schema.

1. Back up the Neon branch (or create a branch from it).
2. `npx prisma migrate deploy` with `DATABASE_URL` and `DIRECT_URL` pointing at Neon. It applies, in
   order:
   1. `20261223100000_usage_metering`
   2. `20261223140000_storage_inventory`
   3. `20261223160000_storage_snapshots`
   4. `20261223180000_plan_limits` (fills `plan_limits` from the plan columns)
   5. `20261223200000_usage_counters`
   6. `20261223220000_self_serve_signup`
   7. `20261224000000_checkout_sessions`
   8. `20261224020000_api_request_logs`
   9. `20261224040000_alarms`
   10. `20261224060000_addon_checkout`
   11. `20261224080000_quota_requests`
   12. `20261224100000_drop_plan_quota_columns` (back-fills limit rows, then drops the old columns)

   Neon's migration history drifted on 2026-11-17 (see memory note). Run
   `prisma migrate status` first, and resolve any drift before deploying.
3. After each deploy, check that the tables exist (`SELECT to_regclass('public.plan_limits')` and
   similar). Locally, `migrate deploy` has twice recorded a migration with an empty checksum
   without creating anything.
4. Deploy the API.
5. Run the backfills once, in this order:
   1. `node scripts/backfill-usage-dimensions.mjs`
   2. `node scripts/backfill-storage-inventory.mjs`
   3. `node scripts/sync-standard-plans.mjs` (Free / Starter / Growth)
   4. `node scripts/storage-reconcile.mjs` (records unaccounted files and deletes nothing)

   Then let `usage:hourly` catch up. It starts from the oldest row on its first run, and
   `rebuildHourlyRollups` exists if needed.
6. Deploy the web app. Smoke-test as follows:
   - Usage → Overview loads for a customer, and Admin → Platform Usage loads;
   - a Free sign-up gets a code email;
   - a Cashfree sandbox checkout changes the plan only after payment.

Rollback: redeploy the previous API and web app. The new tables are simply unused by the old
release.

## 7. Owner checks (not done by Claude)

1. ⛔ **Cashfree sandbox payment**: a sandbox order and the hand-over now work (two bugs fixed, §7 of `phases.md` 48.18). Entering a test card on Cashfree's page is yours (headless Chromium could not load Cashfree's checkout app). Do this walkthrough with the dev servers running, or on staging:
   1. Sign up Free.
   2. Train an agent.
   3. Reach a limit and see the 402 message with its link.
   4. Upgrade to Starter in the sandbox.
   5. Go over an OVERAGE limit.
   6. Check the next invoice carries the overage line.
2. ⛔ Confirm the plan assumptions: Free / Starter ₹14,999 / Growth ₹39,999, public Free
   sign-up, and learned text and search index counted as storage.
3. ⚙️ Screenshots at three widths of every new page (the per-page checklist is in `phases.md`).
4. ⚙️ A 500 rps load run on staging for public API metering.
5. ⚙️ Free disk on the development machine. C: is full and Docker's disk lives there.
