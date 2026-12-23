# Emails

> Phase 10 deliverable (module 10.12). Implementation: `src/services/email.service.js`,
> `src/lib/email-template.js`, `src/config/email-templates.js`.

Every email this platform can send, what fires it, and who can turn it off.
A test asserts that every template key in the code registry appears in this
document — the two cannot drift.

---

## 1. The pipeline

```
sendTemplatedEmail()
  │
  ├─ idempotency key already used?      → return the existing row, send nothing
  ├─ resolve template (database → code) → unknown key? log loudly, send nothing
  ├─ suppressed for this category?      → log as SUPPRESSED, send nothing
  ├─ render (Handlebars + one layout)
  ├─ write EmailLog row  ← always, before the send
  ├─ hand to Brevo
  └─ failed?  transient → schedule a retry;  permanent → stop
```

**The log row is written before the send, always.** "We have no record of that
email" is the worst possible answer to a customer asking whether we sent one,
and logging-after-success produces exactly that for the cases that matter most.

---

## 2. Categories

| Category        | Suppressible | What it is                                                                |
| --------------- | :----------: | ------------------------------------------------------------------------- |
| `transactional` |  **never**   | Password resets, receipts, contracts — things they asked for or must have |
| `lifecycle`     |     yes      | Renewal reminders, trial nudges, quota warnings                           |
| `marketing`     |     yes      | Win-back, announcements                                                   |

The category comes from the **code registry**, never from the database row.
It decides whether a recipient may opt out, and reclassifying marketing as
transactional by editing a template is precisely the abuse the split exists to
prevent.

A transactional email is never suppressed, checked inside `isSuppressed` rather
than at each call site — so no future caller can get it wrong. Somebody who
unsubscribed from everything still gets their invoice and can still reset their
password.

---

## 3. Event → email matrix

### Accounts

| Template key                 | Fired by                                                |   Category    | To                            |
| ---------------------------- | ------------------------------------------------------- | :-----------: | ----------------------------- |
| `account.welcome`            | `activateTenant` (Phase 6)                              | transactional | New workspace owner           |
| `usage.alarm`                | `evaluateAlarms` (Phase 48.14), an alarm went off       | lifecycle     | Workspace members (preferences) |
| `account.signup_welcome`     | `verifySignup` (Phase 48.7), after a website sign-up    | transactional | New workspace owner           |
| `account.signup_existing`    | `startSignup` (Phase 48.7) for an address that already has a workspace | transactional | That address          |
| `account.password_reset`     | `requestPasswordReset` (Phase 2)                        | transactional | Whoever asked                 |
| `staff.invited`              | `inviteStaff` (Phase 36)                                | transactional | The new member of staff       |
| `account.activated`          | reserved — activation currently sends `account.welcome` | transactional | Owner                         |
| `account.activated_internal` | `activateTenant`                                        | transactional | Finance, Support, Super Admin |
| `account.suspended`          | `suspendTenant` (Phase 6)                               | transactional | Owner                         |

### Leads and contracts

| Template key               | Fired by                               |   Category    | To                       |
| -------------------------- | -------------------------------------- | :-----------: | ------------------------ |
| `lead.new_internal`        | public lead form (Phase 3)             | transactional | Lead owner, or all Sales |
| `lead.acknowledged`        | reserved — no auto-reply is sent today | transactional | The enquirer             |
| `contract.sent`            | `sendContract` (Phase 4)               | transactional | Signatory                |
| `contract.signed`          | `signContract` (Phase 4)               | transactional | Signatory                |
| `contract.signed_internal` | `signContract`                         | transactional | Sales, Super Admin       |

### Billing

| Template key              | Fired by                    |   Category    | To              |
| ------------------------- | --------------------------- | :-----------: | --------------- |
| `billing.receipt`         | `settleInvoice` (Phase 7)   | transactional | Billing contact |
| `billing.payment_failed`  | dunning steps 1–3 (Phase 7) | transactional | Billing contact |
| `billing.payment_overdue` | dunning step 4              | transactional | Billing contact |

### Subscriptions

| Template key                    | Fired by                            |   Category    | To              |
| ------------------------------- | ----------------------------------- | :-----------: | --------------- |
| `subscription.plan_changed`     | `changePlan` (Phase 8)              | transactional | Owner           |
| `subscription.trial_started`    | activation onto a plan with a trial | transactional | Billing contact |
| `subscription.trial_ending`     | `runRenewalReminders` job           | **lifecycle** | Billing contact |
| `subscription.renewal_reminder` | `runRenewalReminders` job           | **lifecycle** | Billing contact |
| `subscription.cancelled`        | `cancelSubscription` (Phase 8)      | transactional | Billing contact |
| `subscription.expired`          | `endSubscription`                   | transactional | Billing contact |
| `subscription.win_back`         | `runWinBackCampaign` job            | **marketing** | Billing contact |

