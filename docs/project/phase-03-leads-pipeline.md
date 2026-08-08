# Phase 3 — Admin Portal: Leads & Onboarding Pipeline

**Goal:** the entry point of the business — capture leads from the marketing site and move them
through to a signed contract.
**Status:** complete. All 12 modules.
**Date:** 2026-08-02

---

## What was built

### Public capture (3.04, 3.05)

`POST /v1/leads` is the **only unauthenticated write endpoint in the platform**. Because there is no
self-serve signup, this form _is_ how an account begins — which also makes it the most exposed
surface in the product. Four defences, layered:

1. **Per-IP rate limit**, 5 per hour.
2. **Honeypot** — a hidden `companyFax` field, `aria-hidden` and `tabIndex={-1}` so it never traps a
   real user. Anything that fills it in gets the same 202 a human gets; telling a bot it was caught
   only teaches it to stop filling the field.
3. **Deduplication** against an open lead for the same address. Somebody clicking submit twice, or
   filling the form again a day later, is one lead with two touches — not two records for a
   salesperson to chase separately. The repeat lands on the timeline as `lead.re_enquired`.
4. **A separate schema from the admin one.** A stranger may set their own contact details and
   nothing else. Zod strips unknown keys, so posting `{"stage":"SIGNED","ownerId":"…"}` cannot jump
   the pipeline or assign the lead to a particular person — there is a test for exactly that.

Attribution is read from the page rather than typed by the visitor: UTM parameters come from the
URL, and the `Referer` header captures the previous page, which no UTM tag can.

### The stage machine (3.01, 3.12)

Transitions are modelled explicitly rather than letting any stage become any other:

```
NEW           → CONTACTED, LOST
CONTACTED     → CONTRACT_SENT, NEW, LOST
CONTRACT_SENT → SIGNED, CONTACTED, LOST
SIGNED        → CONTRACT_SENT, LOST
LOST          → NEW, CONTACTED          (reopen)
ACTIVATED     → (terminal, and unreachable from here)
```

The pipeline is a **report** as much as a workflow. A lead that jumps from NEW to SIGNED without a
contract ever being sent makes the conversion funnel lie, so the API refuses it with a `409` naming
the transitions that _are_ allowed.

`ACTIVATED` is deliberately not reachable through this endpoint — it is set only as a consequence of
a tenant being provisioned in Phase 6. A card cannot be dragged into it.

Marking a lead **LOST requires a reason**. Without one, "lost" is a number nobody can learn anything
from.

Every change writes both a `LeadActivity` row (the human-readable timeline) and an `AuditLog` row
(the immutable compliance record), attributed to the staff member who made it.

### Conversion (3.07)

`POST /v1/admin/leads/:id/convert` creates a **PENDING** tenant — never an active one. Activation is
a separate, explicit admin action in Phase 6 that also assigns a plan and provisions credentials.
Conflating the two would let a salesperson hand out a working account by clicking "convert".

Guards: only from `SIGNED`, only once, and the slug collision is resolved at creation
(`acme-retail`, `acme-retail-2`) rather than discovered as a 500 on the unique index — two customers
really can be called the same thing.

### Notifications (3.06)

The assigned owner gets the email if there is one; otherwise the whole Sales team does. An
unassigned lead landing in one person's inbox is how leads get dropped, and an assigned one spamming
the team is how people learn to ignore the alert.

The send is **fire-and-forget**: the lead is already safely recorded, so a mail failure must not
fail the capture. This was proven in practice — see below.

### Filters, export, reminders (3.08, 3.09, 3.10)

Search across company/contact/email, plus filters for stage, owner, plan interest and date range.
Two different "needs attention" queries, because they catch different failures:

- **overdue** — a follow-up was promised and the date has passed.
- **stalled** — nothing has happened for N days, whether or not a follow-up was ever scheduled. This
  is the one that finds forgotten leads.

**CSV export neutralises formula injection.** A cell beginning `=`, `+`, `-` or `@` is executed by
Excel when the file is opened, and "company name" is a field a stranger can type into — so an
attacker could otherwise ship a payload to whoever exports the list. Values are prefixed with an
apostrophe, which neutralises them while still reading correctly in the spreadsheet. There is a test
for it. The file also carries a UTF-8 BOM so Excel stops mangling accented names.

