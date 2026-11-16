# Cost model

What it costs the platform to serve a tenant, how that is measured, and the assumptions behind every
number. Phase 29. The rates live in `src/config/cost-model.js`; this document explains them.

> **Every rate here is an estimate.** It is written down so it can be argued with, not because it is
> known to be right. Correct it in `COST_RATES` (no deploy) and the hourly rollup re-prices today and
> yesterday within the hour.

---

## 1. What is metered

| Metric                     | Written by                                           | Unit      | Priced       |
| -------------------------- | ---------------------------------------------------- | --------- | ------------ |
| `TOKENS_IN` / `TOKENS_OUT` | `lib/llm.js` — **every** model call, streamed or not | tokens    | ✅ per model |
| `EMBEDDINGS`               | `lib/embeddings.js` — every batch                    | tokens    | ✅           |
| `CALL_MINUTES`             | `voice.service.js` at call end (Phase 21)            | minutes   | ✅           |
| `STORAGE_MB`               | the rollup, as a daily snapshot of `data_sources`    | MB        | ✅           |
| `MESSAGES`                 | each channel: widget, WhatsApp, email, public API    | messages  | —            |
| `DOCUMENTS_INGESTED`       | `ingestion.service.js` when a source reaches INDEXED | documents | —            |
| `REPORTS_GENERATED`        | `report.service.js` (Phase 28)                       | reports   | —            |

Messages, documents and reports are counted, not priced: what they cost is the model calls and
embeddings they made, which are already metered. Pricing them as well would count the same cost twice.

**Tokens are metered once, centrally.** A dozen services call a model; none of them meters. `llm.js`
and `embeddings.js` call `meter()` (`lib/metering.js`), and `usage.service.js` registers what that
writes. A new feature that calls a model is metered without anyone remembering to.

**Whose cost is it.** The tenant comes from the request context, which every customer-facing path
sets. Ingestion runs outside a request and names its tenant with `withMeteringTenant`. A call with no
tenant (an admin previewing a template) is not a customer's cost and is not recorded.

**Not yet metered:** vision captions and speech-to-text on uploaded media (Phase 15) call their
providers directly, not through `llm.js`. They are rare next to chat, but they are real cost.

---

## 2. The rates

All money is paise. Token and embedding rates are **paise per million tokens**.

| Rate                             | Default          | Basis                                                                                                                                                  |
| -------------------------------- | ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Unknown model, in / out          | 1,700 / 6,800    | ~US$0.20 / $0.80 per 1M tokens at ₹85 — a mid-sized hosted open model, deliberately high                                                               |
| `nemotron-3.5-lightning-30b-a3b` | 850 / 3,400      | smaller model                                                                                                                                          |
| `nemotron-3-super-120b-a12b`     | 1,700 / 6,800    |                                                                                                                                                        |
| `mistral-large-4-1t-a52b`        | 4,250 / 12,750   | large model                                                                                                                                            |
| `kimi-k2.6`                      | 5,100 / 21,250   | large model                                                                                                                                            |
| Embeddings                       | 170              | ~US$0.02 per 1M tokens                                                                                                                                 |
| Call minute                      | 100              | speech-to-text ~US$0.006/min plus text-to-speech for replies; telephony carrier charges are **not** included (no provider chosen yet — `memory.md` §6) |
| Storage                          | 0.2 per MB-month | object storage ~US$0.023/GB-month; charged per day as 1/30                                                                                             |

**Why high rather than low.** An overstated cost raises a margin alert that turns out to be fine. An
understated one hides a customer who is losing money. The asymmetry decides which way to err.

**Free tiers are ignored.** The NVIDIA endpoint used in development is free at low volume. Costing it
at zero would make every tenant look free to serve and the monitor useless the day the bill arrives.

### Overriding

```bash
COST_RATES='{"models":{"nvidia/new-model":{"in":900,"out":3600}},"CALL_MINUTES":150}'
```

Keys merge over the defaults; a model added does not remove the others. Invalid JSON is logged and
ignored — a typo must not stop metering.

---

## 3. From raw records to daily cost

```
usage_records ──(hourly, :05)──▶ usage_rollups (tenant, day, metric) ──▶ overage invoices, revenue margin,
     tokens + model                 quantity + cost in paise                Admin monitor, tenant screen
```

