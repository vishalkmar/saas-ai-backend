# Phase 7 — Billing Core: Cashfree Payment Gateway Integration

**Goal:** wire real money movement through Cashfree for one-time and recurring charges.
**Status:** complete. All 11 modules.
**Date:** 2026-08-02

---

## What was built

Full reference in `docs/billing.md`. The decisions worth repeating:

### No card data touches this platform (module 7.08)

There is no endpoint here that accepts a card number. We create a Cashfree order
using our invoice number as the order id, hand the customer a **hosted checkout**
link, and learn the outcome from a **signed webhook**. PCI scope is something you
avoid, not something you manage.

### The invariant everything is built around

**A payment event may arrive twice, out of order, or never.** So:

- `settleInvoice` is keyed on `gatewayPaymentId` — a redelivered webhook is
  detected and ignored.
- `amountPaidMinor` is **recomputed from the payment rows**, never incremented,
  so an out-of-order event converges on the right total rather than accumulating.
- A nightly reconciliation asks the gateway directly, because a dropped webhook
  otherwise means a customer who paid gets dunned and eventually suspended — a
  failure they experience and we never see.

### Arithmetic that cannot drift

Integer minor units throughout; tax in basis points, one rounding at the end.
`Math.round`, not truncation — truncating under-charges by up to a paise on every
invoice, which is small and still wrong. There is a test using 18% of ₹333.33
specifically because that is the shape of number that produces
`5999.940000000001` the moment it touches a float.

The minor→major conversion Cashfree needs lives in exactly one file, because
getting it backwards is a hundred-fold error.

### Dunning treats an expired card as an expired card

Four steps over ~24 days, and the tone hardens as the grace period runs out
rather than opening with a threat. **Suspension is not in the webhook path** —
cutting a customer off is a consequence of time passing, not of one failed
charge, so it happens in a scheduled sweep that reuses `suspendTenant`. One code
path, one audit shape. A successful payment clears the counter immediately.

### Refund guards the UI cannot enforce

Only a captured payment; never more than was captured including earlier partial
refunds; and a **manually recorded payment cannot be refunded through the
gateway** — that money never went through Cashfree, so Cashfree cannot send it
back. The refund row is created _before_ the gateway call so its id is the
idempotency key.

### Jobs default to a dry run

All four (`recurring-billing`, `dunning-sweep`, `reconciliation`, `mark-overdue`)
are idempotent and report what they _would_ do unless `?dryRun=false`. The
money-moving version should be something an operator opts into.

---

## Verified

```
backend   npx eslint .   → clean
backend   npx vitest run → 242 passed (11 files; 29 new)
```

Against the **real Cashfree sandbox**:

```
1. Invoice raised     INV-2026-0002 · ₹99,999.00 + ₹17,999.82 GST = ₹1,17,998.82
2. Checkout link      order ACTIVE, payment_session_id issued
3. Gateway confirms   ₹117998.82 · 11799882 paise → ₹117998.82 (MATCH)
4. Idempotency        second request → 200, same order id
5. Reconciliation     1 invoice checked, 0 discrepancies
6. Jobs               all default to dryRun: true
```

---

## A real bug the sandbox found

**Step 4 originally returned 502.** Cashfree rejects a duplicate order id with
`409 "order with same id is already present"` — and my code treated any non-2xx
as a gateway failure.

That defeated the whole point of passing our invoice number as the order id.
A customer clicking "Pay" twice, or any network retry, would have got an error
instead of a checkout page. Now a 409 fetches the existing order and returns its
session, which is what idempotent was supposed to mean. A second fix went with
it: the payment-intent row is only created once per order, so two clicks do not
look like two separate attempts to pay.

Found by the live verification, not by a test — the stubbed suite could not have
told me what Cashfree returns. There is a test for it now.

---

## Another thing worth writing down

`src/config/env.js` **parses and freezes the environment on first import**, so a
variable set inside a `beforeAll` is already too late — the frozen copy has the
old value. Two webhook tests failed on _valid_ signatures because
`CASHFREE_WEBHOOK_SECRET` was set in `beforeAll`. Anything a test needs now goes
in `tests/setup.js`, which runs before any module under test is loaded.

---

## The flaky suite, finally root-caused

Phases 5 and 6 each fixed a real contributor (argon2 memory cost; worker threads
and manual `$disconnect`). At 242 tests it came back, so the earlier fixes had
been treating symptoms. Two actual causes, both found by measuring rather than
guessing:

**1. The test suite was calling a live payment gateway.** `plan.service.js`
mirrors every plan into Cashfree, and `plans.test.js` creates around fifteen —
roughly **thirty live HTTPS requests per run**, some still in flight when Vitest
tore the worker down. Fixed by blanking the Cashfree credentials in
`tests/setup.js`, which makes `isCashfreeConfigured()` false and short-circuits
every gateway call. Tests that need gateway behaviour stub the specific function.

That is the right thing to do regardless of the crash. A suite that calls a third
party fails whenever that third party has a bad day, for reasons that are not
ours — and `npm test` should not be creating records in a real payment account.

**2. Vitest's 10-second teardown budget** was not always enough for a fork
shutting down a Prisma query engine, and a fork killed mid-teardown is reported
as "Worker exited unexpectedly" — indistinguishable from a real crash. Raised to
30s.

Also measured and rejected along the way: `singleFork` (shares module state
across files, breaks 19 tests consistently) and connection exhaustion (peak
observed: 1 connection against a limit of 100).

Six consecutive full runs are now clean.

---

## Deliberate decisions

| Decision                                           | Why                                                                                                                                       |
| -------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| Hosted checkout only, no card fields anywhere      | PCI scope is avoided, not managed                                                                                                         |
| Invoice number **is** the gateway order id         | Makes order creation idempotent for free                                                                                                  |
| `amountPaidMinor` recomputed, not incremented      | Out-of-order and replayed events must converge                                                                                            |
| Webhooks always answer 200 after a valid signature | A non-2xx makes the gateway retry a permanent failure forever                                                                             |
| Suspension lives in the sweep, not the webhook     | Cutting off a customer is about elapsed time, not one decline                                                                             |
| Refunds create the row before calling the gateway  | The row id becomes the idempotency key                                                                                                    |
| Manual payments use `gateway: 'manual'`            | Reconciliation must not go looking for them at Cashfree                                                                                   |
| Jobs default to dry run                            | The destructive version should be opt-in                                                                                                  |
| Cashfree **Subscriptions** API not used yet        | Each period is invoiced and charged as its own order — one settlement path, one code path. Mandate-based auto-debit is a Phase 8 decision |

---

## Follow-ups

- **Proration, trials, cancellation** — Phase 8's subscription lifecycle. The
  audit entries already record the old and new terms it needs.
- **Schedule the four jobs.** Written, idempotent, dry-run-by-default. Phase 8
  owns the scheduler.
- **Invoice PDFs and the billing screens** — Phase 9 (modules 9.01–9.03). The
  pdfkit renderer from Phase 4 is reusable for it.
- **`CASHFREE_WEBHOOK_SECRET` is still blank in `.env`.** Everything is built and
  tested, but **live webhooks will be rejected until it is set** — deliberately,
  since accepting unverified payment events is worse than accepting none. Set it
  from the Cashfree dashboard (Developers → Webhooks) alongside the endpoint URL
  `https://<your-domain>/v1/billing/webhook/cashfree`.
- **Brevo IP allow-list** still blocks outbound mail (Phases 3, 4, 6) — receipts
  and dunning emails are generated correctly and fail at the provider.
