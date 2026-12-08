# Phase 40 — Access control (IAM) for both consoles

Requested 2026-12-07: AWS-IAM-style access control. The Super Admin manages roles built from
fine-grained permissions (read / write / manage per screen), creates staff who sign in with a
**Login ID + password**, and decides exactly what each person may do. Then the same for
customers: a workspace Owner builds roles for their own team.

Nothing here is a demo or a stub. Each phase ships complete and tested before the next starts.

## Phases

| Phase | Scope | Status |
|---|---|---|
| 40.1 | Admin permission catalogue; every admin route checks a permission instead of a role; access read fresh per request | **Done** |
| 40.2 | Roles editor (Super Admin): create/edit/clone/delete custom roles with a permission matrix; system roles read-only; audit of every change | **Done** |
| 40.3 | Staff accounts: Super Admin creates staff with a Login ID and a temporary password; forced change on first sign-in; disable/enable, reset password, lockout after failed attempts; sessions list and "sign out everywhere" | **Done** |
| 40.4 | More than one role per person (moved from 40.3); console polish and hardening: route-level page guards, "effective access" view per person, permission-aware buttons on every admin screen, optional authenticator-app 2FA | **Done** |
| 40.5 | Customer side: tenant permission catalogue (agents, training, bots, inbox, integrations, API keys, billing, team, reports) and permission checks on every tenant route | **Done** |
| 40.6 | Customer team management: Owner creates custom roles, invites members, assigns roles, sees who can do what | **Done** |
| 40.7 | Per-person permissions for staff: add or take away single permissions for one person without changing their role | **Done** |
| 40.8 | One add-person form on both sides (name, phone, email, Login ID, role or a new role by name, password); a Permissions action on every row; per-member permissions and temporary passwords for workspaces | **Done** |
| 40.9 | Emails and bell notifications for every account and access step; business events reach people by permission; email layout polish; sidebar polish | **Done** |

## 40.1 — what was built

**The catalogue** — `backend/src/config/admin-access.js`. Every admin action is one permission,
`resource:action` (for example `leads:create`, `customers:impersonate`, `invoices:refund`). 16
resources, 57 permissions, each with a label and a level (`read`, `write`, `manage`). It is the
single source of truth: the `permissions` table is synced from it at boot
(`syncAdminCatalogue`), and a permission not in the file grants nothing.

**Built-in roles** are permission bundles defined in the same file. Super Admin is `*`
(everything, including permissions added later). Finance Admin, Support Agent and Sales grant
exactly what their old `requireAdminRole` guards allowed — `tests/integration/admin-permissions.test.js`
checks every admin route against every role (257 cases).

**Enforcement** — `requireAdminPermission(...keys)` in `authorize.middleware.js` replaces
`requireAdminRole` on all 13 admin routers. Access is loaded from the database on each request
(memoised for the request), so a role change or a disabled account takes effect on the next
request rather than when the 15-minute token expires. A disabled account gets 401 (signed out);
a missing permission gets 403 with `details.missing`.

Also moved onto permissions: impersonation (`customers:impersonate`), subscription money moves
(`subscriptions:cancel`, `subscriptions:issue_credits`), the console home's sections, and running
any scheduled job by hand (`system:run_jobs` — previously open to any admin; now Super Admin only).

**Custom roles** already resolve: an admin whose `customRoleId` is set gets exactly that role's
permissions (40.2 adds the screens to make them).

**The console** receives `permissions` with sign-in, refresh and `/v1/auth/me`. The sidebar shows
only the screens a person can open (`useCan`, `visibleNav` in `frontend/src/lib/permissions.js`);
Email Templates and Notification Center enable editing by permission instead of by role.

## 40.2 — what was built

**API** (`/v1/admin/console/roles`, `roles:read` to look, `roles:manage` to change):

- `GET /roles` lists the four built-in roles (id = key, e.g. `sales`) and every custom role, with `memberCount`.
- `GET /roles/catalogue` returns the permission catalogue grouped by screen, with labels and a risk level (read / write / manage).
- `GET /roles/:id` returns one role with who holds it.
- `POST`, `PATCH` and `DELETE /roles/:id` create, edit and delete custom roles. Every change is audited as `role.created`, `role.updated` (before and after) or `role.deleted`.