- **Recomputed, not incremented.** Each run rebuilds today and yesterday from raw records and
  replaces those rows in one transaction. Re-running is harmless; a corrected rate takes effect on
  the next run. Older days keep the rates they were costed at — recompute further back only on
  purpose (`runUsageRollup({ days })`).
- **Priced per model, rounded once.** A day's cost is Σ tokens × that model's rate per tenant and
  metric, rounded to whole paise at the end. One call costs a fraction of a paisa; rounding per call
  would round everything to zero. Raw records therefore carry `cost_minor = 0` for tokens.
- **Days are UTC.** As in billing.
- **Storage is a gauge.** Today's row is what the tenant stores now; past days keep their snapshot.
  It is never summed across days.
- **Order matters.** The 00:05 run finalises yesterday before `billing:overage` at 01:00 invoices a
  period that closed at midnight.

---

## 4. Revenue and margin (Admin monitor)

For the current calendar month, per tenant:

| Figure         | Definition                                                                                                      |
| -------------- | --------------------------------------------------------------------------------------------------------------- |
| Revenue        | the subscription's monthly value (yearly ÷ 12, as everywhere in revenue reporting) **+** overage accrued so far |
| Cost so far    | Σ rollup cost this month                                                                                        |
| Projected cost | cost so far ÷ days elapsed × days in month (at least one day elapsed)                                           |
| Margin         | (revenue − projected cost) ÷ revenue                                                                            |

**Why projected.** The month's fee is earned on day one; its cost arrives through the month. A
month-to-date margin therefore looks excellent on the 2nd and gets worse every day until the 1st —
exactly the wrong shape for an alert. Projecting at the run-rate gives a number that means the same
thing on any day. It is a run-rate, not a forecast: a tenant whose usage is lumpy will move.

Tenants with **no revenue** (trials, lapsed accounts) show "no revenue" rather than a margin and do
not alert — every trial would otherwise be an alert.

Overage accrued in the monitor uses calendar-month quantities; the invoice uses the billing period.
For tenants whose period does not start on the 1st, the monitor's overage is an approximation.

### The alert (module 29.07)

The daily `usage:margin` job (09:30) emits `usage.margin_low` to the Admin team for each tenant whose
projected margin is below `MARGIN_ALERT_PCT` (default **30%**) — once per tenant per month. It uses
the monitor's own numbers, so the alert and the screen it links to cannot disagree.

---

## 5. Quotas (module 29.03)

| Quota                 | Counted over              | At the limit                                                                                      |
| --------------------- | ------------------------- | ------------------------------------------------------------------------------------------------- |
| `monthlyMessageQuota` | billing period            | **billed** if the plan has an overage price; otherwise **answering stops** (`402 QUOTA_EXCEEDED`) |
| `monthlyCallMinutes`  | billing period            | billed if priced; otherwise warned (a call is not cut off mid-sentence)                           |
| `monthlyReportQuota`  | calendar month (Phase 28) | blocked                                                                                           |
| `storageMbQuota`      | current level             | blocked (Phase 13)                                                                                |

- Counted **live** from raw records, not rollups, so the screen, the warning and the enforcement agree.
- The hourly job warns at `QUOTA_WARNING_PCT` (default 80%) and raises `usage.quota_exceeded` at 100%,
  once each per quota per period. "Once" is checked against the notification events already emitted.
- **Message enforcement** applies to the widget, WhatsApp, email and the public API. The playground
  is never blocked or counted (the customer testing their own agent); voice is metered in minutes.
  It runs before a conversation is opened, so a refused question leaves nothing behind.

The tenant's screen (`/app/usage`) shows usage against the plan and overage so far — **never the
platform's cost**, which is the company's margin, not the customer's business.

---

## 6. Known gaps

- Vision and speech-to-text on uploads are not metered (§1).
- Telephony carrier charges are not in the call-minute rate.
- Platform-wide cost by model is not shown: the rollup has no model column, and grouping raw records
  across all tenants is too heavy for a dashboard. Per-tenant cost by model is available in the
  drill-down.
- Two rows are written per model call. At high volume, raw `usage_records` will want partitioning or
  a retention policy once rollups exist for the period.
