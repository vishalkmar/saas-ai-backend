# Phase 10 — Email Notification System

**Goal:** one path for every email, editable copy, a record of what was sent, and
a way for people to opt out of what they are allowed to opt out of.
**Status:** complete. All 12 modules.
**Date:** 2026-08-08

---

## What was built

Full reference in `docs/emails.md`. The decisions worth repeating:

### One pipeline instead of six

Before this phase, six services each built their own HTML and called the mailer
directly. Four of them had their own copy of the same `shell()` function. That
meant four subtly different layouts, no record of what was sent, no retry, and
no way for anyone to opt out of anything.

Now everything goes through `sendTemplatedEmail`: resolve the template → render
→ check suppression → **write the log row** → send → schedule a retry if it
failed transiently. The seventeen call sites became thin adapters that work out
who the message goes to and what variables it needs — which is the part worth
having a name for.

### The log row is written before the send

Always, whether the send succeeds, fails, or the process dies mid-request.
"We have no record of that email" is the worst possible answer to a customer
asking whether we sent one, and logging-after-success produces exactly that for
the cases that matter most.

### Transactional mail is never suppressible

The check lives inside `isSuppressed`, not at the call sites, so no future
caller can get it wrong. Somebody who unsubscribes from everything still gets
their invoice and can still reset their password — locking yourself out of your
own account by clicking unsubscribe is not a thing this system permits.

The category comes from the **code registry**, never from the database row.
It decides who may opt out, and reclassifying marketing as transactional by
editing a template is precisely the abuse the split exists to prevent.

### Unsubscribe needs no login

The person clicking is reading an email, probably on a phone, probably not
logged in, and may not have an account. Requiring a login to stop receiving mail
is how you get spam complaints instead of unsubscribes — and a complaint costs
the sending domain far more.

An HMAC over `email:category` replaces authentication: unforgeable without the
server secret, not enumerable, and deliberately never expiring. A forged token
returns the **same message** as a malformed link, because "right address, wrong
signature" confirms the address is on this platform.

### Templates are versioned, and the code is the fallback

Saving creates version N+1 and deactivates N; `EmailLog.templateVersion` records
which one each message used. A template archived on the admin screen cannot stop
a password reset, and a template added in a release needs no manual insert per
environment.

Editing is Super Admin only. These go out over the company's name to every
customer, and a bad edit is visible to all of them before anyone notices.

### The preview is a sandboxed iframe

A template body is HTML an admin typed. `dangerouslySetInnerHTML` would run it
inside the console with the logged-in session — one Super Admin pasting
something they were sent, and the whole admin surface is compromised. A
`sandbox=""` iframe renders it the way an email client does: markup and styles,
nothing executable. It is also a truer preview for it.

---

## Verified

```
backend   npx eslint .   → clean
backend   npx vitest run → 439 passed (16 files; 43 new)
frontend  lint clean · 10 tests · build ✓
```

Live, against the real database:

```
registry       22 templates — 18 transactional, 3 lifecycle, 1 marketing
compile        22 of 22, 0 broken
preview        renders through the real sender; no unresolved {{variables}}
escaping       <script> → &lt;script&gt;
               {{constructor.name}} → "" (prototype access refused)
               javascript:alert(1) → #
links          ?token=ABC-123_xyz survives into BOTH html and text
unsubscribe    verifies for the right pair, refuses a wrong category or address
seed           22 stored, re-running creates 0
scheduler      emails:retry  */10 * * * *  (13 jobs total)
```

---

## A real bug, found by a test that could not read its own link

Handlebars escapes for **text** content, where neutralising `=` is right. In a
URL it turns `?token=abc` into `?token&#x3D;abc`.

A browser decodes that back when parsing the attribute, so the HTML link works —
which is why it survived every manual look at the output. But `htmlToText` did
not decode numeric character references, so **the plain-text part of every email
carried a link that does not work.** Password resets, contract signing,
invoice payment: all of them.

Found because the password-reset test regexed the rendered email for its own
token and got nothing.

