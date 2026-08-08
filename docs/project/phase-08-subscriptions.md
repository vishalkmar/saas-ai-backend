# Phase 8 — Billing: Subscription Lifecycle Management

**Goal:** the whole life of a subscription — trial, renewal, plan change,
cancellation — and the scheduler that drives it.
**Status:** complete. All 10 modules.
**Date:** 2026-08-02

---

## What was built

Full reference in `docs/billing.md` §8–§17, including the state machine diagram
(module 8.10). The decisions worth repeating:

### Upgrades and downgrades are deliberately not symmetric

**An upgrade takes effect now.** The customer asked for more, gets it
immediately, and is invoiced for the difference over the days remaining —
credited for the unused part of the old plan, charged for the same days on the
new one. Both sides use the same day count, so neither direction can favour us.

**A downgrade takes effect at the end of the period.** They keep what they have
already paid for; the cheaper terms start with the next invoice. An immediate
downgrade would take away features already paid for _and_ leave us owing money.

The scheduled change is parked in `pendingPlanId` and **`planVersionId` is not
touched** — entitlement is read through it (Phase 5), so a pending downgrade
cannot take a feature away early. The renewal job applies it at the boundary,
before pricing the next invoice.

`effective: 'immediate'` forces a downgrade through for the cases support
genuinely needs, and issues a credit note rather than pretending the money does
not exist.

### Cancelled is not ended

`cancelledAt` records when they asked. `endedAt` records the last day of
service. They differ by the whole remaining period, and conflating them takes
away access somebody has already paid for. The default cancellation keeps the
workspace working to `currentPeriodEnd` and leaves every remaining day as a
window to change their mind — which `resumeSubscription` exists for.

**A customer can never end their own subscription today.** `immediate` is absent
from the tenant-facing schema entirely, not defaulted to false, so no client bug
and no crafted request can cost somebody access they paid for.

### The credit ledger is append-only

`TenantCredit` has positive entries that grant and negative entries that
consume; the balance is the sum. A stored balance column is one missed decrement
away from being wrong with nothing to rebuild it from.

Credit is applied as a **Payment** with `gateway: 'credit'`, not as a discount —
it is money already paid, so it settles the invoice _after_ tax. As a discount
it would reduce the taxable amount, under-reporting the sale and handing back
more than the credit is worth.

### The scheduler refuses to run unsafely

Every job takes a **Redis lock**; two instances with a naive cron means every
customer invoiced twice. `SCHEDULER_ENABLED` is off by default, and in
production the API **refuses to start the scheduler without `REDIS_URL`** — no
billing at all is better than double billing, because the second one is
discovered by the customer.

`force` is not exposed on the manual-trigger endpoint. Bypassing the lock is
exactly the failure the lock exists to prevent.

Order matters and is documented: overage runs _before_ recurring billing,
because recurring billing moves `currentPeriodStart` forward and the closed
period stops being addressable.

### Overage is a ceiling unless the plan says otherwise

A plan that leaves the overage price at zero simply has no overage. A customer
must not be able to run up a bill they never agreed to because a loop went
wrong. Blocks round up, and invoices are raised only after a period closes —
invoicing a moving number produces a bill that changes between the customer
reading it and paying it.

---

## Verified

```
backend   npx eslint .   → clean
backend   npx vitest run → 326 passed (13 files; 84 new)
                           5 consecutive clean runs
```

Live, against the real database:

```
1. Scheduler       12 jobs registered, cron expressions validated
2. Start           {"started":true,"jobs":12}, distributedLock: true
3. Dry runs        all 8 sweepable jobs ran clean against real data
4. Month-end       2026-01-31 +1mo → 2026-02-28   (not 03-03)
                   2026-03-31 +1mo → 2026-04-30
                   2028-01-31 +1mo → 2028-02-29   (leap year)
5. Proration       ₹3,000 → ₹9,000, 10 of 30 days used
                   credit ₹2,000 · charge ₹6,000 · net ₹4,000
6. Health          MRR ₹39,999.00 · ARR ₹4,79,988.00 · 1 live
```

---

## Bugs the tests found

Four, all real, all in code I had just written:

1. **`loadCurrentPlanVersion` checked `plan.status`** — a field `Plan` does not
   have. `undefined !== 'ACTIVE'` is always true, so _every_ plan change threw a 409. The model uses `isActive` and `deletedAt`.

2. **A cancelled subscription vanished from its owner's billing page.**
   `getLiveSubscription` looked only at `LIVE_STATUSES`, which excludes
   `CANCELLED` — so the moment a customer cancelled, their own subscription
   404'd, along with the button to undo it. Split into `SERVING_STATUSES`
   (what is still serving) and `LIVE_STATUSES` (what counts as revenue), which
   are genuinely different questions.

