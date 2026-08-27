# Phase 12 — Customer Dashboard: Shell, Navigation & Tenant Settings

**Goal:** the product a paying customer actually opens every day — a shell they
can navigate, an overview that tells them whether their agent is working, their
own company details, and their team.
**Status:** complete. All 10 modules.
**Date:** 2026-08-27

---

## What was built

### Backend — `/v1/tenant`, and only ever the caller's own workspace

`req.auth.tenantId` is the sole source of the workspace on every route here. No
route takes a tenant id from the client, because a route that did would be a
route that lets one customer read or edit another. The isolation layer would
still catch it — but a second lock on a door is cheaper than the incident.

| Route                             | Who        | What                                    |
| --------------------------------- | ---------- | --------------------------------------- |
| `GET /me`                         | any member | identity + plan + entitlements + usage  |
| `GET /overview`                   | any member | counts, quota bars, what needs doing    |
| `GET /search`                     | any member | agents, data sources, conversations     |
| `PATCH /profile`                  | Owner      | company details (these reach invoices)  |
| `PATCH /branding`                 | Owner      | logo and colour, gated on the plan flag |
| `GET /team`                       | any member | members + seat count                    |
| `POST /team`                      | Owner      | invite                                  |
| `PATCH /team/:id/role`            | Owner      | change role                             |
| `POST /team/:id/resend-invite`    | Owner      | burn old tokens, send a fresh link      |
| `DELETE /team/:id`                | Owner      | soft delete + revoke sessions           |

**Reading is open to every member, writing is Owner-only.** A Developer who
cannot see the workspace name has a broken product; a Developer who can change
what prints on the company's invoices has a governance problem.

### One request for identity, plan, entitlements and usage

`GET /me` returns all four together. Usage travels *with* the quotas rather than
being fetched separately, so "3 of 5 agents" is one fact from one moment. Two
requests can disagree, and a progress bar reading 6 of 5 is what that looks
like.

It also means the shell renders its plan locks on the first paint instead of
flashing paid features and then hiding them.

### Role and plan are two different questions

`PATCH /branding` is checked twice, deliberately:

- `requireTenantRole('OWNER')` — **may this person** edit branding → `403`
- `assertFeature(tenantId, 'custom_branding')` — **does this workspace have it**
  → `402`

Collapsing them into one check would tell an Owner on a Starter plan that they
lack permission, when what they lack is the feature. The status codes carry the
difference: `403` is "not you", `402` is "not yet".

### Gating in the UI is a courtesy; the server is the boundary

`FeatureGate` and `FeatureLock` read the same flags the API returns, and every
gated write is checked again server-side. Trusting the UI and skipping the
server check is the same mistake as trusting client-side validation, with the
same consequence: anybody with `curl` has the feature.

Unknown flags resolve to `false`, not `true` — a typo in a flag name should hide
a feature rather than reveal one.

### Locked, not hidden

A feature the plan does not include still appears in the sidebar, with an
"Upgrade" marker. Hiding it means the customer never discovers the reason to
upgrade, and support ends up fielding "does this product do X" about something
printed on the pricing page.

While the plan is still loading, **neither** state renders. Showing the feature
and then removing it looks broken; showing "upgrade to unlock" to somebody who
already pays for it is worse.

### The breadcrumb is derived, not maintained

`resolveCrumbs` reads the same `adminNav` / `tenantNav` the sidebar reads, so
the two cannot disagree. Longest matching prefix wins, on a segment boundary —
`/admin/leads/lead_1` resolves to Leads, and `/app/teamwork` does not resolve to
Team. A detail route gets a "Details" crumb rather than the raw id, because
`lead_1` tells the reader nothing the page does not already show them better.

Hidden entirely on the console root: a breadcrumb reading only "Dashboard" on
the dashboard is a row of chrome that says nothing.

### Search is a command palette, not a results page

`⌘K` / `Ctrl+K`, arrows to move, Enter to go. Results come back as **one flat
ranked list** rather than grouped by type. Grouping is the obvious shape and the
wrong one here: it makes the reader pick a category before they can pick a
result, when the whole point is that they already know what they want.

Minimum two characters — one character matches almost everything and scans the
table to prove it. A short query returns `200` with `tooShort: true`, not a
`400`: the palette fires on every keystroke, and "keep typing" is not an error.

### Zeros that are honest about being zeros

Conversations and messages are genuinely `0` until Phase 20 fills them. The
overview says which phase owns each figure, so a zero reads as "not yet" rather
than as a broken query. The person most confused by an unexplained zero is the
customer.