**Rules** (`admin-role.service.js`, `staff.service.js`):

- **Nobody grants what they do not hold.** Putting a permission into a role, or assigning a role to someone, requires the actor to hold every permission involved; otherwise the API answers 403 with `details.beyond`. Removing a permission is always allowed.
- **Nobody changes someone with more access than themselves.** Staff with wider access than the actor cannot be modified.
- **Built-in roles are read-only** (409). They are defined in code; to change one, clone it.
- **A custom role cannot be deleted while anyone holds it** (409 with `details.holders`).
- **A staff member holds a built-in role or one custom role.** A custom role replaces the built-in one, except for Super Admin. Changing someone's role signs them out.

**Console:**

- *Roles & Permissions* (`/admin/roles`) lists every role.
- The role editor (`/admin/roles/new`, `/admin/roles/:id`, and `?from=<id>` to clone) shows a matrix: one row per screen and a column each for Read, Write and Manage, with select-all for a row or a column. Manage permissions are marked high risk. Permissions the editor does not hold are greyed out. The page also lists who holds the role.
- *Staff* has role menus that list built-in and custom roles, and its buttons follow `staff:create` and `staff:update`.

**Tests:**

- Backend: `tests/integration/admin-roles.test.js` (15).
- Frontend: `tests/admin-roles.test.jsx` (8) and the staff cases in `tests/admin-console-pages.test.jsx`.

## 40.3 — what was built

**Data.** These columns are new on `admin_staff` (migration `20261207120000_phase40_staff_credentials`):

| Column | Purpose |
| --- | --- |
| `login_id` | Unique and case-insensitive. A Login ID never contains `@`, so it cannot be mistaken for an email. |
| `must_change_password` | Set while the account is on a temporary password. |
| `password_changed_at` | When the password was last changed. |
| `failed_login_count` | Wrong passwords against the account. |
| `locked_until` | When the account unlocks after a lockout. |

**Sign-in** (`POST /v1/auth/admin/login`):

- Accepts `{ login, password }`, where `login` is a Login ID or email. The old `{ email, password }` body still works.
- Two lockouts apply:
  - The per-name counter in Redis/memory, which also covers names that do not exist.
  - The per-account counter. It locks the account for `LOGIN_LOCKOUT_MIN` after `LOGIN_MAX_ATTEMPTS` wrong passwords, records `staff.locked`, and survives restarts.
- A locked account is refused even with the right password, and the message is the same as for a locked unknown name.

**Temporary passwords:**

- How one is issued:
  - `POST /admin/console/staff` with `setup: 'password'` and a `loginId` creates an ACTIVE account. The response carries `temporaryPassword` once, with `Cache-Control: no-store`.
  - `POST /staff/:id/reset-password` issues a new one, signs the person out everywhere, and lifts any lockout.
- Generated passwords are 4×4 characters from an alphabet without look-alike characters (about 92 bits). An admin may supply their own (12+ characters).
- While `mustChangePassword` is set, every admin route answers 403 `PASSWORD_CHANGE_REQUIRED` (enforced in `adminAccessOf`). Only `/me` and `POST /v1/auth/password` work.

**Changing your own password** (`POST /v1/auth/password`, both realms):

- Needs the current password, and the new one must differ from it.
- Clears the flag and any lockout, and signs out every other session.
- Impersonators are refused.
- A reset link (`confirmPasswordReset`) also clears the flag and any lockout.

**Admin actions** (each audited):

| Endpoint | Permission | Audit action |
| --- | --- | --- |
| `POST /staff/:id/unlock` | `staff:reset_password` | `staff.unlocked` |
| `GET /staff/:id/sessions` | `staff:sessions` | — |
| `DELETE /staff/:id/sessions[/:sessionId]` | `staff:sessions` | `staff.signed_out_everywhere` / `staff.session_revoked` |
| `PATCH /staff/:id { loginId }` | `staff:update` | `staff.login_id_changed` |

None of these work on your own account. You can only use them on someone whose access is within yours (403 `beyond`), so `staff:reset_password` cannot be used to reach a Super Admin.

**New permissions:** `staff:reset_password` and `staff:sessions`. Both are Super Admin only by default and can be given to a custom role.

**Console:**

