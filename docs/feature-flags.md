# Feature Flags & Quotas

> Phase 5 deliverable (module 5.11).
> **The registry in `src/config/feature-flags.js` is the source of truth.**
> A test (`tests/integration/plans.test.js`) fails the build if a flag exists in code but is not
> described here, so this document cannot quietly go stale.

Capability is decided by the plan, never hardcoded per tenant. The Admin toggle grid edits the
matrix; the backend reads it through one helper; the marketing pricing page renders from the same
source. There is exactly one place a capability is decided.

---

## Two kinds of limit

|           | Flags                           | Quotas                      |
| --------- | ------------------------------- | --------------------------- |
| Type      | boolean                         | integer                     |
| Answers   | _may_ they?                     | _how much_?                 |
| Stored in | `plan_versions.features` (JSON) | a column on `plan_versions` |
| Example   | `voice_calls`                   | `monthly_call_minutes`      |

Keeping them apart matters: a flag that also carries a number ends up encoded as `-1 means
unlimited`, and every call site has to remember that convention.

---

## Contract

- Keys are **permanent**. Renaming one is a migration across every stored `features` blob.
- A **missing key reads as `false`**. Adding a flag does not retroactively grant it.
- An **unknown key is rejected** at the API boundary — `{"whatapp": true}` returns 422 rather than
  being stored and silently granting nothing forever.
- A new plan starts with **every flag off**, and is opened deliberately.
- Flags live on `plan_versions`, not `plans`, so editing a live plan cannot change what existing
  subscribers already have (see §5).

---

## Usage

Backend — checked server-side, because the UI is not a security boundary:

```js
import { assertFeature, hasFeature, getQuota } from '../services/plan.service.js';

await assertFeature(tenantId, 'voice_calls');           // throws 402 if not included
if (await hasFeature(tenantId, 'hybrid_search')) { … }  // boolean
const limit = await getQuota(tenantId, 'monthlyMessageQuota');
```

`assertFeature` raises **402 `FEATURE_NOT_IN_PLAN`**, deliberately distinct from 403, so the UI can
offer an upgrade rather than an access-denied dead end.

**A tenant with no active subscription has no features at all** — not the defaults of some plan.
A suspended or churned account must lose capability; defaulting to anything else keeps a non-paying
customer working.

Resolution is **memoised per request**, not in a TTL cache. A request checking a dozen flags should
not make a dozen queries, but caching authorisation across requests means a downgrade keeps granting
access until the cache expires.

Frontend — the tenant's resolved flags arrive with their profile; the Phase 12 shell hides or locks
nav items whose flag is false.

---

## The flags

Groups match the Admin toggle grid.

### Channels

| Key              | Gates                                                   | Enforced in |
| ---------------- | ------------------------------------------------------- | ----------- |
| `website_widget` | Embeddable chat bubble and its domain-locked public key | Phase 25    |
| `whatsapp`       | WhatsApp Business connector, inbound and outbound       | Phase 22    |
| `email_channel`  | Agent reads and replies from the tenant's support inbox | Phase 23    |
| `voice_calls`    | Real-time voice agent, call UI and call recording       | Phase 21    |

### Developer

| Key               | Gates                                               | Enforced in |
| ----------------- | --------------------------------------------------- | ----------- |
| `api_access`      | Live API keys and the public REST/SDK surface       | Phase 26    |
| `custom_database` | Read-only connection to the customer's own database | Phase 24    |
| `ssh_access`      | Shell-level access for bespoke deployments          | Phase 24    |

### AI

| Key              | Gates                                                       | Enforced in |
| ---------------- | ----------------------------------------------------------- | ----------- |
| `hybrid_search`  | Keyword + vector retrieval instead of vector alone          | Phase 17    |
| `priority_model` | Answers start on the strongest model in the failover chain  | Phase 18    |

`priority_model` is a *starting point*, not an on/off switch. A plan without it starts one link
down the chain — still a real model, not a degraded answer — and both tiers fail over through the
rest of the chain identically. Neither tier can be left unable to answer.

