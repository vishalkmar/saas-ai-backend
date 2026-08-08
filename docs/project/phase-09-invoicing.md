# Phase 9 — Invoicing & Revenue Dashboard

**Goal:** a real invoice document, and numbers about the business that can be
defended.
**Status:** complete. All 10 modules.
**Date:** 2026-08-08

---

## What was built

Metric definitions in `docs/metrics.md`. The decisions worth repeating:

### The invoice says what it actually is

An Indian tax invoice needs the supplier's GSTIN, the place of supply, and the
tax split by CGST/SGST or IGST. Without those a business customer **cannot claim
input tax credit** — and they find out at audit, months later.

So when the supplier's GST details are not configured, the PDF prints
**PROFORMA INVOICE**, lists exactly which environment variables are missing, and
says in plain words that it cannot be used for input credit. Filling them in
turns it into a tax invoice automatically, with no code change.

The alternative — printing "TAX INVOICE" over whatever we happen to have — is
the kind of thing that looks finished and is not.

### The tax split is divided, never recomputed

`taxMinor` was calculated and stored when the invoice was raised. The PDF
**divides** that number into CGST+SGST or IGST rather than recalculating from
the rate, because recomputation can land a paise away and make the document
disagree with the database. The halves are made to sum to exactly the stored
tax, with the odd paise going to CGST.

Place of supply decides which split applies: same state → CGST+SGST, different
state → IGST, outside India → zero-rated export. A recipient with no address on
record is treated as intra-state, which is what the rules say and which
under-collects nothing.

### Recurring revenue is not cash

MRR is what customers are contracted to pay. Collected cash is reported beside
it and they are supposed to differ. Trials are excluded entirely and shown as a
separate pipeline figure — counting them describes a month that has not
happened.

Churn is reported twice, as customers and as revenue, over the base **at the
start of the window**. A denominator including customers who joined during the
window flatters the number quietly: a fast-growing month starts to look like a
retention improvement.

### The margin view says it is not measuring cost

`UsageRecord.costMinor` has no writer until Phase 29, so the margin endpoint
reports `costDataAvailable: false` and the dashboard renders that sentence
instead of a chart. A margin of 100% and "we are not measuring cost yet" look
identical in a number and are completely different facts.

### CSV export cannot execute

Excel runs any cell starting with `=`, `+`, `-` or `@`. A tenant named
`=cmd|'/c calc'!A1` is a live command on the machine of whoever opens the
export — and the attacker controls that field legitimately, by typing their own
company name. Quoting is not enough because Excel unquotes first; the fix is a
tab prefix, which is invisible in the cell.

### Charts without a charting library

Three shapes — a line, a horizontal bar breakdown, an empty state — drawn as
plain SVG. Recharts is ~400 KB before gzip for something smaller than its own
type definitions. Every chart carries `role="img"` and a summary, and the
numbers behind the trend are available as a table on the same screen.

The y-axis always starts at zero. Starting at the minimum is the classic way to
make a 2% change look like a cliff, and on a revenue chart that is not a styling
choice.

---

## Verified

```
backend   npx eslint .   → clean
backend   npx vitest run → 396 passed (15 files; 70 new)
frontend  lint clean · 10 tests · build ✓
```

Live, against the real database:

```
GST split      adds up exactly at 0, 1, 3, 99, 999999, 1799982 paise, both ways
classification same-state → CGST+SGST · other-state → IGST · abroad → export
words          Rs. 1,17,998.82 → "One Lakh Seventeen Thousand Nine Hundred
                                  Ninety Eight and Eighty Two Paise Only"
CSV            =cmd|'/c calc'!A1  →  "\t=cmd|'/c calc'!A1"
PDF            INV-2026-0001.pdf, 3,432 bytes, one page, %PDF- header
MRR            Rs. 39,999.00 · ARR Rs. 4,79,988.00 · ARR === MRR × 12
```

---

## Two bugs found by reading the output, not by a test

Both would have passed every assertion in the suite.

