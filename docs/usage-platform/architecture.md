# Usage, Storage & Plans platform — architecture

Phase 48 (owner request, 2026-12-23). Read with [design.md](design.md) (screens) and
[phases.md](phases.md) (build order and checklists).

The goal is the AWS model applied to this product:

| AWS | Here |
|---|---|
| Service Quotas | **Plan limits** every workspace can see, with a meter per limit |
| Billing console / Cost Explorer | **Usage explorer**: what was used, by which agent, feature, person, when |
| S3 Storage Lens | **Storage dashboard**: every stored byte by category, file type, agent, person, over time |
| CloudWatch metrics + alarms | **Monitoring**: metrics over time, alarms on thresholds |
| Budgets | **Budget alarms** on the estimated charge for the period |
| Quota increase request | **Quota requests**, approved by staff, stored as per-workspace overrides |
| Pricing page + checkout | **Plans** built in admin, bought through Cashfree |

---

## 1. What exists today (2026-12-23) and what is wrong with it

Already built and kept: `Plan` / `PlanVersion` (versioned prices and quotas; grandfathering),
`Subscription` (upgrade now, downgrade at period end, grace, cancel), `Invoice` / `Payment` /
`Refund` / `TenantCredit`, Cashfree hosted checkout and signed webhooks, `UsageRecord` (one row
per metered event), `UsageRollup` (daily), the overage job (messages, call minutes), the admin
cost monitor, and the tenant Usage & Billing page with 4 meters.

Problems this phase has to fix, found while reading the code:

1. **Storage counts only uploaded files.** `storageUsage()` sums `data_sources.size_bytes`. Learned
   text (`knowledge_chunks.content`), vectors (`chunk_embeddings`, 2048 floats each, about 8 KB per
   passage), bot media (`bot-media/…`), call recordings, generated reports, parsed copies, website
   pages and database tables are all stored and all uncounted. A workspace that trains on a
   website or a database uses gigabytes and sees "3 MB".
2. **`0` means "unlimited".** For `monthlyCallMinutes` on Starter that is meant as "none", but
   `getQuota` reads it as unlimited. A Free plan cannot be expressed safely. Limits need an explicit
   `unlimited` flag; `0` must mean zero.