The fix is a `safeUrl` helper that escapes for attribute context only, plus
numeric-entity decoding in `htmlToText`. While writing it, a second gap became
obvious and was closed in the same place: **nothing was checking the URL
scheme**, so `javascript:alert(1)` in an admin-edited template would have gone
out as a live `href`. Only `http`, `https` and `mailto` render now; anything
else becomes `#`, which is visibly broken rather than quietly dangerous.

---

## Two things the migration broke, and what they were really telling us

**Tests that read `sentMailbox.at(-1)`.** Internal notices became one send per
recipient rather than one to a shared `to` list — a genuine improvement, since a
single message with five people in `to` exposes the internal distribution list
in every copy and collapses five deliveries into one log row. Those sends are
fire-and-forget, so five of them started landing _after_ the mailbox was cleared
and one of them was last. The tests were asserting on an ordering they never
controlled; they now find the email by its tag.

**A short-circuit that looked equivalent.** `deliver()` checked
`isMailConfigured()` before calling the mailer. The mailer's own test branch —
which records to `sentMailbox` instead of hitting the network — sits _before_ its
configuration check, so short-circuiting ahead of it meant no email in the entire
suite ever reached the mailbox. Twenty tests broke at once. One module owns the
question of what "sending" means; this one asks it rather than guessing.

---

## Deliberate decisions

| Decision                                              | Why                                                                                                                                    |
| ----------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| Handlebars, not string replacement                    | Templates are admin-edited and rendered with customer data. Hand-rolled substitution means hand-rolled escaping                        |
| Prototype access disabled                             | The classic Handlebars sandbox escape — `{{constructor.name}}` reaches out of a plain object                                           |
| No MJML                                               | Several megabytes and a second language, to generate markup one hand-written layout already produces. `mjmlSource` stays in the schema |
| One table-based layout, no `<style>` block            | Outlook renders with Word's engine; Gmail strips `<style>`. A layout fine in every browser can arrive unstyled                         |
| URLs via `{{safeUrl x}}`                              | Default escaping breaks query strings in the text part, and nothing was blocking `javascript:`                                         |
| Category from code, not the database row              | An admin must not be able to reclassify marketing as transactional                                                                     |
| Log row written before the send                       | "No record" is the worst answer to "did you email me"                                                                                  |
| Idempotency key on anything that must not double-send | A redelivered webhook must not send a second receipt                                                                                   |
| Dunning attempt is _in_ the key                       | Each escalation is a distinct message; one key would silence steps 2–4                                                                 |
| Retry only transient failures                         | Retrying a rejected address five times changes nothing except the log                                                                  |
| Retry sweep every 10 minutes                          | The backoff starts at 1 minute; an hourly sweep makes its first two steps meaningless                                                  |
| Unsubscribe is a GET with no auth                     | It is clicked from a mail client by somebody not logged in. A login wall produces spam complaints                                      |
| Forged and malformed tokens get the same message      | Otherwise the endpoint confirms which addresses exist                                                                                  |
| Preview in a `sandbox=""` iframe                      | The body is HTML an admin typed; inline rendering executes it with the console's session                                               |
| One send per internal recipient                       | A shared `to` exposes the distribution list and collapses five deliveries into one log row                                             |

---

## Follow-ups

- **Brevo still rejects every send** — `401 unrecognised IP address`, outstanding
  since Phase 3. The key has IP restrictions; add the sending IP at
  `app.brevo.com/security/authorised_ips`. Every email is generated correctly
  and fails at the provider. `providerConfigured` on the admin screen surfaces
  this rather than hiding it.
- **No open or bounce tracking.** `EmailLog.openedAt` and `bouncedAt` exist and
  nothing writes them. Needs a Brevo webhook endpoint — a small piece of
  Phase 11, which owns notifications generally.
- **Bounces should auto-suppress.** Once that webhook exists, a hard bounce
  writes an `EmailSuppression` with `reason: 'bounced'`. The table and its
  `source` column are already shaped for it.
- **`List-Unsubscribe` header (RFC 8058).** Gmail and Yahoo now require one-click
  unsubscribe for bulk senders. Worth adding before any volume.
- **Four templates are defined but not yet fired** — `account.activated`,
  `lead.acknowledged`, `usage.quota_warning` (Phase 29) and
  `support.ticket_update` (Phase 31). They exist so the copy can be written and
  reviewed before the phase that triggers them lands.
