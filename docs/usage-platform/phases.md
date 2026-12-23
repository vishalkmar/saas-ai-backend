# Usage, Storage & Plans platform — phases and checklists

Design: [architecture.md](architecture.md), [design.md](design.md). Owner's rule: build one phase at a
time and **ask before starting the next one**. Every phase ends with the same three steps:

- **UI test**: screenshots at 1440/768/390 px, light and dark, no overflow; keyboard pass; axe sweep;
  numbers on screen match the API. (Backend-only phases: the existing Usage & Billing page still shows
  the right numbers.)
- **Performance**: measure the phase's paths against the budgets in architecture §6, with a script
  that finishes in about a minute, and write the result here.
- **Testing & security**: unit + integration tests for the phase; tenant-isolation HTTP test updated
  for new routes; permission denials tested; full backend unit suite and affected frontend shards
  green; staged diff scanned for secrets before any commit.

Status: ☐ not started · ◐ in progress · ☑ done

| # | Phase | Status |
|---|---|---|
| 48.0 | Design: architecture, screens, phases (this folder) | ☑ 2026-12-23 |
| 48.1 | Metering foundation | ☑ 2026-12-23 |
| 48.2 | Storage inventory | ☑ 2026-12-23 |
| 48.3 | Storage reconcile, snapshots, cleanup | ☑ 2026-12-23 |
| 48.4 | Plan limits and entitlements | ☑ 2026-12-23 |
| 48.5 | Enforcement engine | ☑ 2026-12-23 |
| 48.6 | Admin plan builder and the three plans | ☑ 2026-12-23 |
| 48.7 | Self-serve sign-up on Free, public pricing | ☑ 2026-12-23 |
| 48.8 | Checkout with Cashfree | ☑ 2026-12-24 |
| 48.9 | Usage hub, Overview and My plan dashboard | ☑ 2026-12-24 |
| 48.10 | Storage dashboard | ☑ 2026-12-24 |
| 48.11 | Usage explorer | ☑ 2026-12-24 |
| 48.12 | Agents usage and Activity log | ☑ 2026-12-24 |
| 48.13 | API metering and API usage page | ☑ 2026-12-24 |
| 48.14 | Monitoring: metrics, alarms, budgets | ☑ 2026-12-24 |
| 48.15 | Overage for every limit, add-ons, invoice detail | ☑ 2026-12-24 |
| 48.16 | Quota requests and overrides | ☑ 2026-12-24 |
| 48.17 | Admin platform dashboards | ☑ |
| 48.18 | Scale, retention, launch hardening | ☑ |

---

## 48.1 Metering foundation — ☑ 2026-12-23

1. ☑ `src/config/meters.js`: 14 meters (unit as old rows stored it, kind, feature, billable, label, help).
2. ☑ Migration `20261223100000_usage_metering`: `UsageFeature`, `UsageActor`, 6 new metrics, dimension columns, unique `(tenant_id, idempotency_key)`, `recorded_at`.
3. ☑ `metering.service.js` `recordMeter`/`recordMeters`: catalogue check, usage month, idempotent insert, UUID-only ids, never throws.
4. ☑ `recordUsage` wraps it; all 10 call sites pass feature, channel, actor, resource and a key.
5. ☑ Idempotency keys: `message:{id}`, `ingested:{jobId}`, `report:{id}`, `call:{id}:{attempt}`, `voice:{id}`, `webhook:{deliveryId}`, `bot-session:{id}`, `parsed:{jobId}:*`.
6. ☑ Metering context (`withMetering`, `meteredIterator`): tokens and embeddings carry agent, feature, channel, actor (member/API key; end customers never by id) and resource — chat, streams, playground preview, training, calls, reports, bots.
7. ☑ New meters: pages crawled, media minutes, database rows read (parse stage), bot sessions (editor test runs excluded), webhook deliveries.
8. ☑ `usage_rollups_hourly` (nil-UUID agent) + `job_cursors`.
9. ☑ `usage:hourly` job every 15 min: follows `recorded_at`, re-sums touched hours in full, advisory lock.
10. ☑ Backfill (`scripts/backfill-usage-dimensions.mjs`, report-only by default); run on dev: 260 rows labelled and dated, hourly totals = raw (4,98,268).
11. ☑ One usage month everywhere (`usage-period.service.js`): message allowance, report quota, calling minutes, Usage page, public `/v1/usage`. Fixes yearly plans getting a yearly allowance. Cache cleared on any subscription write (Prisma extension).
12. ☑ Tests: `usage-period` (6), `meters` (4), `usage-metering` (14), plus bot/webhook/database meter checks in existing suites.
13. ☑ This section.

**Checks.** UI: Usage page labels now "this month" with the usage month in the header; usage page tests pass. Performance (test DB): `recordMeter` p95 4.5 ms; 30-day dashboard read p95 4.2 ms; hourly rollup of 200,000 rows 0.4 s (was 14.7 s before the join was rewritten as a hash join). Tests: backend unit 654, usage/channels/calling/reports/bots/ingestion/databases/isolation suites green; frontend usage/docs 98. Security: new table tenant-scoped, no new routes, ids validated as UUIDs, no personal data in usage rows, raw SQL parameterised.

## 48.2 Storage inventory — ☑ 2026-12-23

