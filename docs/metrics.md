# Metrics

> Phase 9 deliverable (module 9.10). Implementation: `src/services/revenue.service.js`.
> Every number on the Revenue Dashboard is defined here.

A metric whose definition lives only in code gets quoted in a board deck, then
recomputed slightly differently in a spreadsheet, and by the time the two
disagree nobody can say which was right. **This document is the definition; the
service implements it.** If they ever disagree, this document is wrong or the
code is — but one of them is, and that is a bug either way.

---

## 1. The three rules everything follows

**Recurring revenue is not cash.** MRR is what customers are _contracted_ to pay
per month right now. Cash collected is a different number, reported separately,
and they are supposed to differ — an unpaid invoice is revenue that exists and
money that has not arrived.

**Trials are worth nothing.** A trialing subscription has paid nothing and may
never pay. Counting it in MRR describes a month that has not happened. Trial
value is reported separately as `trials.pipelineMrrMinor`.

**Normalise to a month, once.** A yearly deal is `amount ÷ 12`, and
`monthlyValueOf()` is the only place in the codebase allowed to do that
division. Otherwise one screen shows ARR where another shows MRR and both are
labelled "revenue".

---

## 2. Recurring revenue

### MRR — monthly recurring revenue

Sum of `monthlyValueOf(subscription)` over every subscription whose status is
**ACTIVE, PAST_DUE or GRACE**.

```
monthlyValueOf(s) = s.billingCycle === 'YEARLY'
  ? round(s.amountMinor / 12)
  : s.amountMinor
```

| Status      | In MRR? | Why                                                                              |
| ----------- | :-----: | -------------------------------------------------------------------------------- |
| `ACTIVE`    |   ✅    | Paying                                                                           |
| `PAST_DUE`  |   ✅    | They still owe us the money — dunning is a collection problem, not a revenue one |
| `GRACE`     |   ✅    | Same                                                                             |
| `TRIALING`  |   ❌    | Has paid nothing                                                                 |
| `CANCELLED` |   ❌    | Leaving; not future revenue                                                      |
| `PAUSED`    |   ❌    | Not billing                                                                      |
| `EXPIRED`   |   ❌    | Gone                                                                             |

Counting `PAST_DUE` is a deliberate choice and the conventional one: excluding
it would make MRR drop and recover every time a card expires, which describes
the payment processor rather than the business.

### ARR — annual recurring revenue

`MRR × 12`. Exactly, always. It is not "revenue over the last twelve months" —
that is a different number and this codebase does not report it.

### ARPA — average revenue per account

`MRR ÷ paying customers`, rounded. Zero customers gives zero, not `NaN`.

`paying customers` counts **distinct tenants**, not subscriptions, so a customer
with two subscriptions is one customer.

### Trial pipeline

`trials.pipelineMrrMinor` — what trials would add to MRR if every one converted.
Reported beside MRR and never inside it, so the question "what if they all
convert" can be answered without that number leaking into the one people quote.

---

## 3. The revenue trend

### What it is

Recurring revenue month by month, **reconstructed from the subscription
invoices issued in each month**, normalised to a monthly figure.

### Why not a snapshot table

There is no table recording what MRR was last March. Building one means a job
that must never miss a day, and a gap in it is unrecoverable. Deriving it from
invoices means it is reconstructible at any time, from data that already has to
be right because customers were billed from it.

### The honest limitation

This is **invoiced** recurring revenue. A month where an invoice was raised late
lands in the wrong bucket. It converges with true MRR over any window longer
than a billing cycle, and it cannot silently lose history — which is the trade
being made.

### The buckets

| Field            | Contents                                                                      |
| ---------------- | ----------------------------------------------------------------------------- |
| `recurringMinor` | `SUBSCRIPTION` invoices, annual ones divided by 12                            |
| `overageMinor`   | `OVERAGE` invoices                                                            |
| `oneOffMinor`    | `ONE_OFF` and `SETUP_FEE`                                                     |
| `invoicedMinor`  | Everything billed, including tax                                              |
| `collectedMinor` | What was actually paid against those invoices                                 |
| `growthPct`      | Month over month on `recurringMinor`; **null** for the first month, never `0` |

`CREDIT_NOTE` is excluded from the revenue lines — it is a reduction, not a
sale. It still appears in `invoicedMinor` because it is a document that was
issued.

---

## 4. Churn

### Two numbers, because they answer different questions

**Customer churn** — how many accounts left, as a share of how many we started
with. Tells you whether the product is working.