- The admin sign-in field is now "Login ID or email".
- `/admin/change-password` sits outside the console layout. The route guard sends any page there while `mustChangePassword` is set. The key icon in the header opens it at any time.
- Staff:
  - "Add staff" offers Login ID + temporary password (the default) or an email invitation. The Login ID is suggested from the name.
  - After creating an account, a one-time dialog shows the sign-in details with a copy button.
  - Badges mark `locked` accounts and those on a `temporary password`.
  - The "Sign-in" dialog on each row:
    - edits the Login ID;
    - resets the password, or unlocks;
    - lists sessions, with End or Sign out everywhere.

**Tests:**

- Backend: `tests/integration/staff-credentials.test.js` (17).
- Frontend: `tests/change-password.test.jsx` (5) and the staff cases in `tests/admin-console-pages.test.jsx`.
- The internal-links test now also counts top-level `admin/…` routes.

## 40.4 — what was built

**Several roles per person.**

- New table `admin_staff_roles` (staff × role). A role may be built-in or custom.
- Migration `20261207140000_phase40_staff_roles` copies the old `custom_role_id` links into it, then drops the column.
- What a person holds:
  - Super Admin, or no rows in the table → the built-in role in `admin_staff.role`.
  - Otherwise → the attached roles.
- Permissions are the union of the roles held.
- Rules:
  - Super Admin is never combined with another role.
  - At most 10 roles per person.
  - You cannot give a role set that holds permissions you do not have (403, `details.beyond`).
- Changing someone's roles signs them out of every session.
- API: `POST /staff` and `PATCH /staff/:id` take `roles: [...]`. Built-in roles are named by key (`sales`); custom roles by id. The old `role` / `customRoleId` fields still work.
- A role's member count, and the block on deleting a role, count everyone who holds it.

**Effective access.** `GET /staff/:id` (`staff:read`) returns the person plus `access`:

- the roles they hold;
- every permission, with the roles that grant it (`via`);
- the full catalogue grouped by screen, with allowed and not-allowed marked.

The console page `/admin/staff/:id` shows this as a table ("Granted by"). It also has a role picker with checkboxes, and the sign-in dialog.

**Page guards and buttons.**

- Every console page checks the permission of its menu entry. Without it, the page shows "You do not have access to this page" instead of loading and failing.
- Action buttons are hidden when the permission is missing, on these screens:
  - plans: new plan, pricing, feature toggles;
  - customers: activate, suspend, export, offboard;
  - leads: export, moving cards, convert, notes;
  - contracts: send, cancel;
  - tickets: reply, fields;
  - invoices: export;
  - system: running jobs.

**Two-step sign-in (optional, per person)** with an authenticator app (TOTP, RFC 6238, written in `src/lib/totp.js`).

- Set up at `/admin/account`:
  1. Enter your password.
  2. Scan the QR code. The SVG is drawn by the server with the `qrcode` package.
  3. Type one code. Only now does it switch on.
  4. Ten recovery codes are shown once.
- Storage: the secret is encrypted (`field-crypto`); recovery codes are stored as hashes.
- Each code works once. The last used time step is stored, and a conditional write stops two requests racing with the same code.
- Sign-in with 2FA on:
  - The password returns `{ requiresTwoFactor, challenge }`. This is a 5-minute JWT signed with a key derived for this one purpose, so it can never pass as an access token.
  - `POST /auth/admin/login/2fa { challenge, code }` gives the session. A recovery code also works here.
  - Wrong codes count towards the same lockout as wrong passwords.
- Self-service: `POST /auth/2fa/disable` needs the password and a code. `POST /auth/2fa/recovery-codes` makes new codes.
- Lost phone: `POST /admin/console/staff/:id/2fa/reset` (`staff:reset_password`, never on yourself, only within your own access).
- Audit actions: `auth.2fa.enabled`, `.disabled`, `.failed`, `.recovery_code_used`, `.recovery_codes_renewed`, and `staff.2fa_reset`.
- Migration `20261208090000_phase40_staff_2fa`.

**Rate limit fix.** The sign-in limiter used to run before the caller was identified. Signed-in endpoints (`/password`, `/2fa/*`) therefore shared one bucket per IP, so a whole office shared 20 tries per 15 minutes. The limiter now runs after authentication and keys on the account. The second sign-in step keys on its challenge.

