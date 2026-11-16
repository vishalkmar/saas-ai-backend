# Reports Generator

A tenant asks a question in plain language — _"conversations per channel last month"_ — picks PDF,
Excel or PowerPoint, and gets a formatted file back. Phase 28.

```
POST   /v1/reports/generate     { question, format: PDF|XLSX|PPTX, source: workspace|database } → 202
GET    /v1/reports              history, newest first, plus the month's allowance
GET    /v1/reports/:id          one report, including what actually ran
GET    /v1/reports/:id/download the file (Content-Disposition: attachment)
POST   /v1/reports/:id/rerun    the same question against today's data → 202
DELETE /v1/reports/:id
```

Owners and Editors. Developers get `403` — a report reads the whole workspace's conversations,
which is business data, not developer tooling (spec §10 role table).

---

## 1. How a report is made

```
request ─▶ row QUEUED ─▶ claim (RUNNING) ─▶ plan ─▶ validate ─▶ run ─▶ summarise ─▶ check ─▶ render ─▶ store ─▶ COMPLETED
                │                              └─ repair ×2 ─┘                └─ computed summary if the check fails
                └─ started in-process at once; the 1-minute `reports:sweep` job catches anything that was not
```

The **row is the job**, as with ingestion. A request writes it and starts it in the same process
without making the request wait; the sweep picks up anything that process did not finish (deploy,
crash) and retries once after a transient failure. Claiming is a conditional `updateMany`, so a
report is never generated twice. There is no Redis queue: a report is seconds of work.

### Two sources, deliberately different

| Source                | What the model produces | What runs                                                               |
| --------------------- | ----------------------- | ----------------------------------------------------------------------- |
| `workspace` (default) | a **JSON plan**         | SQL compiled from fixed fragments in `workspace-datasets.js`            |
| `database`            | a SQL `SELECT`          | the Phase 24 pipeline, unchanged: guard → read-only tx → read-only role |

**Workspace reports never let a model write SQL.** The data is in the platform's own database next
to every other customer's, and a generated query would be one missing `WHERE tenant_id` away from a
cross-tenant leak. The model fills in a plan; `compilePlan` builds the statement:

- every identifier comes from the catalog, never from the plan;
- every value the plan chose (filter values, dates, the limit) is a bound parameter;
- the tenant filter is part of each dataset's `FROM … WHERE` — on **every** table it joins — and
  the plan has no way to add or remove it.

`tests/unit/report-plan.test.js` asserts the last point for every dataset, in both modes, by
reading the compiled SQL.

