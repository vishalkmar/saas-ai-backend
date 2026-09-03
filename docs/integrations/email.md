# Email channel

The agent reads a customer's support mailbox and answers what is in it.

## The shape

```
  every 2 minutes
        │
  IMAP: fetch unread ─────────────────────────────┐
        │                                          │
  may we reply?  ← headers, sender, volume         │  nothing sent,
        │  no ───────────────────────────────────▶ │  logged and left unread-adjacent
        │ yes
  claim the Message-ID ← a redelivery stops here
        │
  strip the quoted history
        │
  ask()  ← the Phase 18 agent: same retrieval, persona, guardrails
        │
  ┌─────┴──────┐
  autoSend?    no ──▶ draft, for a person to read
  yes
  │
  SMTP: reply, threaded via In-Reply-To + References
```

## The part that can cause real damage

**Two auto-responders that answer each other do not stop.** Overnight that is
tens of thousands of messages, a mail provider rate-limiting the customer, and
their domain on a blocklist that takes weeks to come off. It is caused by one
missing header check, and it cannot be undone.

So the whole decision is a pure function in `src/lib/email-loop-guard.js`, tested
exhaustively without a mailbox. A message is not answered when:

| Signal | Why |
| --- | --- |
| `Auto-Submitted` other than `no` | RFC 3834 — the sender says it is a machine. Our own replies set this. |
| `Precedence: bulk\|list\|junk\|auto_reply` | The older convention, still what most list software sets. |
| `X-Auto-Response-Suppress` names `All`, `AutoReply` or `OOF` | Microsoft's. Out-of-office replies carry it. |
| `List-Id`, `List-Unsubscribe`, `List-Post` | A mailing list. A reply goes to everybody on it. |
| `Return-Path: <>` | A bounce. It is deliberately empty so a failure cannot itself bounce. |
| `X-Failed-Recipients`, or an "Undeliverable" subject | Also a bounce. |
| `no-reply@`, `MAILER-DAEMON@`, `postmaster@`, … | Nobody reads it. |
| The sender is the mailbox itself | A forwarding rule looping mail back in — the fastest runaway there is. |

Matched on the **whole local part**, so `noreplyservices@agency.example` — a real
company — still gets an answer.

Then a second guard on volume, for the badly behaved responder that sets no
headers at all: **5 replies to one address per hour**, and **100 from the mailbox
per hour** as a circuit breaker. If the second trips, something is wrong that no
per-sender limit would catch.

And our own replies always carry `Auto-Submitted: auto-replied`,
`X-Auto-Response-Suppress: All` and `Precedence: auto_reply` — which is how the
*other* side's loop protection knows not to answer us.

## Other decisions

**Unread is the marker, not a stored UID.** Remembering the last UID breaks the
first time a mailbox is migrated or recreated — UIDs reset, and the connector
either replays everything or skips everything. The cost of using `\Seen` is that
a human reading the mailbox in their own client marks a message read and the
agent never sees it. That is arguably right — somebody dealt with it — and it is
a failure a customer can understand.

**Marked read only after parsing.** A message that cannot be parsed stays unread,
so the next poll tries again rather than silently dropping an enquiry.

**Connections are opened per poll, not held.** A pool of long-lived IMAP
connections keyed by customer means reconnect logic and a process that cannot
restart without dropping them all. Polling costs one handshake every two
minutes. Push (IMAP IDLE) is faster and worth revisiting when somebody needs
sub-minute replies — not before.

**Mailboxes are polled sequentially.** A burst of simultaneous connections from
one IP is what gets a mail provider to start rate-limiting, or blocking, an
address that was working fine.

**The quoted history is cut off before the agent sees it.** A reply carries the
whole previous conversation underneath it; sending that buries the question in a
thousand tokens of what the agent itself said last time, and retrieval then
matches the quote rather than the new sentence. Conservative — it cuts at the
markers mail clients actually produce, and returns the text whole if none is
found.

**The subject goes in front of a short body.** An email's subject often carries
the whole enquiry, with a two-word body underneath it.

**Threads are keyed on the root of `References`.** That root is stable for the
life of the thread; `In-Reply-To` changes with every reply and would split one
conversation into many.

**One `Re:`, never `Re: Re: Re:`** — a reliable sign to a recipient that they are
talking to something badly built.

**A `Message-ID` is claimed by a unique constraint**, not a read-then-write: two
overlapping polls would both pass a check and both answer.

## Drafts, and auto-send

`autoSend` is **off** until a customer turns it on. An agent answering support
mail in a company's voice, unsupervised, from the day it is connected is a
decision they should make after reading a few drafts — not one they discover
they made. It is its own endpoint rather than part of the credentials payload,
so it cannot ride along with a password change.

**An answer the agent could not give is drafted even with auto-send on.** On a
chat channel a fallback is a reply. In an inbox it is an email saying "I do not
know", which is worse than the enquiry sitting there for a person to pick up.

A draft keeps its threading headers with it, so an approved reply still lands
inside the original conversation. Editing before sending replaces the agent's
text, and the transcript then shows what was actually sent.

## Setting it up

1. **Get an app password.** Gmail and Outlook refuse a normal login password for
   IMAP and SMTP; both issue app-specific ones from account security settings.
2. **Fill in both halves.** They are separate servers: `imap.gmail.com:993` and
   `smtp.gmail.com:587` for Gmail. 993 is encrypted from the first byte; 143 and
   587 start plain and upgrade. Getting that backwards is the most common
   failure and gives a useless error.
3. **Connect.** Both halves are checked immediately — a customer who gets IMAP
   right and SMTP wrong would otherwise see "connected" and then silence.
4. **Read the drafts.** Leave auto-send off until a few look right.

## Endpoints

| Method | Path | What it does |
| --- | --- | --- |
| `POST` | `/v1/tenant/integrations` | Connect, `type: "EMAIL"` (Owner-only) |
| `GET` | `/v1/tenant/email/status` | Connection, auto-send, drafts waiting |
| `PATCH` | `/v1/tenant/email/settings` | Auto-send, mailbox, rate limits (Owner-only) |
| `GET` | `/v1/tenant/email/drafts` | Replies waiting for review |
| `POST` | `/v1/tenant/email/drafts/:id/send` | Approve, optionally edited |
| `POST` | `/v1/tenant/email/poll` | Read now (Owner-only) |

The scheduled job is `email:poll`, every two minutes, on whichever deployment
has `SCHEDULER_ENABLED`.

## What this is not

- **Attachments.** An inbound attachment is noted and not read; a reply never
  carries one.
- **HTML replies.** Plain text, which threads and renders everywhere.
- **Multiple mailboxes.** One per workspace, one agent behind it.
- **Push.** Polling every two minutes, not IMAP IDLE.
- **Outbound campaigns.** This answers mail; it does not start conversations.

## Files

| File | What it is |
| --- | --- |
| `src/lib/email-loop-guard.js` | Whether to reply at all — pure, and the important one |
| `src/lib/mailbox.js` | IMAP and SMTP; nothing here knows what an agent is |
| `src/services/email-channel.service.js` | Poll → guard → agent → send or draft |
| `frontend/src/components/EmailChannelCard.jsx` | Setup and the review queue |