### UI (3.02, 3.03)

**Kanban board** using the native HTML5 drag-and-drop API rather than a library — the board has one
interaction, and a dependency for it would cost more in bundle size than it saves in code. Invalid
columns visibly refuse a drop, because only a valid target calls `preventDefault`.

Dragging is **not the only way to move a card**. Every card also carries a stage `<select>`: pointer
drag excludes keyboard and screen reader users entirely, and on a trackpad it is simply slower than
picking from a list.

Stage changes are **optimistic** — a card that snaps back to its old column for half a second while
the request flies reads as a broken drag. On error the exact previous snapshot is restored rather
than guessed at.

**Lead detail** keeps notes and the activity timeline side by side rather than merged. They answer
different questions — "what do I know about this account?" versus "what has been done to it, by
whom, when?" — and interleaving them buries a salesperson's own notes under a wall of system events.

---

## Verified

```
backend   npx eslint .   → clean
backend   npx vitest run → 128 passed (7 files; 30 new)
frontend  npx eslint .   → clean
frontend  npx vite build → built in 3.6s
```

Live against Neon, end to end:

```
public submit → attribution captured (source, utm, referrer)
  → NEW → CONTACTED → CONTRACT_SENT → SIGNED
  → illegal SIGNED→NEW refused: INVALID_STATE (allowed: CONTRACT_SENT, LOST)
  → converted → slug "livecheck-ltd-…", status PENDING
  → timeline: created → stage_changed ×3 → converted
  → CSV export with BOM + header row
```

---

## What went wrong, and what it proved

**Brevo rejected the notification email** with `401 unauthorised: unrecognised IP address`. The
supplied API key has IP restrictions and this machine is not on the allow-list. That is account
configuration, not a code fault — and the interesting part is what happened next: **the lead was
captured normally and the failure was logged**. The fire-and-forget design did exactly its job. A
synchronous send would have turned a Brevo setting into a lost sales enquiry.

Action for the owner: add the sending IP at
`https://app.brevo.com/security/authorised_ips`, or remove the IP restriction on that key.

**A stale API process held port 4000**, so a freshly started server exited and the old build kept
answering — which looked exactly like the new routes not existing (`ROUTE_NOT_FOUND` on
`/v1/leads`). Worth remembering before debugging a routing problem that is not one.

**A literal BOM character in the source** tripped `no-irregular-whitespace`. Replaced with
`String.fromCharCode(0xfeff)`, which also means there is no invisible character in the file for
somebody to delete by accident.

---

## Deliberate decisions

| Decision                                        | Why                                                                                                                               |
| ----------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| Public and admin lead schemas are separate      | One shared schema would let a form on the public internet set its own owner and stage.                                            |
| A repeat enquiry updates the existing lead      | Two records for one prospect means two salespeople calling them.                                                                  |
| Conversion produces a PENDING tenant            | Keeps "we won the deal" and "the customer has a working account" as two distinct, separately-authorised events.                   |
| `ACTIVATED` unreachable from the stage endpoint | It is a consequence of provisioning, not a thing you assert by dragging a card.                                                   |
| Support Agents can read leads but not write     | "Did you get my enquiry?" is a support call; moving a deal is not.                                                                |
| Transitions duplicated in the frontend          | The server is the authority; the client copy only decides which options a dropdown offers, so drift costs a clear 409, not a bug. |

---

## Follow-ups

- **Reminder emails for stalled leads.** The _queries_ exist (`overdue`, `stalledDays`) and the
  board surfaces them, but nothing emails a salesperson yet — that needs the scheduler, which
  arrives with the billing jobs in Phase 8.
- **Owner reassignment from the UI.** The API supports `PATCH { ownerId }`; the board has no
  control for it yet. Needs the staff directory from Phase 2's admin screens.
- **Bulk actions** (assign several, export a selection) — deferred until there is enough real volume
  to know which ones matter.
- **`interestedPlanKey` on the public form** is accepted but nothing sets it yet; the Pricing page
  will pass it as `?plan=growth` in Phase 5.
