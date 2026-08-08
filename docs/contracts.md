# Contracts

> Phase 4 reference. Implementation: `src/services/contract.service.js`,
> `src/lib/pdf.js`, `src/lib/storage.js`.

A contract is the gate between "we agreed a deal" and "the customer has an account" (spec §7).
Nothing activates a tenant except a signed one.

---

## 1. Lifecycle

```
DRAFT ──send──▶ SENT ──open──▶ VIEWED ──sign──▶ SIGNED   (terminal)
  │              │               │
  │              └── expiry ─────┴──▶ EXPIRED ──▶ DRAFT
  │
  └──────────── cancel ─────────────▶ CANCELLED (terminal)
```

`VIEWED` is a distinct state on purpose: "sent and ignored" and "read and not signed" are different
sales problems needing different follow-ups.

`SIGNED` is terminal and has no outgoing transitions at all. A signed agreement is a record of what
was agreed; something that can be edited afterwards is not a record.

---

## 2. What makes a signature evidence

A typed name on its own is a checkbox. Four things are recorded together to make it hold up:

| Recorded                             | Why it matters                                                                    |
| ------------------------------------ | --------------------------------------------------------------------------------- |
| `bodySnapshot`                       | The exact text shown, frozen at send. Template edits afterwards cannot change it. |
| `customTerms.signedBodySha256`       | A hash binding the signature to that exact text.                                  |
| `signedAt`, `signerName`             | Who and when.                                                                     |
| `signedIpAddress`, `signedUserAgent` | From where and with what.                                                         |

All five appear in the countersigned PDF, and every step writes an `AuditLog` row.

**The signing link** is `<32 random bytes>` in the emailed URL. Only `sha256(pepper + token)` is
stored, it expires with the offer, and it is destroyed the moment it is used — signing twice is
impossible, and a leaked database yields no working links.

There is a second path for customers who will not accept a typed name: `POST /:id/upload-signed`
takes a scanned PDF and records `signatureType: UPLOADED_COPY`.

---

## 3. Templates

Templates are **versioned, never edited in place**. `bodySnapshot` freezes what a customer saw, but
the template row also has to remain readable — otherwise "which version of our terms did they agree
to?" has no answer.

### The supported markdown subset

The PDF renderer is pdfkit, not a headless browser (see §5), so templates use a restricted subset.
Anything outside it is rejected **when the template is saved**, not discovered as a mangled clause
in a customer's PDF:

| Syntax                    | Renders as               |
| ------------------------- | ------------------------ |
| `# H1` `## H2` `### H3`   | Headings                 |
| blank-line separated text | Justified paragraphs     |
| `- item`                  | Bullet list              |
| `**bold**`                | Bold inline              |
| `{{VARIABLE}}`            | Substituted per contract |

Rejected: markdown tables, images, raw HTML.

An **unknown** `{{VARIABLE}}` is left visible rather than blanked, so a typo shows up as
`{{CUSTOMR_NAME}}` in review instead of a silent gap in a legal document.

### Available variables

`CONTRACT_NUMBER` · `CUSTOMER_NAME` · `CONTACT_NAME` · `PLAN_NAME` · `TERM_MONTHS` ·
`BILLING_CYCLE` · `SETUP_FEE` · `RECURRING_AMOUNT` · `START_DATE` · `END_DATE` · `EXPIRY_DATE`

Commercial terms are **not** written into the prose. They render from structured data into a
pricing block, so a negotiated price can never disagree with the table.

---

## 4. Pricing

Amounts come from the plan's current `PlanVersion`, unless overridden. Supplying either
`setupFeeMinor` or `recurringAmountMinor` sets `isCustomPricing: true` and records
`"custom negotiated pricing"` in the audit log — Finance needs to know a number was negotiated
rather than read off the price list (module 4.10).

All amounts are integers in minor units. `9999900` is ₹99,999.00. A fractional value is rejected
with a 422 rather than rounded.

---

## 5. PDF generation

`pdfkit`, deliberately not Puppeteer. A headless browser would render arbitrary HTML but pulls
~300 MB of Chromium into every deploy and turns document generation into a process spawn — a heavy
price for a document that is a title, some headings, a pricing table and a signature block. The cost
of that choice is the restricted template syntax in §3.