### Usage and support

| Template key                     | Fired by                              |   Category    | To                |
| -------------------------------- | ------------------------------------- | :-----------: | ----------------- |
| `usage.quota_warning`            | `usage:rollup` quota check (Phase 29) | **lifecycle** | Workspace members |
| `support.ticket_update`          | a public staff reply (Phase 31)       | transactional | Workspace members |
| `support.ticket_raised_internal` | a ticket raised (Phase 31)            | transactional | Staff             |

### People and access (Phase 40.9)

Sent to the **one person** something happened to, with a line in their bell
menu as well (`src/services/people-notification.service.js`). All
transactional. None of them ever contains a password.

| Template key                      | Fired by                                                                         |   Category    | To                              |
| --------------------------------- | -------------------------------------------------------------------------------- | :-----------: | ------------------------------- |
| `staff.account_created`           | `inviteStaff` with a Login ID and temporary password                             | transactional | The new member of staff         |
| `member.account_created`          | `inviteMember` with a temporary password                                         | transactional | The new workspace member        |
| `account.access_changed`          | a role change, a change to their own permissions, or an edit to a role they hold | transactional | The person whose access changed |
| `account.disabled`                | `updateStaff` (disabled), `removeMember`                                         | transactional | The person turned off           |
| `account.enabled`                 | `updateStaff` (enabled again)                                                    | transactional | The person turned back on       |
| `account.password_reset_by_admin` | `resetStaffPassword`                                                             | transactional | The member of staff             |
| `account.two_factor_reset`        | `resetStaffTwoFactor`                                                            | transactional | The member of staff             |
| `account.login_id_changed`        | `updateStaff` (Login ID)                                                         | transactional | The member of staff             |
| `account.password_changed`        | `changeOwnPassword`, either side                                                 | transactional | Whoever changed it              |
| `account.locked`                  | the sign-in lockout, either side                                                 | transactional | The locked account              |
| `account.security_code`           | sign-in second step and step-up before 2FA changes (security phase); code in the body only, never the subject | transactional | The account itself              |
| `lead.assigned`                   | `createLead` / `updateLead` giving a lead to somebody else                       | transactional | The new owner                   |
| `support.ticket_assigned`         | `updateTicket` giving a ticket to somebody else                                  | transactional | The new assignee                |

Nothing is sent to the person who made the change about their own action
(taking a lead yourself, for instance), except `account.password_changed`,
which is a security notice.

**Who hears about business events** follows permissions since Phase 40.9: a
new lead goes to staff who hold `leads:read` (its email to whoever holds
`leads:update`, or the owner), a failed payment to `invoices:read`, and so on —
the same permission the linked page needs. See `audiencePermission` in
`notification.service.js`. `lead.acknowledged` is now sent to whoever filled in
the public form.

### Notifications

| Template key          | Fired by                              |   Category    | To                                           |
| --------------------- | ------------------------------------- | :-----------: | -------------------------------------------- |
| `notification.digest` | `notifications:digest` job (Phase 11) | **lifecycle** | Anyone with unread, undigested notifications |

The digest only ever contains items the recipient has **not already read** — see
`docs/events.md` for which events are batched rather than sent immediately.

One template above is **defined but not yet fired** — `account.activated`. It
exists so the copy can be written and reviewed before anything triggers it.

---

## 4. Idempotency

Anything that must not double-send passes an `idempotencyKey`. The column is
unique, so two concurrent callers cannot both win.

| Key shape                         | Why that shape                                                                        |
| --------------------------------- | ------------------------------------------------------------------------------------- |
| `receipt:<invoiceId>`             | One receipt per invoice, however often a webhook is redelivered                       |
| `dunning:<invoiceId>:<attempt>`   | Each escalation is a distinct message; collapsing them would silence steps 2–4        |
| `renewal:<subId>:<periodEnd>`     | Without the period, next month's reminder looks like a duplicate of this month's      |
| `win-back:<subId>`                | One, ever                                                                             |
| `welcome:<ownerId>`               | Re-running activation must not issue a second link that invalidates the one they hold |
| `contract-sent:<id>:<token tail>` | Re-sending issues a _new_ token, so it genuinely is a new email                       |

