# Database Schema

> Phase 1 deliverable (module 1.15). Source of truth is
> `prisma/schema.prisma`; this document explains _why_ the schema looks
> the way it does. When they disagree, the schema wins and this file is wrong.

---

## 1. Principles

**Money is an integer in minor units.** Every monetary column is `Int`, named
`*_minor`, and paired with a 3-letter ISO `currency`. `₹14,999.00` is stored as
`1499900`. Floats accumulate rounding error, and a billing system that is wrong
by a paisa per invoice is wrong in an audit.

**Every tenant-scoped table carries `tenant_id`, indexed.** Not because a join
through the parent would be impossible, but because a filter you have to
_derive_ is a filter someone will eventually forget. The column is denormalised
onto grandchildren (`messages`, `knowledge_chunks`, `system_prompt_configs`)
specifically so the isolation layer can pin every query with one predicate.

**Soft delete on tenant-visible entities.** `deleted_at` on tenants, users,
agents, data sources, integrations and plans. A tenant clicking "delete" must
not be able to destroy data that billing, audit or a support investigation still
references. Hard deletion happens only in the Phase 6 offboarding job, after the
contractual retention window.

**Append-only where the record is evidence.** `audit_logs` and `lead_activities`
have `created_at` but no `updated_at`, and nothing in the codebase updates them.
An audit trail that can be edited is not an audit trail.

**Versioned where the past must stay true.** `plan_versions`,
`system_prompt_configs`, `contract_documents` and `email_templates` are all
versioned rather than updated in place — see §4.

---

## 2. Entity map

```
                    ┌───────────┐
                    │   Lead    │──── converts to ───┐
                    └─────┬─────┘                    │
                          │                          ▼
                    ┌─────▼──────┐            ┌─────────────┐
                    │  Contract  │─ gates ──▶ │   Tenant    │
                    └────────────┘            └──────┬──────┘
                          │                          │
                    ┌─────▼──────┐    ┌──────────────┼──────────────┐
                    │    Plan    │    │              │              │
                    └─────┬──────┘    ▼              ▼              ▼
                          │    ┌────────────┐ ┌───────────┐ ┌─────────────┐
                    ┌─────▼──────┐│TenantUser│ │   Agent   │ │   ApiKey    │
                    │PlanVersion ││          │ └─────┬─────┘ └─────────────┘
                    └─────┬──────┘└──────────┘       │
                          │                    ┌─────┼─────────────┐
                    ┌─────▼────────┐           ▼     ▼             ▼
                    │ Subscription │   ┌───────────┐ ┌──────────┐ ┌────────────┐
                    └─────┬────────┘   │DataSource │ │  System  │ │Integration │
                          │            └─────┬─────┘ │ Prompt   │ └────────────┘
                    ┌─────▼─────┐            │       │ Config   │
                    │  Invoice  │            ▼       └──────────┘
                    └─────┬─────┘   ┌────────────────┐
                          │         │ KnowledgeChunk │
                    ┌─────▼─────┐   └────────────────┘
                    │  Payment  │
                    └─────┬─────┘         ┌──────────────┐   ┌──────────┐
                          │               │ Conversation │──▶│ Message  │
                    ┌─────▼─────┐         └──────────────┘   └──────────┘
                    │  Refund   │
                    └───────────┘
```

Cross-cutting, attached to a tenant but not to an agent: `UsageRecord`,
`UsageRollup`, `Report`, `SupportTicket`, `WebhookEndpoint`, `EmailLog`,
`Notification`, `AuditLog`.

---

## 3. Tables by area

### Identity & access

| Table                                      | Purpose                                                                   |
| ------------------------------------------ | ------------------------------------------------------------------------- |
| `admin_staff`                              | Internal team. Coarse role on an enum column, optional fine-grained role. |
| `tenant_users`                             | A customer's own team. Unique on `(tenant_id, email)`.                    |
| `roles`, `permissions`, `role_permissions` | Fine-grained RBAC layered on the enum roles.                              |
| `sessions`                                 | One row per refresh token, so Phase 2 can list and revoke devices.        |
| `password_reset_tokens`                    | Hashed, single-use, expiring.                                             |

Emails are `citext`, so `Owner@acme.com` and `owner@acme.com` cannot become two
accounts. Enforced by the database rather than by remembering `.toLowerCase()`.

Both `admin_staff` and `tenant_users` exist as separate tables on purpose. They
are separate auth realms (spec §10.1) and must never be one table with a
`type` column — that is one bad `WHERE` away from a tenant user reaching admin
screens.

### Sales pipeline

| Table                | Notes                                                                                                                          |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| `leads`              | UTM/referrer captured at creation. `converted_tenant_id` is unique — one lead becomes at most one tenant.                      |
| `lead_notes`         | Free-text notes from sales.                                                                                                    |
| `lead_activities`    | Append-only timeline, including `from_stage`/`to_stage` for every move.                                                        |
| `contract_templates` | Versioned clause templates.                                                                                                    |
| `contracts`          | `body_snapshot` freezes the rendered text at send time — the template may change later, but what the customer signed must not. |
| `contract_documents` | Versioned files, unique on `(contract_id, version)`.                                                                           |

### Plans & billing

`Plan` holds the marketable identity (name, key, ordering). Every number that
can change — price, quota, feature flags — lives on `plan_versions`, and a
`Subscription` references a **specific version**. Raising the Growth price does
not silently re-price existing subscribers, and an invoice can always be
explained against the terms in force when it was raised.

