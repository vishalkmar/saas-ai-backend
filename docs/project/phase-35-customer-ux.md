# Phase 35: Customer dashboard UX, page by page

Every page of the customer dashboard was reviewed for one question: does a new customer know
what this page is for, and what to do next? Most pages already answered it. This phase fixes
the ones that did not, adds a path from a new workspace to a live agent, and fixes the links that
led nowhere.

## What shipped

| Module                    | Where                                                                                                                                                                            |
| ------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 35.01 Setup checklist     | Backend: `setup` in `GET /v1/tenant/overview` (`buildSetup` in `tenant-overview.service.js`). Frontend: `components/SetupChecklist.jsx` on the overview                          |
| 35.02 Purpose and headers | Data Sources, Team, Usage & Billing and Notifications on `PageHeader`, each with a sentence saying what it is for and the count as a badge. Sidebar labels now match page titles |
| 35.03 Inline help         | Hints on the API key environment and agent (now `Select`, with the hint read by screen readers), the persona name, trading name and billing email                                |
| 35.04 Loading and errors  | Every page renders while loading and after a failure (Phase 34 sweep). Every `ErrorState` already offered a retry, confirmed                                                     |

### The checklist

Four required steps and one optional one, each decided by the API from what the workspace has
actually done:

| Step      | Done when                                                                           |
| --------- | ----------------------------------------------------------------------------------- |
| `train`   | At least one data source is `INDEXED`. Shown as in progress while one is processing |
| `persona` | A persona is published                                                              |
| `test`    | The Playground has been used at least once, at any time                             |
| `connect` | A channel integration is connected, or a working live or widget key exists          |
| `team`    | More than one member. Optional, so it never holds back "complete"                   |

The checklist disappears once the four required steps are done. The next step is highlighted and
links straight to the screen that completes it.

## Found and fixed

- **"See plans" led to "page not found".** Four buttons pointed at `/app/billing`, which has never
  existed: the upgrade button on every feature a plan does not include (`FeatureGate`), the
  Reports upgrade, the overview's **Manage** plan button and the renewal **Undo**. A customer
  trying to upgrade could not get there. All four now go to Usage & Billing, and
  `tests/internal-links.test.js` checks every literal in-app link against the routes in
  `App.jsx`. It was confirmed to fail on the old link.
- **Names that did not match.** The sidebar said "Chat & Call Playground", "System Prompt &
  Persona", "Integrations Hub", "AI Training Studio" and "Team & Roles", while the pages they
  opened were titled differently. Labels are now the page titles word for word.
- **Pages that only showed a count.** Data Sources, Team, Usage and Notifications showed "3
  documents" or "2 unread" where the description belonged. Each now says what the page is for.
- The Notifications inbox/preferences switch was a hand-built button group with `aria-pressed`.
  It is now `Tabs`. `Tabs` no longer points `aria-controls` at a panel it does not render.

## Tests

- Backend: the checklist ticks each step as the workspace really does it, and never counts
  another workspace's progress (`tenant-workspace.test.js`).
- Frontend: the checklist (`setup-checklist.test.jsx`), the link checker, and the first tests for
  Data Sources and Team (`knowledge-team-pages.test.jsx`). Those cover the confirm-before-remove
  flow: Cancel removes nothing, Remove removes the right thing and says so. Every page above
  also passes axe.

Backend 1,436, frontend 452.

## Not done

- No browser check of the new layouts. Everything was verified in jsdom and by tests.
- The pages that already had a clear header kept their hand-written one (same size and structure
  as `PageHeader`). Moving them over changes nothing for a reader.