**Revenue churn** — how much recurring revenue left, as a share of what we
started with. Tells you whether the _business_ is working.

They can be wildly different, and that difference is the point: losing ten of
your smallest customers and losing one of your largest are the same customer
churn and nothing like the same revenue churn.

### The denominator

Both use **subscriptions that ended inside the window** over the base **as it
stood at the start of the window**:

```
base = subscriptions where
         createdAt < windowStart
         AND (endedAt is null OR endedAt >= windowStart)
         AND status != TRIALING
```

Never over the base at the _end_, and never over an average. A denominator that
includes customers who joined during the window flatters the number quietly — a
fast-growing month starts to look like a retention improvement.

### Reasons

Grouped from `cancelReason`, which is stored as `enum — free text`. Only the
enum before the separator is grouped; the free text is kept for reading, not
counting.

### Median lifetime

Median, not mean, of `endedAt − createdAt` for subscriptions that ended in the
window. One four-year customer drags a mean upward and describes nobody.

---

## 5. Plan mix

Per plan, over ACTIVE / PAST_DUE / GRACE subscriptions:

| Field              | Meaning                      |
| ------------------ | ---------------------------- |
| `customers`        | Subscriptions on that plan   |
| `mrrMinor`         | Their combined monthly value |
| `mrrSharePct`      | Share of total MRR           |
| `customerSharePct` | Share of total customers     |
| `arpaMinor`        | `mrrMinor ÷ customers`       |

**Both shares are reported** because they rarely rank the same way: the cheapest
plan usually has the most customers and the least revenue, and a chart showing
only one of them tells half a story.

---

## 6. Cohorts

Customers grouped by the month their subscription was created.

| Field                    | Meaning                                   |
| ------------------------ | ----------------------------------------- |
| `joined`                 | Subscriptions created that month          |
| `retained`               | Still paying now                          |
| `churned`                | `endedAt` is set                          |
| `startingMrrMinor`       | Combined monthly value at signup          |
| `currentMrrMinor`        | Combined monthly value now, retained only |
| `retentionPct`           | `retained ÷ joined`                       |
| `netRevenueRetentionPct` | `currentMrrMinor ÷ startingMrrMinor`      |

**NRR above 100% means expansion** — the cohort is worth more now than at
signup, because upgrades outpaced churn. It is the only view that separates "we
are growing" from "we are replacing churn with new sales", which look identical
on a total-MRR line.

---

## 7. Collections

Outstanding balance (`totalMinor − amountPaidMinor`) on invoices that are OPEN,
PARTIALLY_PAID or OVERDUE, bucketed by days past `dueAt`:

| Bucket    | Days late   |
| --------- | ----------- |
| `current` | Not yet due |
| `d1_30`   | 1–30        |
| `d31_60`  | 31–60       |
| `d61_90`  | 61–90       |
| `d90plus` | Over 90     |

Bucketed because "₹4 lakh outstanding" is not actionable and "₹3 lakh of it is
over 90 days" is.

---

## 8. Margin

`revenueMinor − costMinor` per month, where cost is `UsageRecord.costMinor`.

> ⚠ **`costDataAvailable` is currently `false`.** Nothing writes
> `UsageRecord.costMinor` until **Phase 29**. Until then the endpoint reports a
> zero cost and says so, rather than reporting a 100% margin.

That distinction is the whole reason the field exists: a margin of 100% and "we
are not measuring cost yet" look identical in a number and are completely
different facts. The dashboard renders the note instead of a chart.

---

## 9. Time

Every month boundary is **UTC**. `monthKey` is `YYYY-MM`, a string, so it sorts
lexicographically and cannot be accidentally compared as a date in a local
timezone.

Note this differs from `SCHEDULER_TIMEZONE`, which is IST: _billing dates_ are
business dates, but _metric buckets_ are UTC so the same query gives the same
answer wherever it runs.

---

## 10. What is deliberately not measured

| Not reported                      | Why                                                                                                                                         |
| --------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| LTV                               | Requires a churn rate stable enough to invert. With this few customers it would be a number with two significant figures of noise.          |
| CAC / payback                     | No marketing spend is recorded anywhere in this system.                                                                                     |
| Expansion / contraction MRR split | Needs a per-subscription amount history. The audit log has the events; assembling them is worth doing when there is enough movement to see. |
| "Revenue over the last 12 months" | Easily confused with ARR. If it is ever needed it gets its own name.                                                                        |