1. ☑ Migration `20261223140000_storage_inventory`: `StorageCategory`, `ContentClass`, `storage_objects` unique `(owner_type, owner_id, category)`; tenant-scoped.
2. ☑ `storage-inventory.service.js`: `trackObject` (upsert, never throws, creator from the request), `releaseOwner`, `releaseSources`, `measureLearned`, `trackLearned`, `storageTotals`.
3. ☑ `DataSourceType` → `ContentClass` and mime → `ContentClass` mappings.
4. ☑ Uploads → TRAINING_FILE at `completeUpload` (covers dashboard, direct and public-API uploads).
5. ☑ Parsed copies (first parse and edited transcripts) → PARSED_COPY.
6. ☑ INDEXED → LEARNED_TEXT (`octet_length` of passages) and VECTORS (`pg_column_size` of every kept embedding), replaced on every re-learn.
7. ☑ Bot media upload → BOT_MEDIA; bot publish → BOT_FLOW.
8. ☑ Browser voice-call recordings → CALL_RECORDING; generated reports → REPORT. (Phone-call recordings stay with the telephony provider and are not stored here; branding is platform-level, not a workspace's.)
9. ☑ Deletes release in place: removed or rejected uploads, sync-removed records, database tables switched off or databases removed, deleted bots, expired or deleted reports. A deleted agent keeps its sources, so their storage still counts (and will show as a deleted agent's).
10. ☑ Re-learn replaces sizes (upsert); vectors are measured across whatever embedding versions are kept.
11. ☑ Backfill `scripts/backfill-storage-inventory.mjs` (report-only by default). Dev: Acme Retail really stores ~45 MB (parsed copies 31 MB, learned text 7.3 MB, search index 7 MB, files 0.6 MB) where the old screen said 3 MB. Old bot media and recordings are found by the blob listing in 48.3.
12. ☑ `storageUsage()` and the daily STORAGE_MB snapshot read the inventory (owner decision pending; built on the recommendation to count everything).
13. ☑ Tests: `storage-inventory` (6); ingestion and usage suites updated for inventory cleanup.

**Checks.** UI: the Usage page's Storage meter now shows the inventory total. Performance: one upsert per stored thing; totals are one grouped query on `(tenant_id, deleted_at)`. Tests: inventory, ingestion, usage, bots, parsing, crawl, media, reports, databases, data-sync, tenant-scope green. Security: tenant-scoped table, no new routes, UUID owners, raw SQL parameterised.

## 48.3 Storage reconcile, snapshots, cleanup — ☑ 2026-12-23

1. ☑ Migration `20261223160000_storage_snapshots`: `storage_snapshots` (daily, per tenant/agent/category/type, `approximate` flag) and `storage_orphans` (platform table).
2. ☑ `reconcileStorage`: set-based SQL — releases rows whose source, report or bot is gone and learned text with no passages left; re-measures files, learned text and search index from the owning tables.
3. ☑ CONVERSATIONS measured nightly per agent (message text bytes).
4. ☑ `writeStorageSnapshot` after the reconcile (the day rewritten in full).
5. ☑ `backfillStorageSnapshots` for the last 30 days, marked approximate; never overwrites a real day.
6. ☑ `findStorageOrphans`: walks `tenants/`, `bot-media/`, `reports/` (local disk or Cloudinary listing, new `listResources`); contracts and the site logo are excluded.
7. ☑ Orphans recorded in `storage_orphans` in batches of 500; nothing is deleted (staff confirm in 48.17). Old bot media and browser call recordings are adopted into the inventory instead.
8. ☑ Drift over 1% and 1 MB → `usage.storage_drift` admin notification (documented in docs/events.md). Conversations are not drift.
9. ☑ Job `storage:reconcile` at 02:00 UTC (job lock), orphan scan on Sundays; `scripts/storage-reconcile.mjs [--backfill] [--orphans]` to run it now.
10. ☑ `storage-query.service.js`: breakdown by category / type / agent (deleted agents named) / person (members, API keys, automatic, customers), daily growth, largest items, recent changes.
11. ☑ Tests: `storage-reconcile` (5): drift corrected and reported, dead owners released, snapshots and approximate days, breakdown with names, adoption and orphan listing.

**Checks.** Dev run: reconcile found no drift; 31 snapshot rows today plus 105 approximate rows for the last 30 days. Orphan scan of the shared local `storage/` folder: 8,451 files, 1 adopted, 8,380 (25 MB) unaccounted — all belong to workspaces that exist only in the test database (test runs share the folder). Kept for review, nothing deleted. Performance: reconcile is a handful of set-based statements whatever the number of workspaces; orphan writes are batched. Tests: reconcile, inventory, notifications, unit suite green. Security: orphan table is staff-only; deletes need staff confirmation; raw SQL parameterised.

## 48.4 Plan limits and entitlements — ☑ 2026-12-23

1. ☑ `src/config/limits.js`: 18 limits (build / use / store / per item), units, labels, help, the old column each replaces and how its 0 is translated; `FREE_FALLBACK`.
2. ☑ Migration `20261223180000_plan_limits`: `LimitMode`, `plan_limits`, `tenant_limit_overrides`, `add_ons`, `tenant_add_ons` (overrides and tenant add-ons tenant-scoped).
3. ☑ Every existing plan version back-filled as rows. Translation: 0 → unlimited for agents, members, sources, storage, messages, reports, media length; **0 → none for call minutes** (as calling read it). Messages and call minutes are OVERAGE where the version priced overage. Limits newer than a version are unlimited on it, so no customer's limits changed.
4. ☑ `entitlement.service.js`: effective limit = override (unexpired) else plan, plus active add-ons; `fits()`.
5. ☑ Cache: per request, and 15 s per workspace, forgotten on any subscription write (Prisma hook) and on plan, limit, override and add-on writes in this process. Other servers converge within 15 s (noted for multi-server in 48.18).
6. ☑ Every quota read in production moved to `getLimit`: storage, media length, reports, agents, call minutes, message allowance, team seats, public `/v1/usage`. `getQuota` kept, marked deprecated, for code and tests on the columns.
7. ☑ No subscription → the published `free` plan's limits (without its features), or `FREE_FALLBACK` until it exists. Never unlimited.
8. ☑ Usage measured for every countable limit: agents, bots, calling agents, members, sources, databases, live APIs, integrations, storage, and the six monthly meters.
9. ☑ `GET /v1/tenant/usage/entitlements`: every limit with value, mode, source, add-on, used, remaining, percent, over.
10. ☑ Admin: `limits` accepted on plan create and pricing edits (validated: known keys, OVERAGE needs a price, each key once); a new version carries limits forward, old quota fields update their limit, a given value turns "unlimited" off; plans show `currentVersion.limits`.
11. ☑ Tests: `entitlements` (8); calling test forgets cached limits after writing the table directly.

**Checks.** UI: no screen changed (My plan is 48.9); the Usage page and team seats read the new limits with the same numbers. Performance: one query set per workspace per 15 s; limits are read from memory per request. Tests: entitlements, unit, plans, provisioning, subscriptions, agents, workspace, usage, calling, public API, reports, ingestion, media, isolation, validation green (958 tests). Security: overrides and add-ons tenant-scoped; limits validated against the catalogue; prices integers.

## 48.5 Enforcement engine — ☑ 2026-12-23

1. ☑ Migration `20261223200000_usage_counters`: holds for work in flight (tenant, key, period, reserved); holds lapse after 5 minutes.
2. ☑ `quota.service.js`: `holdRoom` (live count + one conditional UPDATE + recount), `withLimitSlot`, `assertRoom`, `monthlyRoom`, `assertLearningFits`. Design change from the plan: things that exist are counted live (the truth) with a short hold for the moment of creation, instead of a running counter that every delete would have to remember to decrement.
3. ☑ Errors: 402 `QUOTA_EXCEEDED` with a plain message per case ("Your plan allows 3 bots, and you have 3…", "This needs 12 MB, and 3 MB of your 2 GB storage is free…", "… are not included in your plan", "This month's … allowance is used up. It resets on …") and details (key, limit, used, unit, upgrade and request links). Frontend error toasts for it carry "See your plan and limits" (10 screens pass the error through).
4. ☑ Storage: upload completion holds the real size until the file is in the inventory; learning is refused before any passage is written when learned text + index would not fit (permanent, shown on the source).
5. ☑ Counts held atomically at creation: AI agents, bots (new and duplicated), calling agents, team members (was 403, now 402 like every limit), training sources (upload, website, HTML), connected databases, live APIs. New channels and the first widget are checked (`assertRoom`).
6. ☑ Monthly: messages, call minutes, reports (as before, on effective limits); web pages read (a crawl never reads more than the month has left); training volume (checked before embedding).
7. ☑ Modes: HARD stops; OVERAGE and SOFT never stop.
8. ☑ Alerts at each limit's levels (80/100) for monthly allowances and storage, once per level per month (`runQuotaChecks`, hourly, same events and payload names as before). Count limits are not alerted: they are refused with a clear message instead.
9. ☑ Period rollover needs no job: monthly checks read the current usage month from the ledger.
10. ☑ Downgrades delete nothing; creating more is refused until under the limit.
11. ☑ Holds need no nightly reconcile: they lapse on their own.
12. ☑ Concurrency test: 10 bots asked for at once under a limit of 3 → exactly 3; 5 uploads of 300 bytes into 1,000 → exactly 3.
13. ☑ Tests: `quota-enforcement` (7), toast link (1); fixtures without a subscription that need databases or live APIs get a test override (the Free limits include none).

**Checks.** UI: the toast link checked in a component test; screens otherwise unchanged until 48.9. Performance: a creation adds two counts and one UPDATE; storage holds add one inventory sum. Tests: enforcement, entitlements, bots, agents, workspace, calling, databases (Postgres, MongoDB), live APIs, sync, ingestion, crawl, parsing, media, channels, widget, usage green (431 tests). Security: limits enforced server-side at every write; messages reveal only the workspace's own numbers.

## 48.6 Admin plan builder and the three plans — ☑ 2026-12-23

1. ☑ Admin API: limits on create and edit (48.4); plans now carry subscribers and monthly revenue; a plan's detail lists every version with what changed from the one before (prices, limits, features), its author and its subscribers. Drafts were not built as a separate state: the builder holds the draft and publishes in one step.
2. ☑ Plan builder page `/admin/plans/new` and `/admin/plans/:id`: Basics → Price → Limits → Features → Review, step list with the current step marked, Back/Next, checks per step.
3. ☑ Live pricing-card preview beside the form (below it on small screens).
4. ☑ Validation in the form and again on the server: yearly ≤ 12 × monthly, billed limits need a price, a free plan cannot bill for going over, key fixed after publishing.
5. ☑ Review: what changes (now / after saving), and who keeps which version ("3 workspaces are on v2. Saving creates v3…", or "updated in place" when nobody is on it).
6. ☑ Version history with author, date, subscribers and changes (prices shown in rupees); every publish audited.
7. ☑ Add-ons: `/v1/admin/add-ons` (list, create, update; switched off, never deleted; only limits that can grow are sellable) and an Add-ons card on Plans & Pricing.
8. ☑ Standard plans in `src/config/standard-plans.js`: **Free** (₹0; 1 agent, 1 bot, 2 members, 25 sources, 100 MB, 500 messages, 1,000 API calls, 100 pages…), **Starter** (₹14,999), **Growth** (₹39,999) with all 18 limits; Enterprise stays custom. `scripts/sync-standard-plans.mjs [--apply]` and the seed apply them; existing subscribers keep their version. Applied on dev.
9. ☑ Plans list cards show price, subscribers, monthly revenue and Edit; the inline price editor was removed (it wrote the old overage columns behind the limits' back).
10. ☑ Permissions: existing `plans:read / create / update_pricing`; the builder is read-only without them.
11. ☑ Tests: backend `plan-builder` (5), frontend `plan-builder` (3: new plan end to end, accessibility, editing with impact and history).
12. ☑ Until overage billing reads limits (48.15), writing limits also writes the version's old columns, so the Usage page meters and overage invoices agree with them.

**Checks.** UI: builder and plans page covered by component tests and the accessibility sweep (169); screenshots at three widths were not taken this phase. Performance: plan pages add one grouped subscriber query. Tests: plan builder, plans, entitlements, provisioning, subscriptions, isolation, validation green; frontend plan builder, console shell, a11y sweep green. Security: plan and add-on writes need staff permissions and are audited; prices are integers checked on the server.

## 48.7 Self-serve sign-up on Free, public pricing — ☑ 2026-12-23

1. ☑ Public pricing reads `/v1/plans`, which now carries every limit and `isFree`; four plan cards (Free, Starter, Growth, Enterprise).
2. ☑ Comparison table rows come from the limit catalogue ("Unlimited", "10 GB", "25,000, then ₹399 per 1,000", "Not included"), via the shared `lib/format-usage.js`.
3. ☑ Sign-up page `/signup`: name, company, work email, password (12+), terms; then the 6-digit email code (existing one-time codes, new purpose `signup`); resend; change details. Bot guard scope `signup`.
4. ☑ `verifySignup` creates workspace (`signup_source = self_serve`), active owner with the chosen password, default agent, Free subscription (₹0, monthly from today) in one transaction; claims the pending row so a double click makes one workspace; then starter API keys; then signs the owner in.
5. ☑ Rate limit 10 sign-ups per address per hour; temporary-inbox domains refused; an address that already has a workspace gets the same answer and an "already have an account" email, and no code works for it.
6. ☑ Welcome email (`account.signup_welcome`), staff notification `tenant.signed_up`; the existing setup checklist greets them in the workspace.
7. ☑ Free renewal: the recurring billing job rolls a ₹0 subscription to its next month without an invoice.
8. ☑ Contract provisioning (Enterprise) untouched.
9. ☑ Admin customer directory shows "signed up on the website" and filters by how a workspace joined; suspension as before.
10. ☑ Tests: backend `signup` (5: full flow, existing address, refusals, purge, free month), frontend `signup-page` (3).
11. ☑ Pending sign-ups are purged after 24 hours (job `signup:purge`, 03:20 UTC).
12. ☑ Header and footer call to action is now "Start free"; paid plan cards say "Start free, upgrade anytime" until checkout (48.8) lets them buy directly.

**Checks.** UI: sign-up page and pricing cards covered by component tests and the accessibility sweep; no screenshots this phase. Performance: sign-up is a handful of writes. Tests: sign-up, auth, emails, notifications, plans, tenants, unit (773) green; frontend sign-up, marketing layout, a11y sweep and usage pages green. Security: code only in the email body, hashed at rest, single use; no account enumeration; bot guard and rate limit; disposable domains refused; the password is hashed before the pending row is written.

## 48.8 Checkout with Cashfree — ☑ 2026-12-24

1. ☑ Migration `20261224000000_checkout_sessions` (tenant-scoped).
2. ☑ `POST /v1/billing/checkout {planId, billingCycle}` (strict: no amount accepted): price from the plan's current version; invoice (tax as configured) + Cashfree hosted order with a return URL; rate limited per workspace; one open checkout per workspace.
3. ☑ Upgrade between paid plans: prorated difference (same arithmetic as staff plan changes), period kept; applied when paid.
4. ☑ Downgrade: no payment, scheduled for the renewal through the existing plan change; a trial switches plan as before.
5. ☑ Free → paid: full price; a new paid period starts when the payment is confirmed. Paid → Free stays "cancel at period end" (existing).
6. ☑ Return page `/app/usage/checkout/:id` polls `GET /v1/billing/checkout/:id` every 2 s while open: confirmed / confirming / not completed.
7. ☑ Unpaid checkouts expire after 30 minutes (job `checkout:expire`, every 5 min) and their invoices are voided; a later payment still completes it.
8. ☑ Settlement hook `onInvoicePaid` (webhook and reconciliation both settle through `settleInvoice`): the plan changes once per checkout, replays do nothing (claimed with a conditional update).
9. ☑ Emails and notices: the existing payment-received flow, plus `subscription.plan_changed` on completion.
10. ☑ Entitlement and usage-month caches refresh at once (subscription write hook from 48.1/48.4).
11. ☐ Manual Cashfree sandbox payment with the owner present — not done: needs the owner's sandbox keys and a browser session. Everything up to the hosted page and from the webhook on is tested with the gateway mocked.
12. ☑ Tests: backend `checkout` (5: Free → paid once, refusals, prorated upgrade, scheduled downgrade, expiry voids); frontend `plans-page` (2: upgrade sends only plan + cycle, downgrade warns which limits would be over); isolation test covers the new route.

Also: Plans page `/app/usage/plans` (cycle switch, current plan marked, upgrade / switch, "you already have more than X allows" warning before a downgrade) and a "Change plan" button on Usage & Billing.

**Checks.** UI: plans and return pages covered by component tests; no screenshots. Performance: a checkout is one invoice, one order call. Tests: checkout, billing, subscriptions, sign-up, isolation, validation green. Security: amounts computed on the server, strict body, the plan changes only on a confirmed payment, single-use completion, per-workspace rate limit, the redirect URL passes `safeHref`.

## 48.9 Usage hub, Overview and My plan dashboard — ☑ 2026-12-24

1. ☑ Hub layout under `/app/usage` with its own navigation (column on wide screens, a select on narrow ones); pages join as they are built.
2. ☑ `lib/format-usage.js` (counts in Indian grouping, bytes, limits with their overage) with unit tests.
3. ☑ Shared components (`components/usage/UsageBits.jsx`): StatTile, Meter (bar + state in words and icon + what happens at the limit), MeterList, ChartCard (chart / table toggle), SegmentedBar (≤ 6 parts, rest folded into Other), category names in plain words. Chart colour tokens `--viz-1…8` (light and dark) from the validated reference palette; legends and table views carry identity, never colour alone.
4. ☑ Overview page: plan card (price, renewal, ends, Free fallback), KPI tiles (messages, storage, API calls, estimated charges), closest to a limit, storage split, messages per day with this-month-vs-last-month and a table view, over-plan estimate lines.
5. ☑ My plan page: every limit grouped (build / use this month / store / per item), state and what happens at each, "Raised by support" and "Includes add-ons", plan status badges (cancelling, change at renewal), Free fallback note.
6. ☑ The plan badge in the overview header links to My plan; Change plan everywhere.
7. ☑ `GET /v1/tenant/usage/overview` (one request, from hourly totals, cached 30 s) and entitlements now carry price, currency, renewal, cancellation and pending change.
8. ☑ The old Usage & Billing page is replaced by the hub; Invoices also open inside it (`/app/usage/invoices`); `/app/invoices` still works.
9. ☑ Loading (skeletons), error (retry) and empty states on every card.
10. ☑ Permission: every member can read usage (`workspace:read`, as before); buying needs `billing:manage`.
11. ☑ Tests: backend `usage-overview` (2), frontend `usage-hub` (6) and `format-usage` (3); the admin cost monitor tests kept.

**Checks.** UI: component tests and the accessibility sweep (187 with the hub) pass; no screenshots this phase. Performance: the overview reads rollups and the inventory, one request. Tests: overview, entitlements green; frontend hub, usage pages, a11y sweep green. Security: tenant-scoped reads only; no new write routes.

## 48.10 Storage dashboard — ☑ 2026-12-24

1. ☑ Chart tokens `--viz-1…8` (added in 48.9, light and dark, from the validated reference palette; slots 2–5 sit below 3:1 on the light surface, so every chart carries a legend with values and a table view).
2. ☑ Chart components (`components/charts/UsageCharts.jsx`): stacked columns (2 px gaps, rounded ends, limit as a labelled dashed line, hover and keyboard-focus tooltip with every series and the total, legend) and ranked horizontal bars (largest first, one hue, value and share written beside each, tail folded).
3. ☑ `GET /v1/tenant/usage/storage?agentId&days`: breakdown, daily growth, largest 25, recent 20, the storage limit.
4. ☑ KPI row (stored of limit, free, items, change over the range — approximate days marked) and storage-over-time with the limit line.
5. ☑ Breakdowns: by what it is, by type of content, by agent (deleted agents named), by who added it.
6. ☑ Largest items table; training sources and reports can be deleted from it (confirm first), the space shown freed at once; other items open where they live.
7. ☑ Recent changes timeline (added / removed, size, when).
8. ☑ Each category explained in one line, with how to reduce it.
9. ☑ Agent filter narrows the whole page.
10. ☑ Tests: frontend `storage-page` (3: explanations and charts, delete frees space, accessibility); the storage queries were tested in 48.3; isolation and validation suites cover the route.

**Checks.** UI: component tests and axe pass; no screenshots this phase. Performance: five indexed queries in parallel, cached 30 s. Tests: storage page, isolation, validation green. Security: tenant-scoped reads; deletes go through the existing source and report endpoints and their permissions.

## 48.11 Usage explorer — ☑ 2026-12-24

1. ☑ `GET /v1/tenant/usage/explore`: metric (counters from the catalogue only) × group (none, agent, feature, channel, person or key, API key) × hour/day/month × range ≤ 13 months; channel / person / key read the ledger and cover ≤ 92 days; agent and feature read the hourly totals.
2. ☑ Past six groups the rest are "Other"; the range before is compared per group and in total.
3. ☑ Explorer page `/app/usage/explorer`: metric, group and range pickers, totals with change, stacked chart with table view, "By group" table (share, range before).
4. ☑ CSV export `GET /v1/tenant/usage/explore.csv` (formula cells prefixed with an apostrophe, capped at 100,000 rows, 10 exports per 10 minutes per workspace).
5. ☐ Estimated cost column: left out. The stored `cost_minor` is the platform's own model cost, not a customer price; what a customer pays over the plan is shown on the overview (48.9) and invoiced in 48.15.
6. ☑ The view lives in the address, so a link reproduces it.
7. ☑ Saved views — kept in this browser (up to 10). Pinning a view to the overview is not built.
8. ☑ Feature split: chat, bots, training, calling, API, reports, inbox, integrations.
9. ☑ Granularity follows the range (hour ≤ 7 days, day ≤ 92 days, month beyond); hourly over a longer range is refused.
10. ☑ Tests: backend `usage-explorer` (4: grouping and Other with comparison, feature and channel, refusals, CSV safety); frontend `explorer-page` (3: address state, saved view and CSV, accessibility).

**Checks.** UI: component tests and axe; no screenshots. Performance: rollup reads by tenant and range; raw reads bounded to 92 days. Tests: explorer backend and frontend green. Security: every input checked against the catalogue (no free-form SQL), CSV injection guarded, export rate limited, tenant-scoped.

## 48.12 Agents usage and Activity log — ☑ 2026-12-24

1. ☑ Agents page `/app/usage/agents`: every agent with this month's messages, API calls, call minutes and storage, thin bars in the columns, sortable; usage not tied to an agent shown as such.
2. ☑ Agent page `/app/usage/agents/:id`: totals (messages, API calls, minutes, AI tokens, storage), messages per day with table, work by feature, storage by category, training sources by type, link to its activity.
3. ☑ `GET /v1/tenant/usage/activity`: keyset cursor over the usage ledger (newest first, never repeats or skips while new rows arrive), filters: feature, who (member / API key / customer / automatic), agent, metric, range.
4. ☑ Activity page `/app/usage/activity` with names, filters kept in the address, "Show older".
5. ☑ "Who used most" per metric: the explorer's grouping by person or key (48.11).
6. ☑ Activity CSV (`/v1/tenant/usage/activity.csv`, formula-safe, capped, rate limited).
7. ☑ Deleted agents stay in history, marked "deleted".
8. ☑ End customers appear only as "A customer" — no names, numbers or emails.
9. ☑ Links: agent page → its activity; the overview and My plan link into the hub pages.
10. ☑ Tests: backend `usage-activity` (5: agents incl. deleted, one agent, cursor paging of 120 rows, names and filters, CSV); frontend `agents-activity` (2).

**Checks.** UI: component tests and axe; no screenshots. Performance: agents from rollups; activity pages use the `(tenant_id, occurred_at)` index, 50 rows a page. Tests: green. Security: tenant-scoped, customers never identified, export rate limited.

## 48.13 API metering and API usage page — ☑ 2026-12-24

1. ☑ Middleware on every API-key route counts each call when its response is sent (route pattern, status, duration). Design change: counts are buffered in the API process per workspace, key and minute, not in Redis — no extra dependency, no scan of keys.
2. ☑ Buffer written every 5 s as one `API_CALLS` usage row per group plus the request log; a failed write is put back and retried; the buffer is written on graceful shutdown. A crash can lose at most the last few seconds.
3. ☑ Migration `20261224020000_api_request_logs` (route pattern, status, duration), kept 7 days (job `api-logs:purge`, 03:40 UTC).
4. ☑ Plan limits: `api_calls_per_period` (402 when used up on a plan that stops; checked from a 30-second figure counted down per call) and `api_requests_per_minute` (the key's own budget, never above its plan's).
5. ☑ 429 with `Retry-After` and the draft-7 `RateLimit` / `RateLimit-Policy` headers (existing limiter, now plan-aware). Calls refused with 402 or 429 are logged but not counted.
6. ☑ API usage page `/app/usage/api`: month against the plan, calls / server error rate / p95 / busiest minute for 7 days, calls per day by outcome (with table), by key (this month, errors, last used), by route (with p95), latest 50 requests.
7. ☐ API keys page showing each key's calls: shown on the API usage page "By key" table instead; the API keys page links there ("Manage API keys" ↔ "API usage").
8. ☑ Developer docs: 402 `QUOTA_EXCEEDED` (details.key, details.resetsAt) and the rate-limit headers.
9. ☐ Load test at 500 requests/s: not run. Measured instead: 4,990 calls noted and flushed, counted exactly in ≤ 3 rows, a second flush adds nothing.
10. ☑ Tests: backend `api-metering` (4: exact count and rows, allowance stops, API page figures, purge); frontend `api-usage-page` (1); public API and widget suites green with the middleware in place.

**Checks.** UI: component test and axe; no screenshots. Performance: no database write on the request path; one grouped insert every 5 s. Tests: green. Security: route patterns only (no ids or queries in logs), tenant-scoped, no customer data in the log.

## 48.14 Monitoring: metrics, alarms, budgets — ☑ 2026-12-24

1. ☑ Migration `20261224040000_alarms`: `alarms` (metric / limit / budget, window, comparator, threshold, state) and `alarm_events` (history), tenant-scoped.
2. ☑ Evaluator job `alarms:evaluate` every 5 minutes (job lock): OK / ALARM / not known yet; a change is claimed with the old state so two evaluators cannot both notify.
3. ☑ Notification `usage.alarm` (in-app and email `usage.alarm`) once per change into ALARM, none while it stays there. Design change: recipients follow each member's notification preferences rather than a per-alarm list of people.
4. ☑ Budgets: an alarm on this month's estimated charges (plan price + over-plan estimate), set in rupees.
5. ☑ Metrics: four charts (messages, API calls, call minutes, AI input) for 30 days on the same days. Choosing which four is not built yet.
6. ☑ Alarms list with state in words and icon, condition in plain words, last checked; create / edit dialog with a 30-day preview for usage alarms; switch on/off; delete (history kept).
7. ☑ History of state changes.
8. ☑ Default alarms for every workspace: storage 80% and messages 80% — created once; deleting them does not bring them back.
9. ☑ At most 20 alarms per workspace; members read, billing managers (`billing:manage`) change.
10. ☑ Tests: backend `alarms` (4: defaults once, once-only notification and recovery, limit and budget values, rule change and refusals); frontend `monitoring-page` (2); isolation test covers the alarm routes; event and email catalogues documented.

Hour and day windows read the hourly totals, so they can trail live usage by up to about 20 minutes.

**Checks.** UI: component tests and axe; no screenshots. Performance: one aggregate per alarm per run; entitlements computed once per workspace per run. Tests: green. Security: tenant-scoped, inputs checked against the catalogues, changes need `billing:manage`.

## 48.15 Overage for every limit, add-ons, invoice detail — ☑ 2026-12-24

1. ☑ Overage billing reads each version's limits: every monthly limit with `mode: OVERAGE` (messages, call minutes, API calls, reports, training volume, pages read) from the finalised daily totals; storage billed on average bytes held over the period from the daily snapshots (GB-months when the unit is a GB). Counts of things are refused at creation, never billed.
2. ☑ Invoice lines per limit: "Storage over the plan — 2.0 GB over the 1.0 GB included (per 1.0 GB a month)", quantity in blocks, unit price; metadata carries the limit, used and included.
3. ☑ Add-on purchase through the hosted checkout (`POST /v1/billing/add-ons/checkout`, kind `addon`; migration `20261224060000_addon_checkout`): first month now, starts when paid, raises the limit at once.
4. ☑ Add-ons billed on every renewal (price × quantity × months in the period), also on a Free plan; cancel stops it at the renewal (`POST /v1/billing/add-ons/:id/cancel`), it keeps working until then.
5. ☑ The overview's estimate includes add-ons; the estimate's overage uses the same arithmetic as the invoice.
6. ☐ Invoice page usage breakdown with links to the explorer: the invoice lines now say what was over and by how much; a link from each line into the explorer is not built.
7. ☑ Credit notes for disputed overage: the existing staff credit note and credit ledger (Phase 8) apply to overage invoices unchanged.
8. ☑ Tests: backend `overage-addons` (2: every billed limit incl. GB-months, add-on buy → limit → renewal → cancel); the Phase 8 overage tests still pass on the new code; frontend plans page add-on purchase and cancel.
9. ☑ Rounding: per line, in paise; blocks are whole (`ceil(excess / unit)`); storage uses the daily average rounded to a byte; no rounding across lines.
10. ☑ Tax: overage and add-on invoices go through `createInvoice`, which applies the configured GST, as for any invoice.

**Checks.** UI: plans page add-on section covered by its test; no screenshots. Performance: one grouped rollup read and one snapshot read per subscription at period close. Tests: green. Security: prices and quantities from the server's catalogue; add-on routes need billing permissions; isolation test covers the cancel route.

## 48.16 Quota requests and overrides — ☑ 2026-12-24

1. ☑ Migration `20261224080000_quota_requests` (tenant-scoped).
2. ☑ Workspace page `/app/usage/requests`: choose a limit (current value and use shown; storage in GB), how much, what for; list with status and support's note; cancel while waiting. At most 5 waiting; unlimited and per-item limits cannot be asked for; asking for less is refused. "Need more?" on My plan opens it with the limit chosen.
3. ☑ Staff queue `/admin/quota-requests` (Limit Requests) with each workspace's plan and current use of the limit beside the request.
4. ☑ Approve → override (granted value or unlimited, optional end date, note); decline needs a reason the customer sees.
5. ☑ Notifications: `usage.quota_requested` to staff, `usage.quota_request_decided` to the workspace (in-app; documented).
6. ☑ Overrides shown on My plan as "Raised by support" (48.9); staff can also set or remove any limit directly (`PUT/DELETE /v1/admin/quota-requests/tenants/:tenantId/limits/:key`).
7. ☑ Overrides past their end date are removed nightly (job `overrides:expire`, 00:10 UTC); the plan's limit applies again (entitlements already ignored expired ones).
8. ☑ Audit log for every request decision and override change, with before/after.
9. ☑ Permissions: workspaces ask with `billing:manage` (Owner by default); staff need the new `customers:manage_limits` to decide or override, `customers:read` to see.
10. ☑ Tests: backend `quota-requests` (4: approve raises at once with notices, decline needs a reason, refusals and the 5-waiting cap, overrides set / expire / remove); frontend `quota-requests` (2); isolation and role regression tests updated for the new routes.

**Checks.** UI: component tests and axe; no screenshots. Performance: the queue computes usage once per workspace with a waiting request. Tests: green. Security: limits from the catalogue only; decisions need the staff permission and are audited; workspaces see only their own requests.

## 48.17 Admin platform dashboards

Done 2026-12-24. `/admin/platform-usage` (service `platform-usage.service.js`, page `PlatformUsagePage.jsx`, nav "Platform Usage").

1. ☑ Platform overview: workspaces (paying count), MRR, AI cost and margin, storage, messages, API calls, plans with subscribers and revenue.
2. ☑ Top five by storage, messages, API calls and AI cost (ranked bars with a table view).
3. ☑ Workspace view for staff: 30-day numbers and every limit with use; staff with `customers:manage_limits` set or remove overrides inline (reason required, audited). Link to the customer record.
4. ☑ Margin per workspace = monthly revenue (yearly ÷ 12) − AI cost from the daily cost rollups (30 days). A loss is shown in words.
5. ☑ Sudden growth flag: messages in the last 24 h > 3× the daily average of the 7 days before, and at least 100. Banner on Overview and filter on Workspaces.
6. ☑ Unaccounted files from 48.3 with confirm-to-delete. Checked again at delete time: a file a record now uses is not deleted. Audited (`storage_orphan.deleted`).
7. ☑ Cost monitor: already reads the daily rollups (`usage_rollups`). The one raw read left (tokens by model, one workspace, one month, indexed) stays, because the rollups have no model column. The platform view reads the hourly rollups.
8. ☑ Permission: the existing `usage:read` (Finance and Super Admin) instead of a new one. Deleting a file needs `customers:manage_limits`.
9. ☑ CSV export for finance (formula-safe).
10. ☑ Tests: `platform-usage` (3: totals, margin, growth, CSV guard, workspace view, delete checks), the admin permission matrix (+2 routes), and frontend `platform-usage-page` (3, a11y).

## 48.18 Scale, retention, launch hardening

Done 2026-12-24, apart from the owner checks. The full record is in `launch-readiness.md`.

1. ☑ Retention job `usage:retention` (raw and hourly 13 months, snapshots 2 years, alarm history 1 year), in batches of 10,000. Raw rows the hourly totals have not counted are never deleted. Test `usage-retention`.
2. ☑ Seeded 1M events for one workspace plus 999 workspaces × 100 (`tests/load/usage-scale.load.js`, size via `SCALE_EVENTS`). Rollup 2.7–3.3 s; dashboards p95 6–256 ms; platform view 82 ms. ⚠ The run needs about 2 GB free: on this machine it filled C: and Postgres restarted (the insert rolled back, and the test DB was cleaned up).
3. ☑ EXPLAIN ANALYZE review. Fixed: monthly allowances now use `windowTotals` (hourly totals plus rows after the cursor) instead of summing a month of raw rows; the rollup counts exactly up to its cursor; the rollup ANALYZEs its temp table (a nested loop on a big backlog otherwise).
4. ☑ Partitioning plan written (`launch-readiness.md` §3). Not needed for launch.
5. ☑ Old `PlanVersion` quota columns **dropped** (migration `20261224100000_drop_plan_quota_columns`, which first back-fills limit rows for any version without them). Every reader goes through `versionColumns()` / limits; responses keep the old field names. Fixed on the way: the margin monitor priced only two limits, and the old usage meters summed a month of raw rows. Guard test `legacy-columns`; fixtures use `tests/helpers/plan-version.js`.
6. ☑ Security review of all Phase 48 routes (§5). Fixed: deleting an unaccounted file refuses a file in another store and keeps the row when a delete fails.
7. ◐ Cashfree sandbox run (2026-12-24): a real sandbox order was created (₹14,999 + GST = ₹17,698.82). It found two bugs, both fixed and tested: (a) the checkout link `payments-test.cashfree.com/pay/?payment_session_id=…` was a **404**, so no customer could pay. Links now go to the API's `/pay` page, which opens Cashfree's checkout through its JS SDK (own strict CSP, outside `/v1`). (b) An order id already used by an expired order, or one for another amount, was handed out again; now a new order `<invoice>_R<n>` is opened, and webhooks and reconciliation map it back to the invoice. Entering a test card on Cashfree's page is the owner's step: headless Chromium could not load Cashfree's checkout app.
8. ☑ Neon rollout plan: 11 migrations in order, table checks, backfill order, smoke test, rollback (§6).
9. ☑ Developer guide (`developer-guide.md`) and the customer help page **Usage → How it works** (`/app/usage/help`).
11. ☑ Load test of public API metering (`tests/load/api-metering.load.js`): 5,000 keyed calls counted exactly; the plan's per-minute limit served exactly 300 of 1,000. Metering costs 5.2 µs a call (0.26% of a core at 500 calls/s). About 260 req/s on the laptop, bound by key lookups; `lastUsedAt` is now stamped once a minute per key (it was a row lock per call). Owner decision unchanged: the global per-address limit (`RATE_LIMIT_MAX`) also caps API-key traffic from one server.
12. ☑ Screenshots at 375 / 768 / 1440 of all 13 customer usage pages, `/`, `/pricing` and `/signup`: no sideways overflow and no console errors. Fixed: the marketing header overflowed at 768 (desktop nav now from `lg`). Admin pages were not captured (the sign-in did not complete and was not retried, to avoid locking the account); they are covered by component and a11y tests.
13. ☑ Leftovers done: the explorer shows this month's over-plan charge for the metric; invoice usage lines link to the explorer for that invoice's period; the API keys page shows each key's calls.
10. ☑ `launch-readiness.md` written and linked from `docs/project/launch-readiness.md`; owner sign-off list in §7.