---

## 5. Retries

| Attempt | Delay      |
| ------- | ---------- |
| 1 → 2   | 1 minute   |
| 2 → 3   | 5 minutes  |
| 3 → 4   | 20 minutes |
| 4 → 5   | 1 hour     |
| 5 → 6   | 3 hours    |

Front-loaded because most transient provider failures clear in seconds, then
spaced out because one that has not cleared in an hour is usually configuration
rather than weather. Five attempts over roughly four hours, then it stays
`FAILED` for somebody to look at.

**Only transient failures are retried** — timeouts, connection resets, 429, 502,
503, 504. A rejected recipient address is retried zero times, because trying it
five more times changes nothing except the log.

The `emails:retry` job runs **every ten minutes**, not hourly: the schedule
starts at one minute, and an hourly sweep would make its first two steps
meaningless.

---

## 6. Unsubscribe

`GET /v1/emails/unsubscribe?email=…&category=…&token=…` — **no authentication**.

The person clicking is reading an email, probably on a phone, probably not
logged in, and may not have an account. Requiring a login to stop receiving mail
is how you get spam complaints instead of unsubscribes, and a complaint costs
the sending domain far more.

What replaces authentication is a **signed token**: an HMAC over
`email:category`. Stateless, unforgeable without the server secret, and not
enumerable — guessing a valid token means guessing the address too. It
deliberately never expires, because an unsubscribe link that has stopped working
is a complaint.

A forged token and a malformed link return the **same message**. Telling an
attacker "right address, wrong signature" confirms the address is on this
platform.

---

## 7. Templates

Stored in `EmailTemplate`, versioned. Saving creates version N+1 and deactivates
N; `EmailLog.templateVersion` records which one each message used, so "what
exactly did we send that customer in March" has an answer after somebody has
rewritten the template since.

**The code registry is the source of truth for which templates exist**; the
database holds edits. A template archived on the admin screen cannot stop a
password reset, and a template added in a release needs no manual insert per
environment.

Editing is **Super Admin only**. These go out over the company's name to every
customer, and a bad edit is visible to all of them before anyone notices.
Reading is open to any admin.

### The template language

Handlebars, with four helpers: `money`, `date`, `plural`, `eq`, and `safeUrl`.
All pure formatters — the moment a template can call something that reads the
database, "who may edit a template" becomes a security question.

`{{value}}` escapes; `{{{value}}}` does not. Prototype access is disabled, so a
template cannot reach `constructor` and out of the sandbox.

**URLs must go through `{{safeUrl x}}`.** Handlebars escapes for text content,
where neutralising `=` is right; in a URL it turns `?token=abc` into
`?token&#x3D;abc`, which a browser decodes but a plain-text conversion does not.
`safeUrl` also rejects anything that is not `http`, `https` or `mailto`, so a
`javascript:` URL in an admin-edited template renders as `#` rather than as
script.

### Layout

One table-based HTML shell wraps every body. Deliberately old-fashioned —
nested tables, inline styles, no `<style>` block, no flexbox. Email clients are
not browsers: Outlook renders with Word's engine and Gmail strips `<style>` in
some contexts, so a layout that is fine in every browser can arrive as an
unstyled column.

Not MJML: its value is generating that markup from a friendlier source, at the
cost of several megabytes and a second language for template authors. The
`EmailTemplate.mjmlSource` column stays in the schema for a future where that
trade looks different.

---

## 8. Known gaps

| Gap                                                          | Plan                                                                                                                                                         |
| ------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **Brevo rejects every send** — `401 unrecognised IP address` | The API key has IP restrictions. Add the sending IP at `app.brevo.com/security/authorised_ips`. Every email is generated correctly and fails at the provider |
| No open or bounce tracking                                   | `EmailLog` has `openedAt` and `bouncedAt` and nothing writes them. Needs a Brevo webhook endpoint — a small piece of Phase 11                                |
| Bounces do not auto-suppress                                 | Once the webhook exists, a hard bounce should write an `EmailSuppression` with `reason: 'bounced'`. The table and the source field are already shaped for it |
| No `List-Unsubscribe` header                                 | RFC 8058 one-click. Gmail and Yahoo now require it for bulk senders; worth adding before any volume                                                          |
| Attachments                                                  | Invoices link to a download rather than attaching a PDF. Attaching is a deliverability trade worth making deliberately                                       |
