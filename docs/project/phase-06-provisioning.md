# Phase 6 — Tenant Provisioning & Activation Engine

**Goal:** the explicit Admin-driven moment that turns a signed contract into a working tenant.
**Status:** complete. All 11 modules.
**Date:** 2026-08-02

---

## What was built

This phase closes the chain the previous three opened:

```
marketing form → lead → contract → signed → convert → PENDING tenant
                                                    → ACTIVATE → working account
```

Every arrow is a separate, separately-authorised action. That is the spec's whole premise (§7): the
platform is **admin-provisioned**, not self-serve. A contract signature that silently created a live
account would remove the human check that premise exists for.

### Activation is one transaction

Owner user, default agent, subscription and the tenant's own status all change together. A
half-provisioned tenant — an owner who can log in to a workspace with no agent, or a subscription
nobody can reach — is worse than a failed activation somebody can retry.

API keys are issued **outside** the transaction, deliberately: `issueApiKey` returns plaintext
exactly once, and holding a transaction open across that would let a rollback silently invalidate a
key already shown to somebody.

### The subscription is billed from the contract, not the price list

`amountMinor` comes from `contract.recurringAmountMinor`. An enterprise deal is negotiated, and the
customer must be billed what they actually signed. There is a test that re-prices a contract to
₹12,345 and asserts the subscription follows it rather than the plan's ₹39,999.

### The owner never receives a password

They receive a **single-use set-password link**, reusing `PasswordResetToken` rather than inventing
a parallel mechanism — the security properties needed are identical, and a second half-implemented
version of this is how one of them ends up weaker. Emailing a credential means it lives in an inbox
forever and we knew it once; neither is true of a link.

The window is 14 days. A new customer may not read the email until Monday, and a dead link on day
one is a support call on day two.

### Suspension bites immediately

Sessions are revoked at suspension, and Phase 2 already re-checks tenant status on every refresh and
every API-key use. A suspended customer therefore stops working within one access-token lifetime,
rather than whenever somebody remembers to disable each user. Tested end to end: log in, suspend,
log in again → 403.

### Changing plan _is_ the quota recalculation

Entitlements are read through `subscription.planVersionId` (Phase 5), so re-pointing the
subscription at the new plan's current version recalculates every quota and flag at once. There is
no separate "recalculate" step to forget — which is the payoff for the versioning design.

### Offboarding does not delete anything

It cancels billing, revokes every API key, signs everyone out and starts a retention clock. The
window exists because the customer may change their mind, they are entitled to an export, and a
billing dispute may need the records. Deletion is a **separate, idempotent sweep** that
**defaults to a dry run** — the destructive version is something you opt into after seeing the list.

Win-back is allowed while the window is open and refused once it closes: after that the data is
gone, and "reactivating" would hand somebody an empty workspace wearing their old name.

The export excludes password hashes and key hashes. That is their data, not a way back in.

---

## Verified

```
backend   npx eslint .   → clean
backend   npx vitest run → 213 passed (10 files; 22 new) — 4 consecutive clean runs
frontend  npx eslint .   → clean
frontend  npx vite build → built in 3.6s
```

The headline test (module 6.10) walks the entire business in one case: marketing form → lead stages
→ contract generated, sent, signed → converted → activated → owner sets a password → owner logs in →
their plan's features and quotas resolve correctly. Every phase from 3 to 6 has to be right for it
to pass.

---

## A real bug the new tests found

**Contracts could be generated from arbitrary boilerplate.** `resolveTemplate` with no key took
whichever active template sorted first. That is fine while exactly one exists and silently wrong the
moment a second does — and `upsertTemplate` only deactivates other versions of the _same_ key, so
two active templates is a normal state, not a broken one.

Generating a legal document from arbitrarily-chosen wording is not a failure mode worth having, so
an ambiguous request is now refused and told what to choose from. It surfaced because the
provisioning suite created a second active template and the contracts suite started rendering the
wrong body.

---

## The flaky suite, root-caused

Phase 5 fixed the argon2 memory cost. At 213 tests the suite was still failing intermittently with
`Worker exited unexpectedly` — no failing assertion, just a dead process. Two more causes, both real:

1. **Worker threads share the parent's heap limit.** These suites hold a Prisma connection pool and
   do native work (argon2, pdfkit). Switched to `pool: 'forks'` — one forked process per file, each
   with its own heap.
2. **`prisma.$disconnect()` in `afterAll` raced the engine's own shutdown.** Vitest disposes the fork
   anyway, so the manual disconnect earned nothing and cost stability. Removed from all eight test
   files.

`singleFork` was tried in between and made it worse: sharing one process across files also shares
module state, so one file's teardown tore the Prisma client out from under every file after it.
Worth recording because it looked like the obvious fix.

Four consecutive full runs are now clean.

---

## Deliberate decisions

| Decision                                                    | Why                                                                                                                                   |
| ----------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| Activation is one explicit admin action, never automatic    | The admin-provisioned model is the product's premise, not an implementation detail.                                                   |
| Provisioning is one transaction; keys are issued outside it | A half-provisioned tenant is worse than a retryable failure; a rolled-back transaction must not invalidate a key already handed over. |
| Subscription amount comes from the contract                 | Negotiated deals must be billed what was signed.                                                                                      |
| Set-password link, never an emailed password                | A credential in an inbox is permanent; a single-use link is not.                                                                      |
| Reuses `PasswordResetToken`                                 | Identical security requirements — a second implementation is how one of them ends up weaker.                                          |
| `CHURNED → ACTIVE` only inside the retention window         | After it, the data is gone and "restore" would be a lie.                                                                              |
| The retention sweep defaults to a dry run                   | The destructive half should be opt-in after seeing the list.                                                                          |
| Export omits password and key hashes                        | Their data, not a way in.                                                                                                             |
| Write actions are Super Admin; read is wide                 | Support and Finance both need to look a customer up; neither should be able to change what one pays.                                  |

---

## Follow-ups

- **Proration on plan change** — entitlement moves immediately, the money does not. Phase 8 computes
  it; the audit entry already records the old and new terms it needs.
- **Schedule the retention sweep.** Written, idempotent, dry-run-by-default and exposed as an
  endpoint. Phase 8 owns the scheduler.
- **Cascade deletion of tenant content** at the end of retention. Today the tenant row is soft
  deleted; actually removing conversations, sources and vectors is a Phase 30 task where it can be
  reviewed as a whole against the isolation model.
- **Setup-fee invoice.** Activation notifies Finance to raise it by hand; Phase 7 raises it
  automatically from the contract.
- **Brevo IP allow-list still blocks outbound mail** (Phases 3 and 4) — the activation email is
  generated correctly and fails at the provider. Add the sending IP at
  `app.brevo.com/security/authorised_ips`.