**1. Every rupee amount printed as `¹`.** pdfkit's fourteen built-in fonts are
WinAnsi-encoded, and the rupee sign (U+20B9) was added to Unicode in 2010 — it
is not in that encoding. `Intl.NumberFormat`'s "₹" silently rendered as **¹**,
so the invoice read `¹39,999.00` on every line. The code produced a perfectly
correct string; only the glyph lookup inside the font failed, which is invisible
to any test that checks the string.

Now `Rs. 39,999.00`. Embedding a font that carries the glyph is the proper fix
and costs a binary asset plus a licence to track; `Rs.` is the conventional
fallback on Indian invoices and cannot be misread.

**2. The footer generated three blank pages.** pdfkit auto-paginates the moment
you write below the bottom margin — so writing a footer _into_ that margin added
a page, and the loop then wrote the next footer onto the page it had just
caused. The result was a one-page invoice followed by three near-blank pages
each holding one line of footer, with the page numbering reading "Page 1 of 1"
on a four-page document. Fixed by zeroing the bottom margin for the duration.

The Phase 4 lesson, again: a document generator has to be looked at.

---

## Deliberate decisions

| Decision                                           | Why                                                                                                                                                                                        |
| -------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Invoice PDF rendered on demand, never stored       | Unlike a contract, the amounts are already immutable; only status and payments change. A stored file shows PAID as unpaid. Statutory archival is Phase 30 and needs a real immutable store |
| A separate renderer from `pdf.js`                  | A contract is flowing prose with a signature; an invoice is a masthead, a rigid table and a totals ladder. One renderer means options that are ignored half the time                       |
| Tax **divided**, not recomputed                    | A paise of drift makes the PDF disagree with the database                                                                                                                                  |
| Odd paise goes to CGST                             | The two halves must sum to exactly the stored tax                                                                                                                                          |
| Missing GST config ⇒ PROFORMA, not a refusal       | Refusing blocks development; printing "TAX INVOICE" is worse. Saying what it is, on the artefact, is right                                                                                 |
| `PAST_DUE` counts in MRR                           | Excluding it makes MRR drop and recover every time a card expires — that describes the payment processor, not the business                                                                 |
| Churn denominator is the base at window **start**  | Including joiners flatters the number invisibly                                                                                                                                            |
| Median, not mean, lifetime                         | One four-year customer drags a mean upward and describes nobody                                                                                                                            |
| `costDataAvailable: false` rather than 100% margin | Not measuring and measuring 100% look identical in a number                                                                                                                                |
| CSV tab-prefix, not quoting                        | Excel unquotes before evaluating the formula                                                                                                                                               |
| Hand-drawn SVG charts                              | 400 KB of library for a `<polyline>` and some `<rect>`s                                                                                                                                    |
| Chart y-axis pinned to zero                        | Starting at the minimum makes 2% look like a cliff                                                                                                                                         |
| Export sends the active filters                    | An export that ignores the filter reconciles the wrong rows                                                                                                                                |
| `X-Content-Type-Options: nosniff` on PDF routes    | Without it a browser may decide a malformed PDF is HTML and render it in our origin                                                                                                        |

---

## Follow-ups

- **Fill in the supplier GST details.** `COMPANY_GSTIN`, `COMPANY_STATE_CODE`,
  `COMPANY_ADDRESS_LINE1`, `COMPANY_CITY`, `COMPANY_STATE` are blank in `.env`
  and deliberately were not invented — a GSTIN is a government-issued number and
  a fabricated one on a customer's invoice is a real problem for them. Every
  invoice prints PROFORMA until they are set.
- **Overage and margin read zero** until Phase 29 writes `UsageRecord`. The
  calculation, pricing, invoicing and tests are all in place behind that.
- **Embedding a font with ₹** would let invoices use the symbol. Weigh it
  against carrying a binary asset and its licence.
- **Statutory invoice archival** — Phase 30. Today a re-render picks up a
  since-changed billing address, which is right for a working document and wrong
  for a legal archive.
- **`CASHFREE_WEBHOOK_SECRET` and the Brevo IP allow-list** are still
  outstanding from Phases 7 and 3.
