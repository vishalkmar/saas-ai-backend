# Phase 1 — Core Database Schema & Entities

**Goal:** model every core entity so every later phase has a stable data layer.
**Status:** complete.
**Date:** 2026-08-02

---

## What was built

**37 tables** covering all 24 entities in spec §5, plus the supporting tables those entities imply
(`plan_versions`, `invoice_line_items`, `refunds`, `lead_activities`, `contract_documents`,
`sessions`, `password_reset_tokens`, `usage_rollups`, `webhook_endpoints`, `webhook_deliveries`,
`notification_channel_configs`, `support_ticket_messages`).

Migration `20260801184657_init_core_schema` is applied and committed. Full reasoning per table is in
`docs/schema.md`; the decisions worth repeating here:

**Money as integer minor units.** Every monetary column is `Int` named `*_minor`, with an ISO
currency alongside. Tax rate is basis points (`1800` = 18%), so GST arithmetic needs no float
anywhere in the billing path.

**Plans are versioned; subscriptions point at a version.** `Plan` holds the marketable identity;
everything that can change — price, quotas, feature flags — is on `plan_versions`. This is spec
module 5.05 satisfied structurally, in Phase 1, rather than bolted on in Phase 5: raising a price
cannot retroactively re-price existing subscribers, and any invoice can be explained against the
terms in force when it was raised.

**Personas, contract documents and email templates are versioned too**, for the same reason — see
`docs/schema.md` §4.

**`knowledge_chunks` is unique on `(data_source_id, chunk_index, embedding_version)`.** The
`embedding_version` in that key is what will let Phase 17 re-embed a source alongside the live index
and swap atomically, instead of deleting rows that in-flight queries are still reading.

**`conversations` is unique on `(tenant_id, channel, external_id)`**, which makes inbound webhook
delivery idempotent — WhatsApp redelivering a message cannot fork a second conversation.

**Emails are `citext`.** `Owner@acme.com` and `owner@acme.com` cannot become two accounts, enforced
by the database rather than by remembering to lowercase at every call site.

**Admin staff and tenant users are separate tables.** They are separate auth realms; one table with
a `type` column is one bad `WHERE` away from a tenant reaching admin screens.

---

## Tenant isolation (module 1.13 / 1.14)

The highest-risk part of the phase, so it got the most attention.

`src/lib/tenant-scope.js` is a Prisma client extension that injects the tenant filter on every read
and write against a tenant-scoped model. It is **deny-by-default**: a query with no tenant in the
request context throws `TenantIsolationError` rather than running unfiltered. Deliberate
cross-tenant access must be wrapped in `runAsSystem('reason', fn)`, which is greppable and shows the
reason in review.

Three details that matter:

1. **A mismatched explicit `tenantId` is rejected, not rewritten** — in a `where` _and_ in `create`
   data. See "What the tests caught" below.
2. **`findUnique` is checked after the fact.** A unique `where` accepts only unique fields, so it
   cannot be pre-filtered; the result is dropped if it belongs to another tenant.
3. **The `Tenant` table scopes on `id`**, not `tenantId`.

Two layers of test:

- **Drift guard (unit).** Reads the Prisma DMMF and fails if any model with a `tenant_id` column is
  missing from `TENANT_SCOPED_MODELS`, so the security boundary cannot silently fall behind the
  schema as it grows. Also fails on stale entries.
- **Leakage tests (integration, real Postgres).** 17 scenarios written from the attacker's side:
  given a valid session for tenant A, can `findMany`, `findFirst`, `findUnique`,
  `findUniqueOrThrow`, `count`, a compound-unique lookup, `update`, `updateMany`, `delete`,
  `deleteMany`, `create` or an explicit foreign `tenantId` reach tenant B? All 17 say no.

---

## What the tests caught

**A real bug, found by the integration suite.** `create` with an explicit `tenantId` belonging to
another tenant was silently _rewritten_ to the caller's tenant. The row landed in the right place,
so nothing leaked — but an attempted cross-tenant write returned success, which is exactly the
signal a leak investigation would need and would never see. Reads already rejected a mismatch; the
write path now does the same, through `mergeTenantData`.

**A constraint worth knowing about, not a bug.** Prisma promises are lazy — the isolation code runs
when a query is `await`ed, not when it is built. So the tenant must still be in context at the point
of `await`. Request handlers get this for free because the middleware wraps the whole handler chain,
but building a query in one scope and awaiting it in another loses the tenant. That fails closed
with a `TenantIsolationError`, which is the direction it has to fail in. Documented in the module
header, and the test helpers await inside the scope.

---

## Seed data (module 1.10)

`npm run db:seed` — idempotent, every write an upsert on a natural key. Verified by running it twice
and confirming row counts unchanged. Refuses to run with `NODE_ENV=production`.

Creates 24 permissions, 7 roles, 4 admin staff, 3 plans with v1 pricing and full feature matrices,
3 leads across the pipeline, and one fully-activated demo tenant (Acme Retail) with 3 users, a live
agent, a published persona, 4 data sources in different ingestion states, an active subscription, a
paid invoice with a line item, a Cashfree payment record, a rated conversation with messages, usage
rollups and an in-progress support ticket. Every downstream screen therefore has realistic data to
render from day one.

Passwords use scrypt in a self-describing format (`scrypt$N$r$p$salt$hash`) so the Phase 2 verifier
can recognise seeded accounts and transparently rehash to argon2 on first login.

---

## Verified

```
npx prisma validate                          → valid
npx prisma migrate dev --name init_core_schema → applied
npm run db:seed                              → ok, and idempotent on re-run
npx vitest run                               → 38 passed (17 isolation, 11 health, 10 unit)
npx eslint .                                 → clean
```

---

## Deliberately deferred

| Item                                            | Why                                                                                                                                                                                                  | Lands in |
| ----------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------- |
| ERD image (module 1.11)                         | `docs/schema.md` carries an ASCII entity map and per-table reasoning, which stays correct under edit in a way a rendered PNG does not. A generated ERD is worth adding when the schema stops moving. | Phase 32 |
| pgvector columns                                | The extension is declared and created; no column needs it until retrieval exists.                                                                                                                    | Phase 17 |
| Row-Level Security in Postgres                  | The query-layer extension is the enforcement point today. Database-level RLS is defence in depth and belongs with the hardening pass, where it can be tested as part of a full isolation audit.      | Phase 30 |
| Field encryption for `integrations.credentials` | Column exists and is documented as encrypted-at-rest; the cipher lands with the key-management work.                                                                                                 | Phase 30 |

---

## Follow-ups for Phase 2

- `sessions` and `password_reset_tokens` are modelled and migrated but unused — Phase 2 fills them.
- `AdminStaff.customRoleId` / `TenantUser.customRoleId` and the `roles`/`permissions` tables are
  seeded but not yet enforced; Phase 2 builds the middleware that reads them.
- The seeded scrypt hash format needs a verifier in the Phase 2 password service, plus rehash-on-login.