**Not built:** a rule that forces 2FA on everyone, or on a role.

**Tests:**

- Backend:
  - `tests/integration/staff-roles.test.js` (10)
  - `tests/integration/two-factor.test.js` (12)
  - `tests/unit/totp.test.js` (10, RFC vectors)
- Frontend: `tests/access-control-40-4.test.jsx` (6), plus page-guard cases in `tests/console-shell.test.jsx`.

**Deploying:** run `prisma migrate deploy` for three migrations: `…120000_phase40_staff_credentials`, `…140000_phase40_staff_roles`, `…090000_phase40_staff_2fa`. Then `npm install` for `qrcode`. Staff must sign in again to pick up new permissions.

## 40.5 — what was built

**Catalogue.** `src/config/tenant-access.js` is the workspace twin of `admin-access.js`. It has 16 resources and 44 permissions:

| Resource | Actions |
|---|---|
| workspace | read, update |
| team | read, manage |
| agents | read, create, update, delete, manage_keys |
| prompt | read, test, edit, publish |
| knowledge | read, add, delete, reindex |
| answers | read, test, edit, delete |
| live_apis | read, manage |
| bots | read, edit, publish, delete |
| inbox | read, reply, update |
| playground | use |
| integrations | read, manage |
| api_keys | read, manage |
| webhooks | read, manage |
| reports | read, generate, delete |
| billing | read, manage |
| support | read, create |

**Built-in roles.** The `TenantRole` enum, now defined as permission bundles:

- Owner = `*`.
- Editor = 27 permissions. Developer = 31.

These are exactly what each role could do before. `tests/unit/tenant-access.test.js` walks every route of the workspace routers. It checks that:

- every route except `GET /tenant/me` names a permission;
- no built-in role gained or lost access to any route.

**Database.**

- `permissions.side` (migration `20261208120000_phase40_tenant_permissions`): admin and workspace keys are separate namespaces, unique per side.
- The sync moved into `permission-sync.service.js`. At boot (and in the seed) it writes both catalogues and the built-in role rows (`tenant_owner`, `tenant_editor`, `tenant_developer`, now named Owner / Editor / Developer).
- The seed's old placeholder workspace permissions (`agents.read`, …) are replaced.

**Checks.**

- `requireTenantPermission(...)` replaces `requireTenantRole`, which is gone. `requireTenantAccess(scope, ...permissions)` still accepts an API key with the scope.
- Access is read from the database on every request (`tenantAccessOf`), as on the admin side. A role change counts on the next request. A member who is removed or no longer active gets 401.
- A refusal is 403 with `details.missing`.

**Dashboard.**

- Sign-in, refresh, `/auth/me` and view-as all carry `permissions`.
- The customer sidebar and page guards use them through the same `useCan` / `pagePermission` as the console.
- Team, Settings and Reports now check `team:manage`, `workspace:update` and `reports:read` instead of role names.

**Left for 40.6:**

- Custom roles. These need `roles.tenant_id` so a workspace's roles are its own; resolution will plug into `permissionsOfMember`.
- Hiding individual action buttons by permission on the customer screens. With only the built-in roles, every button still works for whoever can see it.
- A home page for a role without `workspace:read`.

**Tests:**

- `tests/unit/tenant-access.test.js` (6)
- `tests/integration/tenant-permissions.test.js` (16)
- Frontend mocks updated.

**Deploying:**

- Run `prisma migrate deploy` (one more migration).
- Members pick up permissions at their next refresh. No sign-out is needed.

## 40.6 — what was built

**Custom roles per workspace.**

- `roles.tenant_id` (migration `20261208150000_phase40_tenant_roles`, cascade on workspace delete). Built-in and admin roles have no workspace; every query in `tenant-role.service.js` filters by it, so `Role` sits in `ADMIN_WIDE_MODELS`.
- A workspace can hold up to 20 custom roles. Keys are `custom_<uuid>`; names are unique in the workspace.
- A member holds one role: a built-in (`role` enum) or a custom one (`customRoleId`). With a custom role, the enum stays at a non-Owner value, so nothing that still reads the enum treats them as an Owner.
- `permissionsOfMember` resolves a custom role's rows (workspace catalogue only). Sign-in, refresh, `/auth/me` and view-as carry `roleName`.

