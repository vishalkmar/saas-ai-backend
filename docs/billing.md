# Billing

> Phase 7 reference. Implementation: `src/services/{invoice,billing,cashfree}.service.js`.
> The subscription-lifecycle half (proration, trials, cancellation) lands in Phase 8.

---

## 1. The model

Three money objects, each immutable in a different way:

| Object      | Is                            | Changed by                    |
| ----------- | ----------------------------- | ----------------------------- |
| **Invoice** | a claim: what is owed and why | adding payments; never edited |
| **Payment** | an attempt to settle a claim  | the gateway, via webhook      |
| **Refund**  | a reversal of a payment       | Finance, deliberately         |

An invoice is never corrected in place. Once `PAID` it is closed, and a mistake
becomes a **credit note plus a new invoice**. That is what lets reconciliation
compare two immutable records instead of chasing a moving one.

```
DRAFT ─▶ OPEN ─┬─▶ PAID ─▶ REFUNDED
               ├─▶ PARTIALLY_PAID ─▶ PAID
               ├─▶ OVERDUE ─▶ PAID
               └─▶ VOID
```

---

## 2. Arithmetic

Everything is an **integer in minor units**. Tax is **basis points** — `1800` is
18% GST — so the calculation is integer multiplication and a single rounding at
the end, never a float:

```js
taxableMinor = subtotalMinor - discountMinor;
taxMinor = Math.round((taxableMinor * taxRateBps) / 10_000);
totalMinor = taxableMinor + taxMinor;
```

`Math.round`, not truncation: truncating systematically under-charges by up to a
paise on every invoice, which is small, deliberate, and wrong.

Cashfree speaks major units. That conversion lives in **exactly one file**
(`cashfree.service.js`), because getting it backwards is a hundred-fold billing
error.

---

## 3. No card data, ever (module 7.08)

There is no endpoint in this platform that accepts a card number, and there
should never be one. The flow is:

1. We create a Cashfree **order** using our invoice number as the order id.
2. The customer is sent to a **Cashfree-hosted checkout**.
3. We learn the outcome from a **signed webhook**.

PCI scope is something you avoid, not something you manage.

---

## 4. Webhooks (modules 7.03, 7.04)

`POST /v1/billing/webhook/cashfree` — unauthenticated in the usual sense, since
Cashfree carries no bearer token, but not unauthorised:

- **HMAC-SHA256 over `timestamp + rawBody`**, base64, compared in constant time.
  The **raw bytes** are signed, so `express.json`'s `verify` hook keeps them on
  `req.rawBody` — re-serialising the parsed object would change whitespace and
  break verification.
- **Replay window** of 300 seconds. A signature captured off the wire cannot be
  replayed a day later.
- A missing secret is a **hard failure**, not a skipped check. An unsigned
  endpoint here would let anyone with the URL mark any invoice paid.

Three behaviours the handler must have, because gateways behave like gateways:

| Behaviour                    | Why                                                                                                                               |
| ---------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| Verify **before** parsing    | Acting on unauthenticated data is the bug the signature exists to prevent                                                         |
| Acknowledge **always** (200) | A non-2xx makes Cashfree retry; retrying a permanent failure forever helps nobody. The log and reconciliation are what recover it |
| Be **idempotent**            | Retries are normal. `settleInvoice` is keyed on `gatewayPaymentId`                                                                |

Settlement **recomputes** `amountPaidMinor` from the payment rows rather than
incrementing it, so an out-of-order or replayed webhook converges on the right
total instead of accumulating.

| Event                                                     | Effect                                 |
| --------------------------------------------------------- | -------------------------------------- |
| `PAYMENT_SUCCESS_WEBHOOK`                                 | Settle, email a receipt, clear dunning |
| `PAYMENT_FAILED_WEBHOOK` / `PAYMENT_USER_DROPPED_WEBHOOK` | Record the failure, escalate dunning   |
| `REFUND_STATUS_WEBHOOK`                                   | Update the refund                      |
| anything else                                             | Logged and acknowledged                |