3. **Two different "periods".** Messages use the subscription period; `UsageRecord.periodDate` and
   reports use the calendar month (visible in the current UI: "this billing period" vs "this
   calendar month"). Every period quota must follow the subscription period.
4. **Usage has no dimensions.** A usage row knows tenant, agent and conversation. It cannot answer
   "which feature" (chat, bot, training, calling, API), "who" (team member, API key, end customer,
   system), or "which resource" (which file, bot, database).
5. **No idempotency.** Ingestion retries (3 attempts) and webhook redelivery can record the same
   usage twice.
6. **Checks race.** `assertFits` reads the total and then writes; two uploads at once both pass.
   Count limits (agents, bots) are checked the same way.
7. **API calls are not counted** at all, and only some limits exist (no bots, calling agents,
   knowledge databases, live APIs, API calls).
8. **No self-serve way in.** Workspaces are created from a signed contract (Phase 6). A Free plan and
   "buy a plan" need a self-serve sign-up and checkout.

---

## 2. Three kinds of number, kept apart

Every figure on every screen is one of these. Mixing them is how billing systems become wrong.

| Kind | Example | Stored as | Truth |
|---|---|---|---|
| **Counter** (flow) | messages, tokens, API calls, call minutes, pages crawled | append-only events → rollups | `usage_records` |
| **Gauge** (level) | bytes stored, agents, bots, team members | an inventory, measured now | `storage_objects` and the owning tables |
| **Entitlement** | "25,000 messages", "10 GB" | plan version limits + overrides + add-ons | `plan_limits`, `tenant_limit_overrides`, `tenant_add_ons` |

And one derived kind, never stored as truth: **enforcement counters** (`usage_counters`), a fast
running total used to say yes/no. They are rebuilt from truth every night, and any drift is logged.

---

## 3. Components

```
                 ┌───────────────────────────── writers ─────────────────────────────┐
 chat / widget / bots / calling / ingestion / reports / API / uploads / bot media / recordings
        │ meter(event)                         │ storage.track(object)
        ▼                                      ▼
 ┌──────────────┐  idempotent insert   ┌──────────────────┐
 │ Metering     │─────────────────────▶│ usage_records    │ (ledger, 13 months)
 │ service      │                      └────────┬─────────┘
 │              │  conditional ++      ┌────────▼─────────┐     hourly job
 │              │─────────────────────▶│ usage_counters   │   ┌────────────────────┐
 └──────┬───────┘   (enforcement)      └──────────────────┘   │ usage_rollups_hourly│
        │ asks                                                 └─────────┬──────────┘
 ┌──────▼───────┐ reads  ┌──────────────┐                                │
 │ Entitlement  │◀──────▶│ plan_limits, │      ┌──────────────────┐      │
 │ resolver     │ Redis  │ overrides,   │      │ storage_objects  │──────┤ daily job
 │ (cache 60 s) │ cache  │ add-ons      │      └──────────────────┘      ▼
 └──────────────┘        └──────────────┘      ┌──────────────────┐ ┌──────────────┐
                                               │ storage_snapshots│ │ alarms       │──▶ notifications
                                               └──────────────────┘ └──────────────┘
 Read side: Usage API (rollups only, never raw scans) ──▶ tenant dashboards, admin dashboards
 Money side: plans ──▶ checkout (Cashfree) ──▶ subscription ──▶ invoices (+ overage, add-ons)
```

| Module | File (planned) | Owns |
|---|---|---|
| Meter catalogue | `src/config/meters.js` | every metric: unit, kind, feature, billable, display |
| Limit catalogue | `src/config/limits.js` | every limit key: unit, period, which meter or gauge measures it, default mode |
| Metering | `src/services/metering.service.js` | `meter()` (replaces `recordUsage`, which stays as a wrapper) |
| Storage inventory | `src/services/storage-inventory.service.js` | `trackObject`, `releaseObject`, learned-text and vector sizes, reconcile |
| Entitlements | `src/services/entitlement.service.js` | `resolveEntitlements(tenantId)`, cache, invalidation |
| Enforcement | `src/services/quota.service.js` | `reserve`, `release`, `assertCount`, threshold events |
| Rollups | `src/services/usage-rollup.service.js` (extended) | hourly rollups, daily storage snapshots, reconciliation |
| Usage read API | `src/services/usage-query.service.js` | every dashboard query, bounded and cached |
| Monitoring | `src/services/alarm.service.js` | alarm evaluation, state changes, notifications |
| Checkout | `src/services/checkout.service.js` | plan purchase through the existing invoice + Cashfree flow |
| Quota requests | `src/services/quota-request.service.js` | request → staff decision → override |

---

## 4. Data model

New tables are tenant-scoped (added to `TENANT_SCOPED_MODELS`) unless marked *platform*. Money is
integer minor units (`BigInt` where a sum can pass 2³¹). Bytes are `BigInt`.

### 4.1 Metering

**`UsageRecord`**: extended, not replaced, so history and existing reports keep working.

| New column | Type | Why |
|---|---|---|
| `feature` | enum `UsageFeature`: CHAT, BOT, TRAINING, CALLING, API, REPORTS, INBOX, INTEGRATION, SYSTEM | "how much did bots use" |
| `channel` | text? | widget, whatsapp, telegram, email, voice, api |
| `actorType` | enum `UsageActor`: MEMBER, API_KEY, END_USER, SYSTEM | "who used it" |
| `actorId` | uuid? | team member or API key id; never an end customer's personal data |
| `resourceType`, `resourceId` | text?, uuid? | which data source, bot, database, report, call |
| `idempotencyKey` | text? | unique per tenant; a retried job records once |
| `periodStart` | timestamp | the **subscription** period this belongs to (replaces calendar `periodDate` for quotas) |

`UsageMetric` gains: `API_CALLS`, `PAGES_CRAWLED`, `MEDIA_MINUTES`, `BOT_SESSIONS`,
`WEBHOOK_DELIVERIES`, `DATABASE_ROWS_READ`. Unique index `(tenant_id, idempotency_key)` where the key
is not null.

**`UsageRollupHourly`**: `bucketStart` (hour, UTC), `tenantId`, `agentId`, `metric`, `feature`,
`quantity BigInt`, `costMinor BigInt`, `events Int`; unique on all key columns. "No agent" is stored
as the nil UUID, not NULL, because a Postgres unique index treats NULLs as distinct and the upsert
would duplicate rows. Every dashboard reads this table, never `usage_records`. Day, week and month
views are sums over hours; at about 13 metrics × 9 features × a few agents × 24 × 90 days that is a
few hundred thousand rows per large workspace over the 90-day window, which stays fast on the key index.

The existing daily `UsageRollup` stays for the admin cost monitor until Phase 48.17 moves it.

### 4.2 Storage

**`StorageObject`**: one row per stored thing, so every byte can be explained.

| Column | Notes |
|---|---|
| `tenantId`, `agentId?` | |
| `category` | enum `StorageCategory`: TRAINING_FILE, LEARNED_TEXT, VECTORS, PARSED_COPY, BOT_MEDIA, BOT_FLOW, CALL_RECORDING, REPORT, BRANDING, CONVERSATIONS |
| `contentClass` | enum `ContentClass`: PDF, DOCUMENT, SPREADSHEET, PRESENTATION, IMAGE, AUDIO, VIDEO, WEB_PAGE, TEXT, DATABASE, RECORD, JSON, OTHER |
| `bytes` | BigInt |
| `ownerType`, `ownerId` | data_source, bot, phone_call, report, tenant… |
| `storageKey`, `provider` | where the blob lives (local, cloudinary), so orphans can be found |
| `createdByType`, `createdById` | who added it |
| `createdAt`, `updatedAt`, `deletedAt` | timeline; a delete gives the space back at once |

Unique `(owner_type, owner_id, category)`: tracking is an upsert, so re-ingesting a file replaces its
size rather than adding to it.

**Measured, not uploaded.** LEARNED_TEXT is `sum(octet_length(content))` of a source's chunks plus
metadata; VECTORS is `embeddings × (dimensions × 4 + 8)` bytes per embedding version kept. Both are
written when a source reaches INDEXED and released when it is deleted or re-learned. CONVERSATIONS is
measured nightly per agent (message text). This is the "what you store is what we keep" rule: the
customer sees exactly what costs us money.

**`StorageSnapshot`**: daily, per `(date, tenantId, agentId, category, contentClass)`: `bytes`,
`objects`. This is the "how much, when" growth chart.

### 4.3 Entitlements

**`PlanLimit`** replaces the quota columns on `PlanVersion` (columns kept and back-filled during
migration, removed in 48.18):

| Column | Notes |
|---|---|
| `planVersionId`, `key` | key from the limit catalogue; unique together |
| `value` | BigInt; **0 means none** |
| `unlimited` | boolean; the only way to say "no limit" |
| `mode` | enum `LimitMode`: HARD (stop), OVERAGE (allow, bill), SOFT (allow, warn) |
| `overageUnit`, `overagePriceMinor` | e.g. per 1,000 messages ₹399; per 1 GB-month ₹… |
| `alertPercents` | int[] default {80,100} |

Limit catalogue (first version): `ai_agents`, `bots`, `calling_agents`, `team_members`,
`data_sources`, `knowledge_databases`, `live_apis`, `integrations`, `storage_bytes`,
`messages_per_period`, `call_minutes_per_period`, `api_calls_per_period`, `reports_per_period`,
`embedding_tokens_per_period`, `pages_crawled_per_period`, `max_file_bytes`, `max_media_minutes`,
`api_requests_per_minute`. Features (on/off) stay in `PlanVersion.features`.

**`TenantLimitOverride`**: `tenantId`, `key`, `value`, `unlimited`, `reason`, `expiresAt?`,
`approvedById`, `quotaRequestId?`. Platform-managed, visible to the tenant.

**`AddOn`** *(platform)*: `key`, `name`, `limitKey`, `amount`, `priceMinor`, `cycle`, `isActive`.
**`TenantAddOn`**: `tenantId`, `addOnId`, `quantity`, `startsAt`, `endsAt?`, `subscriptionId`;
billed on each subscription invoice.

**Effective limit** = override (if present, and not expired) **else** plan limit, **plus** active
add-ons for that key. `resolveEntitlements` returns all keys in one object, cached in Redis for 60
seconds under `ent:{tenantId}:{version}`; any plan, override, add-on or subscription change bumps
the version so the next request sees it.

### 4.4 Enforcement counters

**`UsageCounter`**: `tenantId`, `key`, `periodStart` (period quotas) or the epoch (gauges),
`used BigInt`, `alertedPercent Int` (highest alert already sent), `updatedAt`; unique on the first
three.

### 4.5 Monitoring

**`Alarm`**: `tenantId`, `name`, `metric` (a meter, a limit percentage, or `ESTIMATED_CHARGES` for
budgets), `filter` (json: agentId, feature), `window` (HOUR, DAY, PERIOD), `comparator`,
`threshold`, `state` (OK, ALARM, INSUFFICIENT_DATA), `channels` (in-app, email), `enabled`,
`lastEvaluatedAt`, `createdById`.
**`AlarmEvent`**: `alarmId`, `fromState`, `toState`, `value`, `at`. Notifications go through the
existing notification service.

**`ApiRequestLog`**: `tenantId`, `apiKeyId`, `method`, `route` (the route pattern, never the raw
URL with ids or query), `status`, `durationMs`, `at`. Kept 7 days, for "recent requests" and error
drill-down. Counting does not depend on it (see 6.3).

### 4.6 Money

**`CheckoutSession`**: `tenantId`, `planVersionId`, `billingCycle`, `amountMinor`, `invoiceId`,
`status` (OPEN, PAID, EXPIRED, FAILED), `expiresAt`, `createdById`, `idempotencyKey`. A checkout is
an invoice paid through the existing Cashfree flow; the plan change is applied by the payment
webhook, never by the browser coming back.

**`QuotaRequest`**: `tenantId`, `key`, `currentValue`, `requestedValue`, `reason`, `status`
(PENDING, APPROVED, REJECTED, CANCELLED), `decidedById`, `decidedAt`, `decisionNote`.

---

## 5. Key flows

### 5.1 Recording usage — `meter(event)`

1. Validate the metric against the catalogue (unknown metric → error in development, logged in production).
2. Fill `periodStart` from the tenant's current subscription period (cached with entitlements).
3. `INSERT … ON CONFLICT (tenant_id, idempotency_key) DO NOTHING`. If nothing was inserted, stop:
   it was recorded already.
4. If the metric backs a period limit, add it to `usage_counters` (step 5.2, unconditional form).
5. Never throws into the caller: losing a usage row must not fail a customer's chat. Failures are
   logged with a counter so the reconcile job can report them.

### 5.2 Checking a limit before work happens — `reserve(tenantId, key, n)`

```sql
INSERT INTO usage_counters (tenant_id, key, period_start, used) VALUES ($1,$2,$3,0)
  ON CONFLICT DO NOTHING;
UPDATE usage_counters SET used = used + $n, updated_at = now()
 WHERE tenant_id = $1 AND key = $2 AND period_start = $3
   AND ($unlimited OR used + $n <= $limit)
RETURNING used;
```

One statement decides, so two uploads at once cannot both slip under the limit. No row returned →
HARD: `402 QUOTA_EXCEEDED` with `{ key, limit, used, unit, upgradeUrl, requestUrl }`; OVERAGE: add
anyway and mark the event `overage: true`; SOFT: add anyway and warn. If the work then fails,
`release()` subtracts the reservation. Crossing an `alertPercents` step (compared with
`alertedPercent`) sends one notification per step per period.

Count limits (agents, bots, members, databases) use the same counter as a gauge, incremented on
create and decremented on delete, in the same database transaction as the create or delete.

### 5.3 Storage

Upload: `reserve('storage_bytes', size)` → store blob → `trackObject` (upsert). Failure → release.
Ingestion reaching INDEXED: measure LEARNED_TEXT and VECTORS, `reserve` the difference from the
previous size; if storage is full and the mode is HARD the source ends as FAILED with "Storage is
full" (the file stays, nothing half-learned is kept). Delete: `releaseObject` for every category of
the owner, in the same transaction as the soft delete.

### 5.4 Nightly reconcile (02:00 UTC)

For each tenant: recompute every gauge from its owning tables, recompute period counters from
`usage_records`, recompute storage from `storage_objects` and real chunk/vector sizes; write
corrections and log `{ tenant, key, before, after }` when they differ. Then write
`storage_snapshots` for the day. Then list blobs with no live `storage_objects` row (orphans) for
the admin. A drift above 1% raises an admin alarm, because it means a writer is missing a hook.

### 5.5 Buying a plan

Pricing page → choose plan + cycle → `POST /v1/billing/checkout` (amount computed on the server from
the plan version, never sent by the browser) → invoice (SUBSCRIPTION) + Cashfree order → hosted
checkout → Cashfree webhook (signature checked, recorded in `processed_webhooks` so a redelivery does
nothing) → invoice PAID → subscription moved to the plan version (upgrade now with proration credit;
downgrade at period end, as Phase 8 already does) → entitlement version bumped → in-app notice and
email. A failed or abandoned payment leaves the old plan untouched; the session expires after 30
minutes.

### 5.6 Free plan

A self-serve sign-up (email code, the existing bot guard) creates the workspace with a Free
subscription at ₹0: no invoice, no payment, a monthly period from the sign-up day. Free limits are
HARD (no overage on Free). This adds a public sign-up next to the existing contract-led provisioning,
which stays for Enterprise.

---

## 6. Scale and performance

1. **Dashboards never scan raw events.** Every chart reads hourly rollups or daily snapshots. Raw
   events are read only for the activity log, one page at a time, by index.
2. **Budgets** (checked in each phase's performance step):

   | Path | Budget |
   |---|---|
   | `meter()` added to a request | p95 < 5 ms |
   | `reserve()` | p95 < 10 ms |
   | entitlement resolution (cached) | p95 < 2 ms |
   | dashboard API, 90 days, tenant with 1M events | p95 < 300 ms |
   | hourly rollup of 1M new events | < 60 s |
   | nightly reconcile, 1,000 tenants | < 10 min |

3. **API call counting** uses Redis: `INCRBY api:{tenant}:{period}` per request (and per key and
   route, by minute bucket), flushed to `usage_records` and counters every minute by one job holding a
   lock. Enforcement of `api_calls_per_period` reads Redis. If Redis is down, the counter falls back to
   the Postgres path, which is slower but keeps the count correct.
4. **Retention**: raw usage 13 months; hourly rollups 13 months, then daily; storage snapshots 2 years;
   API request log 7 days; alarm events 1 year. A retention job deletes in batches of 10,000 by index.
   If `usage_records` passes about 50M rows, it moves to monthly partitions (raw SQL migration; noted
   in 48.18).

---

## 7. Security

1. Every new tenant table goes into `TENANT_SCOPED_MODELS`, and every new route is in the
   tenant-isolation HTTP test (cross-workspace reads return 404).
2. Permissions: tenant `usage:read` (dashboards), `billing:manage` (checkout, add-ons),
   `alarms:manage`, `quota-requests:create`; admin `plans:manage`, `quotas:manage`,
   `usage:read-platform`. Each is in the permission catalogue and the effective-access page.
3. Prices and amounts are always computed on the server. The browser sends a plan version id and a
   cycle, nothing else.
4. Cashfree webhooks: signature verified on the raw body, timestamp window, idempotent through
   `processed_webhooks`. The success page only polls; it never activates anything.
5. Usage events carry ids, never personal data: no message text, no phone numbers, no emails in `meta`.
6. CSV exports neutralise formula injection (cells starting `= + - @` are prefixed with `'`) and are
   capped (100,000 rows) and rate limited.
7. Quota errors tell the workspace its own limit and use, nothing about other workspaces.
8. Admin overrides and plan publishes are written to the audit log with before/after values.
9. Metric names, filters and time ranges in query APIs are validated against the catalogue (no
   free-form column or SQL), ranges capped at 13 months, granularity tied to range.

---

## 8. Decisions

| Decision | Why | Alternative rejected |
|---|---|---|
| Ledger + rebuildable counters | ledger explains every charge; counters make checks fast | a balance column alone (one missed update and it is wrong forever) |
| Limits in a table, not columns | new limits without migrations; per-limit mode and overage price | a column per limit (today's model, 9 migrations and counting) |
| Explicit `unlimited`, `0` = none | Free plan needs real zeros | `0 = unlimited` (today; silently unsafe) |
| Count learned text and vectors as storage | they are the real cost; honest to the customer | count uploads only (today) |
| Subscription period for all quotas | one period on every screen and invoice | calendar month for some meters |
| Nil UUID for "no agent" in rollups | upserts stay unique | NULL (duplicates under unique index) |
| Redis for API call counting | per-request Postgres writes would be the hottest write in the system | write a row per request |
| Plan change applied by webhook | the browser can be closed, faked or replayed | activate on return URL |
| GB = 1024 MB = 1024³ bytes, shown as "GB" | matches what customers' operating systems show | decimal GB |

## 9. Open questions for the owner

1. Three self-serve plans = **Free, Starter (₹14,999/mo), Growth (₹39,999/mo)**, with Enterprise kept
   as the custom, contract-led plan? (Starter and Growth prices are today's seed values.)
2. Public self-serve sign-up for the Free plan from the website (today workspaces come only from
   contracts)?
3. Count learned text and vectors toward the storage limit (recommended), or uploads only?