**Rules that stop escalation.**

| Rule | Answer |
|---|---|
| Nobody grants a permission they do not hold (create, edit, invite, assign) | 403, `details.beyond` |
| Nobody changes or removes a member whose access exceeds their own | 403 |
| A role somebody holds cannot be deleted | 409, `details.holders` |
| Editing a role only checks the permissions being added | — |
| A change that takes a permission away signs the affected members out | — |
| Role and team writes are refused while viewing as a customer | 403 |

Every create, edit and delete is audited (`tenant.role_created`, `tenant.role_updated`, `tenant.role_deleted`).

**Endpoints** (all under `/v1/tenant`):

| Method | Path | Permission |
|---|---|---|
| GET | `/roles`, `/roles/catalogue`, `/roles/:id` | team:read |
| POST, PATCH, DELETE | `/roles`, `/roles/:id` | team:manage |
| GET | `/team/:id/access` | team:read |
| POST, PATCH | `/team/invite`, `/team/:id/role` | team:manage; the role may be built-in or a custom id |

**Dashboard.**

- Team → Roles (`/app/team/roles`): list, create, edit and delete with the same permission matrix as the console. `RolesPage` and `RoleEditor` take a role kit, so both consoles share one editor.
- `/app/team/:id`: what one member can do and through which role (shared `AccessMatrix`).
- Invite and role pickers offer custom roles and disable the ones the viewer may not grant.
- Action buttons on every customer screen follow the viewer's permissions: agents, training (prompt, knowledge, answers, live APIs), bots and the flow editor (view only without `bots:edit`), inbox, integrations, API keys, reports, billing, support.

**Start page.** A role without `workspace:read` (say, inbox only) is sent from `/app` to the first page it may open. The logo and "Go to the start page" point there too. A refused page names who to ask: a Super Admin in the console, an Owner in a workspace.

**Tests:**

- `tests/integration/tenant-roles.test.js` (15).
- Isolation tests know about roles.
- Frontend: `team-roles-40-6` (5), plus read-only cases for reports and the bot editor, and the start-page redirect.
- Backend 1999 tests and frontend 602 tests pass.

**Deploying:**

- Run `prisma migrate deploy` (one more migration).
- Nothing changes for existing members until an Owner creates a custom role.

## 40.7 — what was built

**Why.** Three people can share the Sales role and still need different access. Before this, the only way was a separate custom role for each person.

**Model.** `admin_staff_permissions` (migration `20261208180000_phase40_staff_permission_overrides`): one row per exception, `effect` ALLOW or DENY. Both foreign keys cascade.

