# Support SLA

What a customer can expect when they raise a support ticket, by plan tier and priority. Phase 31.
The numbers are defined once, in `src/config/support-sla.js`; a test fails if this table and the
code disagree.

## Targets

| Tier     | Priority | First response | Resolution |
| -------- | -------- | -------------- | ---------- |
| standard | URGENT   | 4 h            | 24 h       |
| standard | HIGH     | 8 h            | 72 h       |
| standard | NORMAL   | 24 h           | 120 h      |
| standard | LOW      | 48 h           | 240 h      |
| priority | URGENT   | 1 h            | 8 h        |
| priority | HIGH     | 4 h            | 24 h       |
| priority | NORMAL   | 8 h            | 72 h       |
| priority | LOW      | 24 h           | 120 h      |

- **Tier** — `priority` for plans with the **Priority support** feature (`priority_support`),
  `standard` otherwise. Recorded on the ticket when it is raised: changing plan later does not change
  a promise already made.
- **Priority** — chosen by the customer when raising the ticket; support staff may change it. A
  change re-sets the deadlines as if the ticket had been raised at the new priority, keeping any
  time already added for waiting on the customer.

| Priority | Meant for                                                                  |
| -------- | -------------------------------------------------------------------------- |
| URGENT   | The agent is down or wrong for your customers right now, on a live channel |
| HIGH     | A feature you rely on is broken and there is no workaround                 |
| NORMAL   | Something is wrong but you can work around it, or a question               |
| LOW      | A request, or something that can wait                                      |

## How the clocks run

- **Hours are elapsed hours, around the clock** — not business hours. An URGENT ticket on a Saturday
  is due on Saturday.
- **First response** runs from the ticket being raised to the first **public** reply from support.
  An internal note between staff is not a response — the customer cannot see it.
- **Resolution** runs from the ticket being raised to support marking it resolved.
- **Waiting on you.** When support asks a question and sets the ticket to _Waiting on you_, the
  resolution clock stops. When you reply, it restarts and the deadline moves back by however long the
  ticket waited. A ticket does not breach because the answer it needed took a week to arrive.
- **Reopening.** Replying to a resolved ticket reopens it. The original resolution deadline stands —
  it was not, after all, resolved.
- **Closing.** A resolved ticket closes automatically after **7 days** without a reply, or when you
  close it yourself. A closed ticket cannot be reopened; raise a new one and mention the old number.

## What support sees

The queue is ordered by whichever deadline is running, soonest first, so breached tickets are at the
top. Each ticket shows **on track**, **at risk** (in the last quarter of its window), **breached** or
**paused**. A breach is announced to the team once per ticket per clock (`support.sla_breached`),
checked every five minutes.

## Notifications

| When                          | Who hears               | How                                                 |
| ----------------------------- | ----------------------- | --------------------------------------------------- |
| A ticket is raised            | Support staff           | In-app and email (`support.ticket_raised_internal`) |
| Support replies publicly      | The workspace's members | In-app and email (`support.ticket_update`)          |
| A customer replies or reopens | Support staff           | In-app                                              |
| A deadline passes             | Support staff           | In-app, critical                                    |

Notification preferences (Phase 11) apply: a member who has turned an event off does not get it.

## Not in this version

- Attachments on tickets (the column exists; there is no upload route yet).
- Business-hours calendars and holidays.
- Customer satisfaction ratings on closed tickets.