---

## 5. Dunning (module 7.05)

A failed payment is usually an expired card, not a refusal to pay. The sequence
is built around that:

| Attempt | Subscription | Grace   | Message                                    |
| ------- | ------------ | ------- | ------------------------------------------ |
| 1       | `PAST_DUE`   | 3 days  | "We could not take your payment" — helpful |
| 2       | `PAST_DUE`   | 7 days  | same, repeated                             |
| 3       | `GRACE`      | 14 days | "Still outstanding" — firmer               |
| 4       | `GRACE`      | 0       | "Your workspace will be suspended" — final |

**Suspension is not part of the webhook path.** Cutting a customer off is a
consequence of time passing, not of one failed charge, so it happens in
`runDunningSweep` — a scheduled job somebody can see and pause. It reuses
`suspendTenant`, so sessions are revoked and the audit entry looks exactly like
a manual suspension. One code path, one shape.

A successful payment clears the counter and restores `ACTIVE` immediately.

---

## 6. Refunds (module 7.06)

Finance only. Three guards the UI cannot enforce:

- Only a **captured** payment can be refunded.
- A refund can never exceed what was captured, **including earlier partial
  refunds**.
- A **manually recorded** payment cannot be refunded through the gateway — that
  money never went through Cashfree, so Cashfree cannot send it back.

The refund row is created **before** the gateway call so its id can be the
idempotency key: a retry after a timeout reuses it instead of refunding twice.

---

## 7. Reconciliation (module 7.09)

Webhooks are not a guarantee. One dropped delivery means a customer who paid
still shows as owing, gets a dunning email, and is eventually suspended — a
failure the customer experiences and we never see.

So `runReconciliation` walks recent unpaid invoices and asks Cashfree directly.
It **repairs** missed payments (the gateway is authoritative about what it
collected) and **reports** anything else rather than guessing. Repairs are
audited as `billing.reconciliation_repaired` with the reason "webhook presumed
lost", so a spike is visible rather than silently absorbed.

---

## 8. The subscription state machine (Phase 8, module 8.10)

```
                        ┌──────────────┐
       activate ───────►│   TRIALING   │
     (plan grants       └──────┬───────┘
      a trial)                 │
                     ┌─────────┴──────────┐
        trial ends,  │                    │  trial ends,
        not cancelled│                    │  cancelled
                     ▼                    ▼
   activate ──►┌──────────┐          ┌──────────┐
  (no trial)   │  ACTIVE  │          │ EXPIRED  │◄──────┐
               └────┬─────┘          └──────────┘       │
                    │                       ▲           │
     charge fails   │   payment succeeds    │           │
          ┌─────────┴─────────┐             │           │
          ▼                   │             │           │
    ┌───────────┐             │             │           │
    │ PAST_DUE  │─────────────┘             │           │
    └─────┬─────┘                           │           │
          │ dunning attempt 3                │           │
          ▼                                  │           │
    ┌───────────┐   grace expires   ┌────────┴────────┐ │
    │   GRACE   │──────────────────►│ tenant SUSPENDED│ │
    └───────────┘                   │ (sub → PAST_DUE)│ │
                                    └─────────────────┘ │
                                                        │
   any live state ──► cancel ──►┌───────────┐           │
                                │ CANCELLED │───────────┘
                                └─────┬─────┘  period ends
                                      │  (cancellation sweep)
                                      └──► resume ──► ACTIVE / TRIALING
```

### Where each transition happens