### Seats are counted at the write

The check lives in `inviteMember`, counting live rows — not on the screen.
Checking it only in the UI means two Owners inviting at once both see a free
seat and both succeed. It is not a transaction either, but it narrows the window
to microseconds, and one seat over is a billing conversation rather than a
security one.

### Team changes that revoke sessions

Removing a member and downgrading a role both revoke sessions immediately —
otherwise the person keeps the access they just lost until their token expires.
The UI confirms before removal for the same reason: there is no undo, and the
person is signed out mid-sentence.

`changeRole` refuses to remove the last Owner. A workspace with no Owner is one
nobody can pay for or administer.

---

## Bug found and fixed while testing

**Workspace search treated `%` and `_` as wildcards.** Prisma's `contains` is
parameterised — there was no injection — but it builds
`ILIKE '%' || $1 || '%'` and does not escape pattern characters inside `$1`. So
a search for `%` returned every record in the workspace, and `a_c` matched
"abc". Both wrong in the same quiet way: the results did not correspond to what
the customer typed. Fixed with `escapeLike`, covered by a test that searches for
`%%` and expects nothing.

---

## Decisions worth remembering

| Decision                                          | Why                                                                    |
| ------------------------------------------------- | ---------------------------------------------------------------------- |
| `req.auth.tenantId` is the only workspace source  | A route taking an id from the client is a cross-tenant read waiting     |
| Identity, plan, usage and quotas in one response  | Two requests can disagree; "6 of 5" is what that looks like             |
| `402` for a missing feature, `403` for a role     | "Not yet" and "not you" are different answers                          |
| Unknown feature flag ⇒ `false`                    | A typo should hide a feature, never reveal one                          |
| Nothing renders while the plan is loading         | Flashing a paid feature, or an upgrade nag at a payer, both read as bugs |
| Breadcrumb derived from the nav config            | A hand-kept trail goes stale and then points somewhere the reader isn't |
| Flat ranked search results, not grouped           | Grouping makes you pick a category before a result                      |
| Short query ⇒ `200 tooShort`, not `400`           | The palette fires per keystroke; "keep typing" is not an error          |
| LIKE metacharacters escaped                       | `%` otherwise matches the entire workspace                              |
| Seat limit enforced at the write                  | Two simultaneous invites both pass a screen-side check                  |
| Invite sends a set-password link, never a password | Nobody, including us, should ever hold it                              |
| Removal and downgrade revoke sessions             | Otherwise access outlives the decision to remove it                     |
| Slug and status absent from the profile allowlist | The customer does not get to rename their own tenancy or reactivate it  |
| `brandColor` restricted to `^#[0-9a-fA-F]{6}$`    | It is interpolated into widget CSS on the customer's own site           |

---

## Tests

- `backend/tests/integration/tenant-workspace.test.js` — 20 tests. The full
  journey (login → shell → overview → search → team → settings), plus the
  boundaries: another workspace's token, an Editor writing, a smuggled `slug`,
  the plan flag, the seat limit, the last Owner, and search at its edges.
- `frontend/tests/console-shell.test.jsx` — 11 tests. Every nav item renders and
  points where the config says, the active link, the mobile drawer, the plan
  lock in all three states, the breadcrumb, and search present for tenants but
  not for admins.
- `frontend/tests/breadcrumbs.test.js` — 8 tests for the resolver, including the
  prefix trap (`/app/teamwork`) and the deepest-match rule.

Frontend: 29 tests passing, 0 lint errors, production build clean.

---

## Follow-ups

- **Conversations and messages are structurally zero** until Phase 20 makes
  agents answer. The queries are real and scoped; there is nothing to count yet.
- **Search does not rank.** Results arrive agents-then-sources-then-conversations
  with a `take` of 5 each. Fine at current volumes; a workspace with hundreds of
  documents will want relevance ordering.
- **No avatar upload** on the team screen — `avatarUrl` is read but nothing
  writes it. Waits on Cloudinary (Phase 13).
- **Admin-side global search** is a separate feature with different scoping, and
  is deliberately not this. The palette renders only in the tenant realm.
- **`COMPANY_GSTIN` / `COMPANY_STATE_CODE` are still blank**, so invoices print
  PROFORMA. A customer can now fill in *their* GSTIN from Settings; ours is
  still needed.
- **Brevo still rejects every send** (`401 unrecognised IP address`), so team
  invitations are generated correctly and fail at the provider. Authorise the
  sending IP at `app.brevo.com/security/authorised_ips`.