3. **The API reported `OPEN` for an invoice credit had already settled.**
   `createInvoice` returns the invoice as it was _before_ `applyCreditToInvoice`
   spent anything on it, and I was returning that stale object.

4. **`/jobs/list` was unreachable**, swallowed by `/:tenantId` declared above
   it. It failed the uuid check and returned a 422 that looks like a client bug
   rather than a routing mistake. Literal paths now come first.

The Phase 1 isolation guard also caught `TenantCredit` immediately — a new table
with a `tenant_id` and no isolation policy fails a test until it is registered.
That test has now paid for itself twice.

---

## The flaky suite: I broke it, then fixed it properly

Every fixture failed with **"table `public.tenants` does not exist"**. Two
compounding causes:

**`tests/setup.js` runs before `.env` is loaded**, so `TEST_DATABASE_URL` was
undefined and the suite silently fell back to `localhost:5432` — the native
Postgres, not the pgvector container on 5433 that everything is actually
configured for. It had been running against an unconfigured database all along;
a failed `prisma db push` against 5432 emptied it and made that visible.

The obvious fix — call `dotenv.config()` in the setup file — **worked and was
wrong**, and brought the Phase 7 flakiness straight back. Loading `.env` puts
every real credential into the test process, and the services check exactly
those to decide whether to make live calls. One run in three died with "Worker
exited unexpectedly".

So the file now **parses `.env` without applying it**, takes exactly one value
(`TEST_DATABASE_URL`), and blanks every third-party credential explicitly —
Cashfree, Brevo, Cloudinary, the model providers, Sentry, Redis. The test
environment is constructed, not inherited.

`||=` instead of `??=` for the test defaults, too: a placeholder line like
`CASHFREE_WEBHOOK_SECRET=` sets the empty string, which `??=` leaves alone and
`env.js` then discards — a default that looks applied and is not.

Five consecutive clean runs at 326 tests.

---

## Deliberate decisions

| Decision                                                      | Why                                                                       |
| ------------------------------------------------------------- | ------------------------------------------------------------------------- |
| Upgrades immediate, downgrades deferred                       | An immediate downgrade removes paid-for features _and_ owes money back    |
| `planVersionId` untouched by a pending change                 | Entitlement is read through it; a scheduled downgrade must not bite early |
| Credit is a ledger, not a balance column                      | A wrong balance has nothing to rebuild it from                            |
| Credit applied as a payment, not a discount                   | It is money already paid, so it settles after tax                         |
| `immediate` absent from the tenant cancel schema              | Not defaulted to false — absent, so no request can reach it               |
| Trial's first paid period starts when the trial ends          | Otherwise the customer is billed for the free days                        |
| Trial expiry runs hourly                                      | A daily job gives a 09:00 trial fifteen extra free hours                  |
| Redis lock on every job                                       | Two instances with a naive cron double-bills everyone                     |
| Scheduler off by default, refuses without Redis in production | No billing beats double billing                                           |
| `force` not exposed on manual triggers                        | It bypasses the only thing preventing double billing                      |
| Reminders guarded by a column, not a date window              | A window is not idempotent                                                |
| One win-back email, ever                                      | A fourth email is not winning anybody back                                |
| Overage priced at zero means no overage                       | A customer cannot run up a bill they never agreed to                      |
| Ending a subscription does not offboard the tenant            | Different events, different retention rules, admin decides                |
| Month arithmetic clamps to month end                          | `setMonth` turns Jan 31 into Mar 3 and the billing day never recovers     |

---

## Follow-ups

- **Auto-debit on renewal.** Today a renewal raises an invoice and a payment
  link; there is no stored mandate to charge against. Cashfree **Subscriptions**
  with a mandate is the next step and is a product decision as much as a
  technical one — it changes what the customer agrees to at checkout.
- **Overage reads zero until Phase 29** writes `UsageRollup`. The calculation,
  pricing, invoicing and tests are all in place behind it.
- **Invoice PDFs and the billing screens** — Phase 9 (modules 9.01–9.03). The
  API is complete; the pdfkit renderer from Phase 4 is reusable.
- **`CASHFREE_WEBHOOK_SECRET` is still blank in `.env`.** Live webhooks are
  rejected until it is set (deliberately). Cashfree dashboard → Developers →
  Webhooks, endpoint `https://<your-domain>/v1/billing/webhook/cashfree`.
- **Brevo IP allow-list** still blocks outbound mail (Phases 3, 4, 6, 8). Every
  lifecycle email is generated correctly and fails at the provider.
- **Set `SCHEDULER_ENABLED=true` on exactly one deployment** when going live,
  with `REDIS_URL` set. Nothing bills until that happens — which is the right
  default, but it is a step that has to be taken deliberately.
