# Phase 31 — Support ticket system

Customers raise tickets; support works them against an SLA. The customer-facing policy is
[`docs/support-sla.md`](../support-sla.md); this is what was decided while building it.

## What shipped

| Module                | Where                                                                                                                                                           |
| --------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 31.01 Ticket CRUD     | `POST/GET /v1/tickets`, `GET /v1/tickets/:id` (spec §6 paths); `services/support.service.js`                                                                    |
| 31.02 Threading       | `POST /v1/tickets/:id/reply`, `POST /v1/admin/tickets/:id/reply` (public or internal note)                                                                      |
| 31.03 SLA timers      | `config/support-sla.js`; `support:sla` job every 5 minutes                                                                                                      |
| 31.04 Admin queue     | `GET /v1/admin/tickets`, `frontend/src/pages/admin/TicketQueue.jsx`, `TicketDetail.jsx`                                                                         |
| 31.05 Raise + history | `frontend/src/pages/tenant/SupportPage.jsx`, `TicketPage.jsx`                                                                                                   |
| 31.06 Notifications   | `support.ticket_raised` (staff, in-app + email), `support.ticket_updated` (customer, in-app + email), `support.ticket_customer_replied`, `support.sla_breached` |
| 31.07 Assignment      | `PATCH /v1/admin/tickets/:id { assignedToId }`, support agents and super admins only, audited                                                                   |
| 31.08 Lifecycle tests | `tests/integration/support.test.js`, `tests/unit/support-sla.test.js`, `frontend/tests/support-pages.test.jsx`                                                  |
| 31.09 SLA policy doc  | `docs/support-sla.md` — a test fails if its table and the code disagree                                                                                         |

Migration `20261116120000_phase31_support_sla` adds the two deadlines, the pause and the tier.

## Decisions

**Two clocks, one sort key.** First response and resolution are separate promises with separate
deadlines; `slaDueAt` is whichever is running now, so the queue sorts on one indexed column and a
paused or finished ticket (NULL) sinks to the bottom on its own.

**Waiting on the customer stops the resolution clock and moves its deadline back.** A ticket must not
breach because the answer it needed took a week. First response is not paused — by the time staff
ask a question, they have responded.

**An internal note is not a response.** It does not satisfy the first-response clock and sends
nothing. Tenant-facing functions never fetch notes at all, rather than filtering them out later.

**`CLOSED` is terminal; `RESOLVED` is not.** A reply reopens a resolved ticket (keeping its original
deadline — it was not resolved); a closed one needs a new ticket. Resolved tickets close themselves
after 7 days.

**The tier is fixed when the ticket is raised.** A plan change later does not rewrite a promise.

**Calendar hours, not business hours.** The simpler promise to keep and to check; URGENT does not
wait for Monday. One function changes if that ever moves.

**Every workspace member sees the workspace's tickets.** A history only one person can read is lost
when they leave. Sales and Finance can read the staff queue; only Support and Super Admin can work it.

## Found along the way

- **The notifications digest flake, finally explained.** Notification `createdAt` is stamped by the
  database clock, the digest compared it with the app clock, and the local Postgres container runs
  ~5 ms ahead. A notification created just before a digest run looked like it came after it. Fixed
  with a one-minute tolerance; in production the skew against a managed database could have been
  larger and delayed real digests by a cycle. 5/5 runs green afterwards.
- The HTTP isolation sweep (Phase 30) refused to pass until it knew how to attack the new
  `/v1/tickets/:id` routes — exactly what it was built to do. Now 54 routes.

## Tests

Backend 1,424, frontend 247.