- Effective access = (every role's permissions + ALLOW) − DENY. A denial wins over every role.
- A Super Admin has no exceptions.
- Exceptions belong to the person: they survive a role change, and the role itself is never touched.

**Endpoint.** `PUT /v1/admin/console/staff/:id/permissions` with `{ allow, deny }`. It needs `staff:update` and replaces the whole set; an empty set puts them back to their roles only.

| Rule | Answer |
|---|---|
| Unknown permission, or the same one in both lists | 422 |
| Your own account | 403 |
| Someone whose access exceeds yours | 403 |
| Adding a permission you do not hold | 403, `details.beyond` |
| A Super Admin | 409 |
| A change that takes a permission away | signs them out everywhere |

Every change is audited as `staff.permissions_changed`, with before, after, gained and lost.

**Console.**

- On the person's page, "Change for <name>" turns the access table into checkboxes. Unticking a role permission takes it from them; ticking another adds it. Rows show "Added for …" or "Taken from …".
- Permissions the viewer does not hold cannot be ticked. "Back to the role only" clears every exception.
- Saving a loss asks first, because it signs them out.
- The staff list shows how many changes each person has.

**Tests.**

- `tests/integration/staff-permissions.test.js` (11).
- Four cases in the frontend `access-control-40-4` test.
- Backend 2010 tests and frontend 606 tests pass.

**Deploying.** Run `prisma migrate deploy` (one more migration).

## 40.8 — what was built

**Why.** The owner asked for one place to manage people: add a person in a single form, give them a role (or type a new one), hand over an ID and password, then set exactly what they may do from the same list. The same was asked for the customer dashboard.

**Migration** `20261208200000_phase40_people_and_member_permissions`:

- `admin_staff.phone`, `tenant_users.phone`.
- `tenant_users.must_change_password`.
- `tenant_user_permissions`: the workspace twin of 40.7's table (ALLOW / DENY per member).

**Console: Add staff** (`POST /v1/admin/console/staff`):

- New fields: `phone` and `newRoleName`.
- A role typed by name is created empty and given to them. This needs `roles:manage`. If the person then cannot be added, the role is removed again.
- With a password set-up and no Login ID, one is made from the name (`ravi.shah`, then `ravi.shah2`).
- The adder may type the temporary password or have one generated.
- After creating, "Set their permissions" opens the person's page ready to edit.
- Each row of the staff list has **Permissions** (`/admin/staff/:id?edit=permissions`) and shows the phone.

**Workspace: Add member** (`POST /v1/tenant/team`):

- The same fields, plus `setup`: `password` (ready now, temporary password shown once, `Cache-Control: no-store`) or `invite` (email, as before).
- A member with a temporary password can open only `/auth/me` and the change-password form. Every other workspace request answers 403 `PASSWORD_CHANGE_REQUIRED`, and the dashboard sends them to `/app/change-password`. Viewing as them is not blocked.
- `PUT /v1/tenant/team/:id/permissions` (`team:manage`): one member's exceptions, with the 40.6 rules.

| Rule | Answer |
|---|---|
| Your own account | 403 |
| Someone who can do more than you | 403 |
| Adding a permission you do not hold | 403 |
| An Owner | 409 |
| Unknown permission, or the same one in both lists | 422 |
| A change that takes a permission away | signs them out |

Every change is audited as `tenant.member_permissions_changed`.

- The team list shows the phone and how many changes each member has. Each row has **Permissions**.
- The member page edits exceptions with the same shared component as the console (`PermissionExceptions`).

**Tests.**

- `tests/integration/people-setup.test.js` (13).
- Login IDs made from the name (`staff-credentials`).
- Frontend: staff form (2 new cases) and team form and member page (5 new cases).
- Backend 2023 tests and frontend 613 tests pass.

**Deploying.** Run `prisma migrate deploy` (one more migration).

## 40.9 — what was built

**Why.** The owner asked that every step, small or large, tell the right person: a new lead, a role changed, an account created, and so on.

**To the one person something happened to.** `src/services/people-notification.service.js` sends an email and a bell line to that person. It never throws into the action that called it. No email ever carries a password.

| Step | Template |
|---|---|
| Staff created with a Login ID | `staff.account_created` |
| Workspace member created with a password | `member.account_created` |
| Role changed, own permissions changed, or a held role edited (either side) | `account.access_changed` (gained and lost, in words) |
| Staff disabled / member removed | `account.disabled` |
| Staff enabled | `account.enabled` |
| Staff password reset by an admin | `account.password_reset_by_admin` |
| Two-step sign-in reset | `account.two_factor_reset` |
| Login ID changed | `account.login_id_changed` |
| Own password changed (either side) | `account.password_changed` |
| Sign-in locked (either side) | `account.locked` |
| Lead given to somebody else | `lead.assigned` |
| Ticket given to somebody else | `support.ticket_assigned` |

**Business events by permission.** The bell and emails for events now go only to people whose permissions open the linked page. For example:

- `lead.submitted` goes to `leads:read`.
- Payments go to `invoices:read`, or `billing:read` in a workspace.
- Tickets go to `tickets:read`.

See `audiencePermission` in `notification.service.js`.

**Fixes.**

- The new-lead email went twice to Sales, once from the event and once from the lead notifier. It is now sent once, to the owner or to whoever holds `leads:update`, from any role.
- The public enquirer now gets `lead.acknowledged`.

**Look.**

- Emails have a logo header, a brand-coloured top edge and a footer line.
- The console sidebar has a clearer active item and quieter icons.

**Tests.**

- `tests/integration/people-emails.test.js` (9).
- Backend 2032 tests and frontend 613 tests pass.

**Note for local testing.** `backend/.env` has a real Brevo key, so these emails are really sent from a local machine too.