| From → To                         | Trigger                         | Code                                                      |
| --------------------------------- | ------------------------------- | --------------------------------------------------------- |
| — → `TRIALING` / `ACTIVE`         | Admin activates the tenant      | `openingTerms`                                            |
| `TRIALING` → `ACTIVE`             | Trial ends, invoice raised      | `convertTrial` (job `subscriptions:trial-expiry`, hourly) |
| `TRIALING` → `EXPIRED`            | Trial ends after cancellation   | `convertTrial` → `endSubscription`                        |
| `ACTIVE` → `PAST_DUE` → `GRACE`   | Charge fails, dunning escalates | `escalateDunning` (Phase 7)                               |
| `GRACE` → tenant `SUSPENDED`      | Grace period runs out           | `runDunningSweep`, job `billing:dunning`                  |
| any → `ACTIVE`                    | Payment succeeds                | `clearDunning` (Phase 7)                                  |
| any live → `CANCELLED`            | Customer or admin cancels       | `cancelSubscription`                                      |
| `CANCELLED` → `ACTIVE`/`TRIALING` | Customer changes their mind     | `resumeSubscription`                                      |
| `CANCELLED` → `EXPIRED`           | Paid period runs out            | `runCancellationSweep`, job `subscriptions:cancellations` |

`STATUS_TRANSITIONS` in `subscription.service.js` is the authority; anything not
listed there is refused rather than silently applied.

### Two distinctions the whole phase rests on

**Cancelled is not ended.** `cancelledAt` records when they _asked_; `endedAt`
records the last day of service. They differ by the whole remaining period.
Conflating them takes away access somebody has already paid for.

**Serving is not paying.** `LIVE_STATUSES` is what counts toward MRR;
`SERVING_STATUSES` adds `CANCELLED` and is what `getLiveSubscription` reads. A
customer who cancelled last week is not future revenue but is still a customer —
and if the second list is wrong, their subscription disappears from their own
billing page along with the button to undo it.

---

## 9. Proration (module 8.02)

`src/lib/billing-period.js` — pure functions, no database, exhaustively tested
in `tests/unit/billing-period.test.js`.

### The arithmetic

```
unused(amount) = round(amount × daysRemaining / daysTotal)

credit = unused(current plan price)
charge = unused(new plan price)
net    = charge − credit
```

Both sides use the **same day count**, so neither direction can favour us.
Time is measured in **whole days**: a customer can check "18 of 30 days used"
and cannot check a figure derived from milliseconds.

### The policy — deliberately not symmetric

| Direction                                    | When it applies       | Money                                                                 |
| -------------------------------------------- | --------------------- | --------------------------------------------------------------------- |
| **Upgrade**                                  | Immediately           | One invoice for the difference, showing both halves as separate lines |
| **Downgrade**                                | **End of the period** | Nothing moves. New terms start with the next invoice                  |
| Downgrade, forced (`effective: 'immediate'`) | Immediately           | Credit note for the unused part, added to the credit ledger           |

An immediate downgrade takes away features already paid for _and_ leaves us
owing money. Deferring is fairer and simpler, and is what every large SaaS does.

A scheduled change is parked in `pendingPlanId` / `pendingAmountMinor` /
`pendingChangeAt`. **`planVersionId` is deliberately untouched** — entitlement is
read through it (Phase 5), so a pending downgrade cannot take a feature away
early. `runRecurringBilling` calls `applyPendingChange` at the period boundary,
_before_ pricing the next invoice.

### Month-end arithmetic

`addMonths` clamps rather than rolling over. `setMonth` alone turns 31 January
into **3 March**, and a customer billed on the 31st would drift to the 3rd and
stay there. Clamping gives Jan 31 → Feb 28 → Mar 31: the anchor is the original
date, so the billing day never drifts permanently.

---

## 10. Trials (module 8.03)

A trial starts when the plan grants one **and** the contract does not already
charge for the first period — a customer who signed and agreed a recurring
amount is not on trial, whatever the plan's list terms say.

The first paid period starts when the **trial ends**, not at activation.
Otherwise the customer is billed for days they were given free.

`subscriptions:trial-expiry` runs **hourly**, not daily: a trial ending at 09:00
should not get fifteen more free hours because the daily job runs at midnight.

---

## 11. The credit ledger

