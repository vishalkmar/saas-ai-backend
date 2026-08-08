# Phase 4 — Admin Portal: Contracts Management

**Goal:** generate, send, e-sign and track the contracts that gate account activation.
**Status:** complete. All 12 modules.
**Date:** 2026-08-02

---

## What was built

Full reference in `docs/contracts.md`. The decisions worth repeating:

### A signed contract is a record, not a row you can edit

`SIGNED` is a terminal state with no outgoing transitions. Cancel, re-send and edit all refuse with
a 409. `bodySnapshot` freezes the rendered text at send time, so template edits afterwards cannot
change what a customer agreed to — and there is a test that edits the template after signature and
asserts the snapshot is unchanged.

### What makes a typed name into evidence

Four things recorded together: the exact text (`bodySnapshot`), a SHA-256 hash binding the
signature to that text, who and when, and from where (IP + user agent). All of it renders into the
countersigned PDF, and every step writes an `AuditLog` row.

The signing link is 32 random bytes, stored only as `sha256(pepper + token)`, expiring with the
offer and **destroyed the moment it is used**. Signing twice is impossible; a database leak yields
no working links.

### Two schema-level guarantees

`ContractDocument` versions are append-only, and templates are versioned rather than edited in
place — so "which version of our terms did they agree to?" always has an answer.

### The activation chain

```
contract signed → lead SIGNED → convert → tenant PENDING → activate (Phase 6) → ACTIVE
```

Signing calls `advanceLeadToSigned()`, which puts the lead in exactly the state Phase 3's conversion
requires (module 4.09). Each arrow stays a separate, separately-authorised action — collapsing any
two would let one click do more than the person clicking intended. There is a test that walks the
whole chain.

### PDF and storage

`pdfkit`, not Puppeteer: ~300 MB of Chromium per deploy is a heavy price for a document that is a
title, headings, a pricing table and a signature block. The cost is a restricted template syntax
(headings, paragraphs, bullets, bold, variables), which is **validated when a template is saved**
rather than discovered as a mangled clause in a customer's PDF.

Storage is a three-function seam (`put`/`get`/`remove`) with a local-disk driver. Cloudinary is the
production target but is not provisioned; Phase 13 adds a driver with no caller changes. The local
driver **refuses to boot in production** — silently writing signed contracts to ephemeral container
disk is worse than failing loudly.

### Pricing

Amounts come from the plan's current `PlanVersion`. Overriding either one sets `isCustomPricing` and
records `"custom negotiated pricing"` in the audit log, because Finance needs to know a number was
negotiated rather than read off the price list (module 4.10). Fractional amounts are rejected with a
422 rather than rounded.

---

## Verified

```
backend   npx eslint .   → clean
backend   npx vitest run → 161 passed (8 files; 33 new)
frontend  npx eslint .   → clean
frontend  npx vite build → built in 3.9s
```

Live against Neon, end to end:

```
lead captured → contract CTR-2026-0001 drafted (₹99,999 setup / ₹39,999 mo, list price)
  → sent: body frozen at 2404 chars, all variables resolved, signing link hashed
  → PDF 6472 bytes, %PDF- magic
  → documentVersions [1], audit trail [contract.created, contract.sent]
  → renewal + expiry sweeps idempotent across two runs
```

---

## Two bugs found by the tests, one by the live run

**Concurrent contract creation could only ever succeed once.** The number was assigned by inserting
a placeholder and patching it afterwards — but `number` is `UNIQUE`, so every concurrent create
collided on the placeholder itself. Restructured so the number is chosen _before_ the insert, with
the unique index as the arbiter: whoever loses recounts and takes the next number. Caught by a test
that fires three creates in parallel.

**Downloading a PDF added a version to the document history.** The download endpoint called
`generatePdf`, which stores. Clicking "Download" five times would have produced five versions of a
legal document, turning the version history — which exists to answer "what did we actually send
them?" — into noise. Split into `renderPdf` (renders, stores nothing) and `generatePdf` (renders and
stores, called only on send and on signature). Found by reading the live verification output, not by
a test; a test now locks it in.

**A test artefact, not a bug:** supertest sends no `User-Agent`, so the signature evidence assertion
failed. Fixed in the test by signing the way a real browser would.

---

## Deliberate decisions

| Decision                                     | Why                                                                                                                       |
| -------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| `SIGNED` is terminal                         | A record that can be edited is not a record.                                                                              |
| `VIEWED` is its own state                    | "Sent and ignored" and "read and not signed" need different follow-ups.                                                   |
| Signing link is unauthenticated              | The recipient is a prospect with no account; requiring one would invert the onboarding flow. The token is the credential. |
| Templates are Super Admin only               | They are the platform's legal boilerplate, not a per-deal setting.                                                        |
| Finance can read contracts                   | They raise the setup invoice against a signed one and need the negotiated numbers.                                        |
| Commercial terms render from structured data | Prose and a pricing table that disagree is a dispute.                                                                     |
| Rendering and issuing are separate functions | See the download bug above.                                                                                               |
| Raw PDF body on upload, no multipart parser  | One endpoint, one file, one type — a parser dependency would earn nothing.                                                |

---

## Follow-ups

- **Schedule the jobs.** `runRenewalReminders` and `expireStaleContracts` are written, idempotent
  and tested, and exposed as manual endpoints. Phase 8 puts them on a timer.
- **Contract template UI.** Managed through the API today; the Email Template Manager in Phase 10
  should cover both, since the editing problem is identical.
- **Third-party e-signature.** The `signatureType` enum and the upload path already accommodate a
  provider if a customer's legal team requires DocuSign or similar.
- **Provider counter-signature.** Only the customer signs today.
- **Brevo IP allow-list still blocks outbound mail** (carried over from Phase 3) — contract emails
  are generated correctly and fail at the provider. Add the sending IP at
  `app.brevo.com/security/authorised_ips`.