**Rendering and issuing are separate operations:**

- `renderPdf(id)` — renders, stores nothing. Used by the download endpoint.
- `generatePdf(id)` — renders **and** stores a new `ContractDocument` version. Called at exactly
  two moments: on send, and on signature.

That split matters. An earlier version stored a version on every download, so clicking "Download"
five times produced five versions and the history — which exists to answer "what did we actually
send them?" — became noise.

---

## 6. Storage

`src/lib/storage.js` is a seam with three functions: `put`, `get`, `remove`.

Today it is a local-disk driver. Cloudinary is the production target (spec §4) but the account is
not provisioned, and Phase 4 needed somewhere to put signed PDFs now. Phase 13 adds a Cloudinary
driver implementing the same three functions; **no caller changes**.

The local driver **refuses to run in production**. Silently writing a customer's signed contract to
a container's ephemeral disk is worse than failing loudly at boot.

Keys are validated by resolving them against the storage root, not by sanitising the string — path
traversal survives sanitising far more often than it survives a resolved-path check.

---

## 7. Scheduled jobs

Both are idempotent by construction and safe to run repeatedly:

| Job                      | What it does                                                                                                                          |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------- |
| `runRenewalReminders()`  | Warns at T-30 and T-7 before a term ends. Each window stamps its own column, so a customer is never warned twice for the same window. |
| `expireStaleContracts()` | Moves `SENT`/`VIEWED` contracts past their expiry to `EXPIRED` and destroys the signing link.                                         |

Exposed as `POST /v1/admin/contracts/jobs/{renewal-reminders,expire-stale}` (Super Admin) until
Phase 8 owns the scheduler.

---

## 8. Endpoints

| Method   | Path                                    | Who                                      |
| -------- | --------------------------------------- | ---------------------------------------- |
| GET      | `/v1/admin/contracts`                   | Sales, Finance                           |
| POST     | `/v1/admin/contracts`                   | Sales                                    |
| GET      | `/v1/admin/contracts/:id`               | Sales, Finance                           |
| GET      | `/v1/admin/contracts/:id/pdf`           | Sales, Finance                           |
| POST     | `/v1/admin/contracts/:id/send`          | Sales                                    |
| POST     | `/v1/admin/contracts/:id/upload-signed` | Sales                                    |
| POST     | `/v1/admin/contracts/:id/cancel`        | Sales                                    |
| GET/POST | `/v1/admin/contracts/templates`         | read: Sales/Finance · write: Super Admin |
| GET      | `/v1/contracts/sign/:token`             | **public** — marks VIEWED                |
| POST     | `/v1/contracts/sign/:token`             | **public** — signs                       |

Templates are Super Admin only: they are the platform's legal boilerplate, not a per-deal setting.

---

## 9. How this connects to the rest

Signing a contract calls `advanceLeadToSigned()`, moving the lead to `SIGNED`. That is precisely the
state Phase 3's `convertToTenant` requires, which produces a **PENDING** tenant, which is what
Phase 6's activation acts on (module 4.09).

```
contract signed → lead SIGNED → convert → tenant PENDING → activate (Phase 6) → tenant ACTIVE
```

Each arrow is a separate, separately-authorised action. Collapsing any two would let one click do
more than the person clicking intended.

---

## 10. Known gaps

| Gap                                                 | Plan                                                                                                                                           |
| --------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| No third-party e-signature provider (DocuSign etc.) | The `signatureType` enum and the upload path already accommodate one; add a `SignatureProvider` driver if a customer's legal team requires it. |
| Renewal reminders are wired but not scheduled       | Phase 8 owns the scheduler; the jobs are callable and tested.                                                                                  |
| Cloudinary not provisioned                          | Phase 13. Local driver refuses to boot in production until then.                                                                               |
| Contract templates have no UI                       | Managed through the API; the Email Template Manager pattern in Phase 10 will cover both.                                                       |
| No counter-signature by the provider                | Only the customer signs today. Add a second signature block if required.                                                                       |