`TenantCredit` is **append-only**. Positive entries grant, negative entries
consume, and the balance is the sum. A stored balance column is one missed
decrement away from being wrong with nothing to rebuild it from; a ledger can
always answer _why_ the number is what it is.

Credit is applied to an invoice as a **Payment** with `gateway: 'credit'`, not
as a discount. It is money already paid, so it settles the invoice **after tax**.
As a discount it would reduce the taxable amount — under-reporting the sale and
handing back more than the credit is worth.

Reconciliation ignores `gateway: 'credit'` rows for the same reason it ignores
`gateway: 'manual'`: no money moved through Cashfree, so Cashfree has no record
of it.

---

## 12. Overage (module 8.06)

Only **messages** and **voice minutes** are metered, priced on the plan version.
A plan that leaves the overage price at zero has a quota that is a **ceiling,
not a meter** — the safe default, because a customer must not be able to run up
a bill they never agreed to because a loop went wrong.

Blocks round **up**: 1,001 messages over a 1,000 quota bills one full block.
Billing 0.001 of a block is more precise and produces a line nobody can check.

Storage and documents are enforced, not billed. Charging for data sitting still
grows a bill for doing nothing.

Numbers come from `UsageRollup`, the daily aggregate — not from raw
`UsageRecord` rows. **Phase 29 writes the rollups**; until then this returns zero
for everybody, which is correct rather than merely convenient: no usage recorded
means no overage owed.

Invoices are raised **after** the period closes, never during it. Invoicing a
moving number produces a bill that changes between the customer reading it and
paying it.

---

## 13. The scheduler (module 8.01)

`src/lib/scheduler.js`, registered in `src/jobs/index.js` — one file that says
what runs and when, because grepping for that in the middle of an incident is a
bad time to find out.

### The nightly chain, and why the order matters

| Time (IST)   | Job                               | Does                                                               |
| ------------ | --------------------------------- | ------------------------------------------------------------------ |
| `01:00`      | `billing:overage`                 | Invoices the period that just closed                               |
| `02:00`      | `billing:recurring`               | Applies pending changes, raises the next invoice, rolls the period |
| `03:30`      | `subscriptions:cancellations`     | Ends cancellations that have come due                              |
| `04:00`      | `billing:dunning`                 | Suspends after the grace period                                    |
| `05:00`      | `billing:reconciliation`          | Asks the gateway what it actually took                             |
| `06:00`      | `contracts:expiry`                | Expires unsigned contracts                                         |
| `07:00`      | `tenants:retention-sweep`         | Deletes churned data past its window                               |
| `09:00`      | `contracts:renewal-reminders`     | Contracts approaching renewal                                      |
| `10:00`      | `subscriptions:renewal-reminders` | Renewals and trials about to end                                   |
| `11:00 Tue`  | `subscriptions:win-back`          | One email to customers who left                                    |
| hourly `:05` | `subscriptions:trial-expiry`      | Converts trials that have ended                                    |
| hourly `:15` | `billing:mark-overdue`            | Flags invoices past their due date                                 |

**Overage must run before recurring billing**, because recurring billing moves
`currentPeriodStart` forward and the closed period stops being addressable.
Reconciliation runs last so it sees the night's work.

### Why every run takes a lock

These jobs move money. Two API instances with a naive cron means every customer
invoiced twice. Each run takes a **Redis lock** (`SET key token NX PX ttl`) and
proceeds only if it wins; release is a compare-and-delete so a run that overran
its TTL cannot delete a lock somebody else now holds.

`SCHEDULER_ENABLED` is **off by default** and must be set on exactly one
deployment. In production the API **refuses to start the scheduler without
`REDIS_URL`** — no billing at all is better than double billing, because the
second one is discovered by the customer.

