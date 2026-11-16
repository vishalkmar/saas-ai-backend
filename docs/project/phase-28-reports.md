# Phase 28 — Reports Generator

A tenant asks a question, picks PDF, Excel or PowerPoint, and gets a file. The reference is
[`docs/reports.md`](../reports.md); this is what was decided while building it, and why.

## What shipped

| Module                             | Where                                                                                                                                     |
| ---------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| 28.01 NL → query, reusing Phase 18 | `services/report-planner.service.js`, `lib/reports/workspace-datasets.js`, `queryDatabase()` in `database-connector.service.js`           |
| 28.02 PDF                          | `lib/reports/pdf-report.js` (pdfkit)                                                                                                      |
| 28.03 Excel, formatted and charted | `lib/reports/xlsx-report.js`, `lib/reports/chart-xml.js`                                                                                  |
| 28.04 PowerPoint                   | `lib/reports/pptx-report.js`                                                                                                              |
| 28.05 Reports Generator screen     | `frontend/src/pages/tenant/ReportsPage.jsx`                                                                                               |
| 28.06 History + re-download        | `GET /v1/reports`, `/download`, `/rerun`, `reports:expire` job                                                                            |
| 28.07 Plan limits                  | `requestReport()` in `services/report.service.js`                                                                                         |
| 28.08 Tests per format             | `tests/unit/report-renderers.test.js`, `report-plan.test.js`, `tests/integration/reports.test.js`, `frontend/tests/reports-page.test.jsx` |
| 28.09 Docs                         | `docs/reports.md`                                                                                                                         |

Migration `20261115120000_phase28_reports` adds `source`, `file_key`, `size_bytes`, `summary`,
`query_plan`, `attempts`, `started_at`, `completed_at` to `reports` — all nullable or defaulted.

## Decisions

**The model never writes SQL against the platform's own database.** Phase 24 lets it write SQL for a
customer's database because there is no other way to query a schema we have never seen, and
defends that with three layers. Workspace data is the opposite case: our schema, every customer's
rows side by side. A generated query there is one forgotten `tenant_id` from a leak, and
`$queryRaw` bypasses the tenant-isolation extension. So the model fills in a JSON **plan** over a
small catalog, and code compiles it from fixed fragments with the tenant filter built into every
`FROM`. A unit test checks every dataset's compiled SQL for a tenant predicate per table.

**"Reusing Phase 18" means its pieces, not its graph.** The answer graph produces prose with
citations; a report needs a table. What carried over: the failover model chain and the plan-based
starting point in it, the decline-instead-of-guess escape (`NO_REPORT`, like `NO_QUERY`/`NO_ANSWER`),
validate-then-repair, and — for a connected database — the Phase 24 branch of the graph itself.

**Numbers are computed, prose is generated, and the prose is checked.** Chart choice, totals,
highs and lows are deterministic code so every format agrees. The model's summary is accepted only
if every number in it appears in the data; otherwise a computed summary is used. Seen live: a
model's summary was accepted when it quoted the data, and the check rejects invented percentages.

**Relative dates are computed in code.** Tested against a real model, "this quarter" on 15 Nov came
back as August–October. The prompt now carries named ranges (this/last week, month, quarter, year,
last 7/30 days) and the model only picks one.

**Two common model mistakes are repaired by rule, not by another call.** Date ranges written as
filters, and list sorts by a near-miss column name. Both have one sensible reading; everything else
goes back to the model with the validator's problems as instructions, three attempts in all. With
both changes, 7 of 7 answerable test questions planned correctly on the first attempt against
`nvidia/nemotron-3.5-lightning-30b-a3b`, and the unanswerable one was declined.

**No new dependencies.** pdfkit was already here. Excel and PowerPoint are hand-written OOXML zipped
with `fflate` (also already here). Native charts in both; the deck's chart carries an embedded
workbook so _Edit Data_ works, written by the same Excel writer. Output is reproducible byte for
byte. Validated against `openpyxl` and `python-pptx` during development, and in the suite by
reading every file back with the Phase 14 parsers.

**The quota counts usage records, not report rows.** Otherwise deleting a report hands the
allowance back. Failed reports are not metered; in-flight reports count at request time.

**No Redis queue.** A report is seconds of work. The request starts it in-process; the one-minute
sweep finishes anything that process did not, and retries once after a transient failure.

**Developers are kept out.** The spec's role table gives Reports to Editors, not Developers. A
report reads every conversation in the workspace.

## Found along the way

- **Every LLM model configured in `backend/.env` is dead.** `nemotron-3-super-120b-a12b` returns
  404 for the account; the other three return 410 (retired 2026-09-01 to 2026-10-15). This breaks
  chat, RAG, voice and reports alike, not just this phase. The planner was verified live by
  overriding the chain for the test run only; `.env` was not changed. Choosing replacements is the
  owner's call — see `memory.md` §6.
- The `notifications.test.js` digest test is flaky (fails roughly one run in four) independently of
  this phase — reproduced with this phase's changes stashed.
- `sdks/node/src/index.js:268` has a pre-existing `no-promise-executor-return` lint error (Phase 26).

## Tests

Backend 1,352 (+72), frontend 233 (+14). New: 52 unit tests on the renderers and plans, 20
integration tests on a real database with two tenants, 14 on the screen.