### Reporting

| Key             | Gates                                               | Enforced in |
| --------------- | --------------------------------------------------- | ----------- |
| `reports_pdf`   | Generate PDF reports from a plain-language question | Phase 28    |
| `reports_excel` | Generate formatted Excel workbooks                  | Phase 28    |
| `reports_ppt`   | Generate slide decks from query results             | Phase 28    |

### Account

| Key                | Gates                                                             | Enforced in |
| ------------------ | ----------------------------------------------------------------- | ----------- |
| `custom_branding`  | Remove platform branding from the widget; custom colours and logo | Phase 25    |
| `priority_support` | Tighter SLA tier on support tickets                               | Phase 31    |

---

## The quotas

Columns on `plan_versions`:

| Column                | Meaning                          | Enforced in |
| --------------------- | -------------------------------- | ----------- |
| `maxAgents`           | Agents a tenant may create       | Phase 6     |
| `maxDataSources`      | Training sources                 | Phase 13    |
| `maxTeamMembers`      | Tenant users                     | Phase 12    |
| `monthlyMessageQuota` | Messages per billing period      | Phase 29    |
| `monthlyCallMinutes`  | Voice minutes per billing period | Phase 21    |
| `storageMbQuota`      | Uploaded file storage, MB        | Phase 13    |
| `monthlyReportQuota`  | Report generations per period    | Phase 28    |

Plus two overage rates, both integer minor units: `overagePer1kMessagesMinor` and
`overagePerCallMinuteMinor`.

Exceeding a quota raises `QuotaExceededError` — **402 `QUOTA_EXCEEDED`** with
`{ metric, limit, used }` in `details`.

---

## Versioning (module 5.05)

The rule, implemented in `plan.service.js#updatePlanPricing`:

> **If anybody is subscribed to the current version, editing pricing/quotas/features creates a new
> version. If nobody is, the current version is edited in place.**

Both halves matter. Creating a version per keystroke while a plan is still being drafted would bury
the real history in noise; editing in place once somebody is subscribed would retroactively change
what they agreed to and what their invoices can be explained against.

A `Subscription` points at a **`PlanVersion`**, so entitlements are always read through the version
the customer actually signed up on. Tested directly: a tenant on v1 does not gain a feature added in
v2, and keeps the quota they signed up for.

Archiving a plan is a soft delete. It disappears from the pricing page but **existing subscribers
keep working** — retiring a plan is a sales decision, not a reason to break a paying customer.

---

## Cashfree sync (module 5.07)

Plans are mirrored into Cashfree, one Cashfree plan per billing cycle, with the id
`{planKey}_v{version}_{cycle}`. The version is in the id because Cashfree plans are immutable once a
subscription references them — so re-pricing produces a new plan on their side too, mirroring our
own rule.

Sync is **one-way and best-effort**. Our database is the source of truth; a gateway outage must not
stop the business changing its own price list, so a failure is logged and the plan still saves.

Two things the sandbox taught us, neither obvious from the docs:

- `plan_interval_type` must be uppercase (`MONTH`, not `month`).
- `plan_name` rejects parentheses — names are sanitised to alphanumerics, spaces and hyphens.

Enterprise plans are skipped: their pricing is negotiated per contract, so there is no list price to
mirror.

---

## Adding a flag

1. Add it to `FEATURE_FLAGS` in `src/config/feature-flags.js` — key, label, description,
   group, and the phase that enforces it.
2. Add a row to the right table above. **The build fails until you do.**
3. Gate the backend path with `assertFeature`. **Never gate only in the UI.**
4. Gate the UI so the feature is hidden or locked rather than failing on click.
5. Add a test asserting a plan without the flag is refused server-side.

The Admin toggle grid and the marketing comparison table both pick it up automatically — both render
their rows from the registry served by `GET /v1/admin/plans/registry` and `GET /v1/plans`.
