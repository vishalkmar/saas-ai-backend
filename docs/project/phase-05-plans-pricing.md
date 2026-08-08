# Phase 5 — Plans & Pricing Configuration Engine

**Goal:** a data-driven plan system so every other module can feature-gate off one source of truth.
**Status:** complete. All 11 modules.
**Date:** 2026-08-02

---

## What was built

Full reference in `docs/feature-flags.md`. The decisions worth repeating:

### The registry lives in code, the matrix lives in data

`src/config/feature-flags.js` declares **which flags exist**; the database decides **which
plans have them**. That split is deliberate: flag keys are referenced by code
(`hasFeature(tenantId, 'whatsapp')`), so a typo should be catchable, while the matrix is a business
decision Admin edits daily.

Consequences that fall out of it for free:

- The API validates against the registry, so `{"whatapp": true}` returns **422 instead of being
  stored** and silently granting nothing forever.
- The Admin toggle grid and the marketing comparison table both render their **rows** from the
  registry, so adding a flag makes it appear in both with no frontend change.
- A test fails the build if a flag exists in code but is not documented in
  `docs/feature-flags.md` — the docs cannot drift.

### Versioning: the rule that makes module 5.05 real

> If anybody is subscribed to the current version, editing pricing creates a **new version**.
> If nobody is, the current version is edited **in place**.

Both halves matter. A version per keystroke while drafting buries the real history in noise; editing
in place once somebody is subscribed retroactively changes what they agreed to.

Tested directly: a tenant subscribed on v1 does **not** gain a feature added in v2, keeps the quota
they signed up for, and keeps what they already had. Unchanged fields carry forward rather than
resetting to defaults.

### Gating denies by default

A tenant with **no active subscription has no features at all** — not the defaults of some plan. A
suspended or churned account must lose capability; anything else keeps a non-paying customer
working. There is a test that loops every registry key and asserts all of them are denied.

`assertFeature` raises **402 `FEATURE_NOT_IN_PLAN`**, distinct from 403, so the UI can offer an
upgrade rather than a dead end.

Resolution is **memoised per request**, not in a TTL cache. A request checking a dozen flags should
not make a dozen queries — but caching authorisation _across_ requests means a downgrade keeps
granting access until the cache expires. There is a test asserting both halves: consistent within a
request, re-read on the next one.

### One source for marketing and admin (module 5.06)

`GET /v1/plans` is public, cacheable, and returns only public, active plans at their **current**
version. The marketing pricing page reads it; the Admin config writes it. The site cannot advertise
a feature the plan does not grant, and a prospect can never be shown a superseded price.

### The toggle grid

Plans across the top, flags down the side. A matrix, not a form per plan — the question an admin is
answering is "which tier gets this?", which is a comparison, not an edit of one record. Each cell
saves independently.

Prices are entered in **rupees** and stored in **paise**, with that conversion in exactly one place;
getting it wrong is a hundred-fold pricing error.

---

## Verified

```
backend   npx eslint .   → clean
backend   npx vitest run → 191 passed (9 files; 30 new)
frontend  npx eslint .   → clean
frontend  npx vite build → built in 2.2s
```

Live against Neon and the **real Cashfree sandbox**:

```
public /v1/plans → 13 feature rows, 7 quota rows, 2 public plans
enterprise correctly absent (private)
admin toggles whatsapp off → public table shows false immediately → toggled back
Cashfree: plan cfsync_…_v1_monthly ACTIVE, ₹19,999, interval MONTH
```

The minor→major conversion checked against Cashfree's own record: `1999900` paise stored, `19999`
rupees at the gateway.

---

## What the sandbox taught us

Two Cashfree requirements that are not obvious from the documentation, and would have been guesses
without calling the real API:

1. **`plan_interval_type` must be uppercase.** `month` → `400 should be DAY WEEK MONTH YEAR`.
2. **`plan_name` rejects parentheses.** `"Growth (monthly)"` → `400 allows only alpha numerics & few
special characters`. Names are now sanitised to alphanumerics, spaces and hyphens.

Worth noting that both failures were _handled correctly_ while being wrong: the plan saved, the sync
failure was logged, and the business could still change its price list. Best-effort sync is the
right design and it proved itself before the code was even correct.

---

## The flaky suite, fixed properly

The Phase 2 log noted a worker crash under argon2's memory cost and put it down as a capacity
observation. With 191 tests it happened again — so it was a real problem, not a one-off.

Root cause: the suite hashes hundreds of passwords across parallel workers at 39 MiB each, which is
gigabytes of transient allocation. Fixed by using the cheapest legal argon2 parameters **in the test
environment only**. Test hashes are discarded at the end of the run and defend nothing, so paying
production cost for them bought only an unreliable suite.

Production parameters are unchanged. Three consecutive full runs are now clean, and the suite went
from ~35s to ~24s.

---

## Deliberate decisions

| Decision                                         | Why                                                                                                |
| ------------------------------------------------ | -------------------------------------------------------------------------------------------------- |
| Flag registry in code, matrix in data            | Keys are referenced by code and should be typo-catchable; the matrix is a daily business decision. |
| Unknown flag/quota keys are rejected, not stored | A silently-stored typo grants nothing forever and is invisible.                                    |
| New plans start with every flag off              | A plan should grant what somebody chose, not what the last edit left set.                          |
| Per-request memo, not a TTL cache                | Caching authorisation across requests is a stale-permission bug waiting to happen.                 |
| No subscription ⇒ no features                    | Suspension has to actually remove capability.                                                      |
| Pricing/quotas/features share one endpoint       | They are one decision; splitting them would produce two plan versions for one edit.                |
| Cashfree sync is one-way and best-effort         | Our DB is the source of truth; a gateway outage must not block a price change.                     |
| Cashfree plan id carries the version             | Their plans are immutable once referenced — mirrors our own versioning rule.                       |
| Archiving retains subscribers                    | Retiring a plan is a sales decision, not a reason to break a paying customer.                      |

---

## Follow-ups

- **Plan-change proration** (upgrade/downgrade mid-cycle) is Phase 8's subscription lifecycle work;
  the version a subscription points at is the input it needs.
- **Quota enforcement** — `getQuota` returns the limit, but nothing counts usage against it until
  Phase 29's metering. `QuotaExceededError` exists and is unused by design.
- **Trial handling.** `trialDays` is stored and surfaced; the trial→paid transition is Phase 8.
- **Cashfree resync action.** A failed sync is logged but there is no "retry sync" button yet; the
  next pricing edit retries it. Worth a button on the plans screen once Phase 7 depends on it.
- **Per-tenant overrides.** Everything is plan-level today. If a single enterprise customer needs one
  extra flag, the current answer is a private plan — which is probably right, but worth revisiting
  when the first one asks.
