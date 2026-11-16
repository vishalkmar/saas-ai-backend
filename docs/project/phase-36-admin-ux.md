# Phase 36: Admin console UX

The admin console's home and three of its screens were still Phase 3 and Phase 32
placeholders. This phase builds them, reviews every admin page, and fixes three things that
were wrong underneath: two of them are security issues and one could raise invoices that nobody
meant to raise.

## What shipped

| Module                | Backend                                                                                                                   | Frontend                                                        |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------- |
| 36.02 Operations home | `GET /v1/admin/today` (`admin-today.service.js`), role-aware counts                                                       | `AdminOverview.jsx` (was a placeholder)                         |
| Staff & Roles         | `GET/POST /v1/admin/console/staff`, `PATCH …/:id`, `POST …/:id/resend-invite` (`staff.service.js`), email `staff.invited` | `StaffPage.jsx`                                                 |
| Security & Audit Log  | `GET /v1/admin/console/audit`: filters, cursor paging                                                                     | `AuditLogPage.jsx`                                              |
| System Settings       | `GET /v1/admin/console/system`: providers as configured or not, never values                                              | `SystemSettingsPage.jsx`, with job preview and run              |
| 36.01 Every page      | —                                                                                                                         | One title size; sidebar labels match titles (tested)            |
| 36.03 Tables          | —                                                                                                                         | Partial: new screens and the Customer Directory use `DataTable` |

Staff, audit and system are Super Admin only. Any other role sees "This is for Super Admins"
rather than an error with a retry button. The operations home is for every role, and each role
sees only its own sections: Sales sees leads, Support sees tickets, Finance sees money, and a
Super Admin sees all of them plus failing jobs.

### Staff rules (enforced in the API)

- Nobody changes their own role or disables themselves.
- Through the API, that rule is what guarantees there is always an active Super Admin. Only a
  Super Admin can call it and they cannot remove themselves, so whoever acts remains one. The
  service also refuses to remove the last active Super Admin outright.
- Staff are disabled, never deleted. Their name stays on the leads, tickets and audit records
  they touched.
- Changing a role or disabling someone revokes their sessions immediately.

## Found and fixed

- **A password reset could switch a disabled account back on** (security). Requesting a reset
  only refused deleted accounts, and completing one set the account `ACTIVE` whatever its
  status. A disabled member of staff, or a suspended customer user, could therefore re-enable
  themselves with "forgot password". Now a disabled or suspended account gets no link and the
  same response as an unknown address. A link issued before the account was shut off cannot be
  used. The only status a reset changes is `INVITED` → `ACTIVE`. Both tests fail on the old code.
- **"Run job" ran for real while claiming to be a dry run.** The admin endpoint validated
  `dryRun` with a default of true, then never passed it on, so "run" executed the job, billing
  jobs included. Twelve jobs already supported dry runs. The scheduler now passes the flag
  through, refuses a dry run for a job that has none instead of running it for real, and
  `listJobs` reports which jobs can be previewed. The System Settings screen offers **Preview**
  where it exists, and **Run now** only after a warning that it is real.
- **The console home had no `<h1>`.** It was the Phase 3 placeholder.
- **The audit area filter would have matched nothing for API keys.** The real prefix is
  `apikey.`, not `api_key.`. Every area was checked against the action names in the backend.
- Two buttons in the audit detail dialog were both named "Close". A screen reader heard two
  identical buttons.
- The sidebar-label test passed while checking only one page out of 27, because a heredoc ate the
  backslashes in its regex. It now asserts that it checked every page, and it then found
  "Design System" titled "Design system".

## Tests

Backend: `admin-console.test.js` (19 tests: roles, the invite → set password → sign-in journey,
self-change, sign-out on change, disabled accounts kept out, audit filters and paging, no
secrets in the system overview, job preview and run, the operations home per role), plus 2 new
reset tests in `auth.test.js`. Frontend: `admin-console-pages.test.jsx`,
`customer-directory.test.jsx`, and the label check in `internal-links.test.js`. Every new screen
passes axe and is covered by the every-page sweep.

Backend 1,457, frontend 472.

## Not done

- **36.03 is partial.** The Contracts, Payments & Invoices, Email Templates, Leads (a kanban
  board, not a table), Revenue and Usage screens still build their own tables. They already have
  loading, empty and error states. What they lack is the shared click-to-sort.
- Staff cannot yet have a custom role (`customRoleId` exists in the schema, but there is no
  screen for it).
- No real-browser check of the new screens.