`POST /v1/admin/subscriptions/jobs/:name/run` triggers a job by hand, Super
Admin only. `force` is deliberately **not** exposed: bypassing the lock is how
the same customer gets invoiced twice, and no admin screen needs that. A run
reporting `skipped: lock_held_elsewhere` means another instance is already doing
the work — the correct outcome, not an error.

Phase 7's manual `POST /v1/admin/billing/jobs/*` endpoints still exist and still
default to a dry run.

---

## 14. Who can do what

|                           | Read invoices | Raise / refund / void | Cancel a subscription | Trigger a job |
| ------------------------- | :-----------: | :-------------------: | :-------------------: | :-----------: |
| Super Admin               |      ✅       |          ✅           |          ✅           |      ✅       |
| Finance Admin             |      ✅       |          ✅           |          ✅           |      ❌       |
| Sales                     |      ✅       |          ❌           |          ❌           |      ❌       |
| Support Agent             |      ✅       |          ❌           |          ❌           |      ❌       |
| Tenant Owner              |   own only    |       pay only        | own, period-end only  |      ❌       |
| Tenant Editor / Developer |      ❌       |          ❌           |          ❌           |      ❌       |

Sales and Support read because "did my payment go through?" is a support call.
Only Finance moves money.

**A customer cancelling their own subscription can never end it today.**
`immediate` is not accepted on the tenant route at all — not defaulted to false,
absent from the schema — so no client bug and no crafted request can make
somebody lose access they have already paid for. Ending service now is an admin
action with a credit note attached.

---

## 15. Environment

| Variable                                  | Notes                                                                                                                                  |
| ----------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| `CASHFREE_ENV`                            | `sandbox` or `production`. The checkout host is **derived** from this, so test keys can never point at the live checkout (module 7.07) |
| `CASHFREE_APP_ID` / `CASHFREE_SECRET_KEY` | Per environment                                                                                                                        |
| `CASHFREE_API_URL`                        | Gateway base                                                                                                                           |
| `CASHFREE_WEBHOOK_SECRET`                 | **Required** before webhooks work at all                                                                                               |
| `SCHEDULER_ENABLED`                       | Off by default. Exactly **one** deployment                                                                                             |
| `SCHEDULER_TIMEZONE`                      | `Asia/Kolkata`. Billing dates are business dates                                                                                       |
| `REDIS_URL`                               | Required in production when the scheduler is on                                                                                        |
| `TRIAL_GRACE_DAYS`                        | Days after a trial before the first charge                                                                                             |
| `RENEWAL_REMINDER_DAYS`                   | Default 7                                                                                                                              |
| `TRIAL_REMINDER_DAYS`                     | Default 3                                                                                                                              |

---

## 16. Things the sandbox taught us

Neither is in the documentation:

1. **A duplicate order id returns `409 "order with same id is already present"`,
   not a success.** Passing our invoice number as the order id is what makes the
   call idempotent — so a 409 has to be handled by _fetching the existing order_
   and returning its session. Without that, a customer clicking "Pay" twice gets
   a 502 instead of a checkout page. Found by the live verification, not by a
   test; there is now a test for it.
2. `plan_interval_type` must be uppercase and `plan_name` rejects parentheses
   (carried over from Phase 5).

---

## 17. Known gaps

| Gap                                            | Plan                                                                                                                                                                                                       |
| ---------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Overage always reads zero                      | `UsageRollup` has no writer until Phase 29. The calculation, pricing and invoicing are built and tested                                                                                                    |
| No invoice PDF                                 | Phase 9                                                                                                                                                                                                    |
| No admin billing or subscription screens       | Phase 9 (modules 9.02, 9.03) — the API is complete                                                                                                                                                         |
| Auto-charge on renewal is invoice-then-collect | The renewal raises an invoice and a payment link; there is no stored mandate to debit. Cashfree **Subscriptions** with a mandate is the next step, and it is a product decision as much as a technical one |
| No dunning on overage invoices specifically    | They join the same dunning sequence as any unpaid invoice, which is probably right but has not been exercised                                                                                              |