| Table                | Notes                                                                                                                       |
| -------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| `subscriptions`      | `failed_payment_count` + `grace_period_ends_at` drive Phase 8 dunning.                                                      |
| `invoices`           | Subtotal / discount / tax / total held separately; `tax_rate_bps` in basis points, so 18% GST is `1800` and needs no float. |
| `invoice_line_items` | One row per charge; overage lines are added by the Phase 8 job.                                                             |
| `payments`           | `raw_payload` keeps Cashfree's untouched response so reconciliation can re-derive our view from the gateway's own record.   |
| `refunds`            | Separate table — a refund is an event, not a mutation of the payment.                                                       |

### Agents & knowledge

| Table                   | Notes                                                                                                                                                          |
| ----------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `agents`                | Unique on `(tenant_id, slug)`. `live_prompt_config_id` is the published persona version.                                                                       |
| `system_prompt_configs` | Versioned per agent, unique on `(agent_id, version)`; Phase 19 rolls back by pointing the agent at an earlier row.                                             |
| `data_sources`          | One row per uploaded or crawled item. `status` is the ingestion state machine: `UPLOADED → SCANNING → PARSING → CHUNKING → EMBEDDING → INDEXED` (or `FAILED`). |
| `knowledge_chunks`      | Chunk **metadata**. The embedding vector itself lives in the vector store; `vector_id` is the handle and `namespace` is `{tenant_id}/{agent_id}`.              |

`knowledge_chunks` is unique on `(data_source_id, chunk_index, embedding_version)`.
The `embedding_version` in that key is what lets Phase 17 re-embed a source
alongside the live index and swap atomically, instead of deleting rows that
in-flight queries are still reading.

### Channels & conversations

| Table           | Notes                                                                                                                                                               |
| --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `integrations`  | One row per connected channel. `credentials` is JSON, encrypted at rest in Phase 30, and never returned raw by any endpoint.                                        |
| `api_keys`      | Only `key_hash` is stored — the plaintext key is shown once, at creation. `key_prefix` exists so the UI can display `sk_live_a1b2…` without holding the secret.     |
| `conversations` | Unique on `(tenant_id, channel, external_id)`, which makes inbound webhook delivery idempotent — WhatsApp redelivering a message cannot fork a second conversation. |
| `messages`      | `citations` holds the retrieved chunks behind an answer, powering source attribution.                                                                               |

### Usage, support, audit

| Table             | Notes                                                                                                                                          |
| ----------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| `usage_records`   | Raw events, with `period_date` (a `DATE`) alongside `occurred_at` so daily rollups group on an indexed column rather than casting a timestamp. |
| `usage_rollups`   | Unique on `(tenant_id, period_date, metric)` — the aggregation job upserts, so a re-run is safe.                                               |
| `support_tickets` | `sla_due_at` is indexed for the breach sweep.                                                                                                  |
| `audit_logs`      | `before`/`after` JSON, plus `request_id` to tie an entry back to the exact HTTP request in the logs.                                           |

---

## 4. Why four things are versioned

| Versioned               | If it weren't                                                                                                                       |
| ----------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| `plan_versions`         | Editing a live plan would retroactively change what existing subscribers pay and are entitled to.                                   |
| `system_prompt_configs` | A bad persona edit would go straight to production with no way back, and no record of what the agent was actually saying last week. |
| `contract_documents`    | You could not prove which document version a customer signed.                                                                       |
| `email_templates`       | An `EmailLog` row would point at a template whose content has since changed, so you could not reproduce what was actually sent.     |

---

## 5. Tenant isolation

Two layers, because one is not enough:

1. **Schema** — `tenant_id` on every scoped table, indexed, non-null.
2. **Query layer** — `src/lib/tenant-scope.js`, a Prisma extension that
   injects the tenant filter on every read and write.

The extension is deny-by-default. A query against a tenant-scoped model with no
tenant in the request context throws `TenantIsolationError` rather than running
unfiltered. Deliberate cross-tenant access (admin screens, background jobs,
seeds) must be wrapped in `runAsSystem('reason', fn)`, which is greppable.

Two behaviours are worth calling out:

- Passing a **different** `tenant_id` explicitly — in a `where` or in `create`
  data — is **rejected**, not silently rewritten. Quietly correcting it would
  turn an attempted cross-tenant access into a successful-looking write.
- `findUnique` cannot be pre-filtered (a unique `where` accepts only unique
  fields), so its result is checked afterwards and dropped if it belongs to
  another tenant.

`TENANT_SCOPED_MODELS` in that file is the security boundary. A unit test reads
the Prisma DMMF and fails if any model with a `tenant_id` column is missing from
it, so the list cannot drift as the schema grows.
`tests/integration/tenant-isolation.test.js` then attacks a real database from
tenant A's session across 17 scenarios — read, write, delete, create, compound
unique lookup — and asserts none of them reach tenant B.

---

## 6. Extensions

Declared in the datasource block and created by the initial migration:

| Extension  | Used for                                              |
| ---------- | ----------------------------------------------------- |
| `citext`   | Case-insensitive email uniqueness.                    |
| `pgcrypto` | `gen_random_uuid()`, digest functions.                |
| `vector`   | Declared now, used in Phase 17 for embedding columns. |

Local Postgres therefore has to be the `pgvector/pgvector` image, not stock
`postgres` — `docker compose up -d` handles that.

---

## 7. Migrations

```bash
npm run db:migrate            # create + apply a migration in development
npm run db:migrate:deploy     # apply pending migrations (CI / production)
npm run db:reset              # drop, re-migrate, re-seed (destructive)
```

Migrations are committed to the repository and applied in CI before the test
suite runs, so a schema change that breaks a query fails the PR rather than the
deploy.