A connected database needs the `custom_database` flag and at least one shared table. It reuses
`queryDatabase()` from Phase 24 with a row limit of 500 (that phase's hard ceiling) instead of 50;
every attempt — including refusals — lands in the Database card's query log as before.

---

## 2. What can be asked (workspace)

| Dataset         | Measures                                                               | Group by / filter                                |
| --------------- | ---------------------------------------------------------------------- | ------------------------------------------------ |
| `conversations` | conversations, messages, avg_messages, avg_rating, rated, call_minutes | day, week, month, channel, status, agent, rating |
| `messages`      | messages, tokens_in, tokens_out, avg_latency_ms, positive, negative    | day, week, month, role, feedback, channel, agent |
| `usage`         | quantity, events                                                       | day, week, month, metric, agent                  |
| `knowledge`     | sources, chunks (passages), pages, size_mb                             | day, week, month, type, status, agent            |

Each dataset also has a **list** mode — individual rows ("show me the ten lowest-rated
conversations"), with fixed columns.

Patterns that work well:

- _"Conversations per channel last month"_ — a ranking, drawn as bars.
- _"Messages per day over the last 30 days"_ — a time series, drawn as a line.
- _"Which agent had the most thumbs-down this quarter?"_ — ranking with a filter.
- _"Average WhatsApp rating by week"_ — filter + time series.
- _"List failed knowledge sources"_ — list mode.

### Supported and not

- **Relative dates are computed in code**, not by the model: today, this/last week, last 7/30
  days, this/last month, this/last quarter, this/last year are handed to the model as fixed
  ranges. A real model asked to work out "this quarter" in November answered August–October.
- **Not available**: what a conversation cost the platform (`usage_records.cost_minor` is our
  margin, not the customer's data), anything across workspaces, free-text search inside message
  content, and joins the catalog does not define.
- A question outside the catalog gets `NO_REPORT` from the model and fails with its one-line
  reason, shown to the customer. It does not count against the allowance.

### When the model gets the plan wrong

1. **Repairable by rule** (`normaliseDraft`): a date range written as a filter is moved to
   `from`/`to`; a list sorted by a near-miss column (`avg_rating` → `rating`) is mapped when exactly
   one column matches. Both were seen repeatedly against real models.
2. **Everything else** goes back to the model with the validator's problems, phrased as
   instructions (`` `revenue` is not a measure of conversations; use one of: … ``). Three
   attempts in total; then the report fails with a message suggesting how to rephrase.

---

## 3. Numbers are computed; only the prose is generated

The table, the chart and the key figures are decided in code (`lib/reports/table.js`) once, and
every format renders the same decision — a PDF and a workbook of the same report never disagree.

- **Chart** only when the table _is_ a chart: one label column and 1–3 numeric columns, 2–60 rows.
  Time on the axis → line, otherwise bars. Series measured differently (a count and an average)
  are not put on one axis. Id columns are never charted.
- **Key figures**: row count; total (only for additive measures — a sum of averages means
  nothing); highest and lowest along the chart's axis. A single-row result shows each number as a
  figure.
- **Summary**: two to four sentences from the model, then **checked** — every number in it must
  appear in the data or the figures (small integers excepted, so "the top 3" is fine). A
  percentage or total the model computed itself fails the check, and the report goes out with a
  plain computed summary instead. `queryPlan.summarySource` records which one was used.

---

## 4. Formats

| Format | Layout                                                                                                                                                   |
| ------ | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| PDF    | A4 (landscape past 6 columns): cover, summary, figure tiles, chart, paginated table with repeated header, "How this was produced" appendix, page numbers |
| XLSX   | **Summary** sheet (title, question, summary, figures, native chart, appendix) and **Data** sheet (typed cells, frozen + filterable header)               |
| PPTX   | 16:9: title, summary + figures, native chart (with an embedded workbook so _Edit Data_ works), data at 12 rows/slide up to 5 slides, appendix            |

All three are written without new dependencies: pdfkit (already used for contracts and invoices)
for PDF, and hand-written OOXML zipped with `fflate` for Excel and PowerPoint — a few hundred
readable lines in `src/lib/reports/` against several megabytes of library.

The Excel and PowerPoint writers are tested by reading their output back with the Phase 14
parsers, and were checked against `openpyxl` and `python-pptx` during development. Output is
byte-for-byte reproducible for the same input.

---

## 5. Plan limits (module 28.07)

| Limit              | Where                                                                                | Response                                   |
| ------------------ | ------------------------------------------------------------------------------------ | ------------------------------------------ |
| Format             | `reports_pdf`, `reports_excel`, `reports_ppt` feature flags                          | `402 FEATURE_NOT_IN_PLAN`                  |
| Connected database | `custom_database` flag + a connected database with shared tables                     | `402` / `409`                              |
| Reports per month  | `monthlyReportQuota` (0 = unlimited), counted from `REPORTS_GENERATED` usage records | `402 QUOTA_EXCEEDED`                       |
| Generating at once | 2 per workspace (`MAX_IN_FLIGHT`)                                                    | `409`, `details.reason: reports_in_flight` |
| Rows               | 1,000 from workspace data; 500 from a connected database                             | result marked _truncated_                  |
| Question length    | 5–500 characters                                                                     | `422`                                      |

The monthly count comes from **usage records, not report rows**, so deleting old reports does not
give the allowance back. Failed reports are not metered. Reports still generating count against the
allowance at request time, so ten requests sent at once cannot all pass.

---

## 6. History, retention and events

- Files are kept **90 days** (`RETENTION_DAYS`). The daily `reports:expire` job deletes the file and
  keeps the row, so history still shows the question and **Run again** works.
- Downloads always go through `/v1/reports/:id/download` — never a storage URL. The tenant filter on
  that route is the only check that the file is the caller's. `Cache-Control: private, no-store`.
- Events: `report.completed` (in-app, webhook, digestible) and `report.failed` (in-app).
- Each finished report records one `REPORTS_GENERATED` usage record with the format and source.

---

## 7. Known limitations

- **PDF fonts are Western European only.** The standard PDF fonts cannot draw Devanagari, CJK or
  emoji; those characters are printed as `?` rather than as wrong glyphs. Excel and PowerPoint are
  unaffected. Fix: embed a Unicode font (e.g. Noto Sans) in `pdf-report.js`.
- **Times are UTC.** Day/week/month buckets and date ranges are UTC, like billing. A workspace in
  IST sees a conversation at 02:00 IST counted on the previous day.
- **The in-flight limit is a soft check.** Two requests arriving in the same instant can both pass
  it. The monthly quota has the same window. Neither is a security boundary.
- **Database reports** inherit Phase 24's limits: one `SELECT`, shared tables only, 10-second
  statement timeout, 500 rows.
