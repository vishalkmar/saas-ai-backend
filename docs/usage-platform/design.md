# Usage, Storage & Plans platform — screen design

Companion to [architecture.md](architecture.md). Every screen follows
`frontend/docs/design-system.md`: tokens only, `PageHeader`, `DataTable`, `useConfirm`, `useToast`,
`safeHref`, dark mode, and a mobile layout with no sideways scroll.

The rule for every screen: **a person who has never seen AWS can answer "how much have I used,
of what, by whom, and what will it cost" in under ten seconds**. Heavy where it needs to be (every
breakdown, every row), simple on first sight (one headline, then detail on demand).

---

## 1. Where it lives

The sidebar keeps a single **Usage & Billing** entry. It opens a hub with its own secondary
navigation (left column on desktop, a select at the top on mobile), like the AWS Billing console:

| Page | Path | Shows |
|---|---|---|
| Overview | `/usage` | plan card, KPI row, top meters, storage summary, cost so far, open alarms |
| My plan | `/usage/plan` | the plan's high-level dashboard: every limit with its meter (Service Quotas) |
| Storage | `/usage/storage` | Storage Lens: by category, file type, agent, person, over time, largest items |
| Usage explorer | `/usage/explorer` | Cost Explorer: any metric, grouped by agent / feature / channel / person, any range |
| Agents | `/usage/agents` and `/usage/agents/:id` | per-agent usage and storage, side by side |
| API usage | `/usage/api` | calls by key, route and status; error rate; latency; recent requests |
| Monitoring | `/usage/monitoring` | metric charts (CloudWatch), alarms, budgets, alarm history |
| Activity | `/usage/activity` | who used what, where, when: the usage events, filterable, exportable |
| Plans | `/usage/plans` | compare plans, upgrade or downgrade, checkout |
| Invoices | `/usage/invoices` | the existing invoices page, moved under the hub |
| Quota requests | `/usage/requests` | ask for a higher limit; status of past requests |

Clicking the plan badge anywhere (header of the hub, Overview plan card) opens **My plan**: that is
the "click the plan, the whole dashboard opens" flow the owner asked for.

Admin side (staff console), in the existing Billing section:

| Page | Shows |
|---|---|
| Plans | list of plans with version, price, subscribers, status |
| Plan builder | the plan form (section 6), version history, preview as the pricing card |
| Add-ons | storage and usage packs |
| Platform usage | all workspaces: storage, messages, API calls, cost vs revenue, top consumers |
| Workspace usage | any workspace's own dashboards, read-only, plus overrides |
| Quota requests | queue to approve or reject, with the workspace's usage beside the request |

---

## 2. Page anatomy

Every dashboard page, top to bottom:

1. `PageHeader`: title, one-line description, the plan badge (`Growth · 2 Dec – 1 Jan`), actions on the right.
2. **Filter row**, one line, above all charts: date range (`Current period` default, 24 h, 7 d,
   30 d, 90 d, 12 months, custom) and the page's dimension filters (agent, feature, type). Filters
   are kept in the URL, so a link reproduces the view.
3. **KPI row**: 3–5 stat tiles (value, unit, change against the previous equal range, a small trend line).
4. **The main chart** for the page's question.
5. **Breakdowns**: ranked bars or meter lists, two per row on desktop, one on mobile.
6. **The table**: every row behind the charts (`DataTable`, sortable, paged, CSV export).

Every chart has a **Chart / Table** toggle, so its numbers can always be read without color.

---

## 3. Chart forms (decided by the data's job)

| Question | Form |
|---|---|
| One current number | stat tile |
| One number against its limit | meter (track + fill, value and limit as text) |
| Several limits, each against its own | **meter list**: name, bar, "3.2 GB of 10 GB" per row, bars aligned |
| Usage over time, one series | line (area under a single series) |
| Over time, split by up to 6 parts (e.g. storage by category per day) | stacked columns, legend + direct labels on the largest |
| Which parts are biggest (by file type, by agent) | **ranked horizontal bars**, largest first, one hue |
| One whole split, at a glance (storage card on Overview) | tall segmented bar, ≤ 6 parts, rest folded into "Other" |
| Many classes (every agent, every API route) | table, with a thin bar in a column |

Never: pie or donut, dual y-axes, a number on every point, a 9th generated color.

### Color

Charts get their own tokens, added in Phase 48.10 from the validated reference palette (`dataviz`
skill `references/palette.md`), light and dark steps both, validated with
`scripts/validate_palette.js` against our real card surfaces:

- `--viz-1 … --viz-8`: categorical, assigned in fixed order to fixed entities (storage categories
  always get the same color on every page; color follows the entity, never its rank).
- `--viz-seq-*`: one-hue ramp for magnitude (ranked bars, heatmap of usage by hour × day).
- Status for meters reuses the existing `success` / `warning` / `danger` tokens, always with an icon
  and words ("Near limit", "Over limit"), never color alone:

  | Used | Meter state |
  |---|---|
  | < 80% | normal (accent) |
  | 80–99% | warning + "Near limit" |
  | ≥ 100%, HARD | danger + "Limit reached" + what stops |
  | ≥ 100%, OVERAGE | warning + "Over plan, billed at ₹… per …" |
  | unlimited | no bar, "Unlimited" |

Text in charts uses text tokens (`text-ink`, `text-ink-muted`), never the series color.

### Hover and touch

Line and area charts: crosshair + tooltip with the bucket, each series and the total. Bars and
cells: tooltip per mark; hit area larger than the mark. Tooltips also open on keyboard focus and on
tap. Charts are `role="img"` with an `aria-label` summary; the table view is the full alternative.

---

## 4. Numbers and words

- Bytes: binary units shown as B, KB, MB, GB, TB (1 GB = 1024 MB); one decimal under 10, none above
  (`3.2 GB`, `48 GB`). Exact bytes in the tooltip.
- Counts: `en-IN` grouping (`1,00,000`), as the rest of the console and the invoices already use.
  One shared formatter (`lib/format-usage.js`) for counts, bytes, money and durations, so no page
  formats on its own.
- Money: `₹1,499.00`, labelled "estimate" until it is on an invoice.
- Time: the workspace's time zone; ranges written out ("2 Dec – 1 Jan").
- Plain words, not AWS jargon: "Learned text" not "chunks", "Search index" not "vectors"
  (with a help tip: "the numbers the AI uses to find the right passage"), "Files you uploaded",
  "Bot pictures and media", "Call recordings", "Reports".
- Every meter says what happens at the limit: "At the limit new uploads stop until you free space or
  upgrade", "Going over is billed at ₹399 per 1,000 messages".

---

## 5. The screens

### 5.1 Overview

- Plan card (left, wide): plan name, cycle, period, renewal date, price, "View plan dashboard"
  (→ My plan), "Change plan" (→ Plans).
- KPI row: Messages, Storage, API calls, Call minutes, Estimated charges.
- "Close to a limit": the 3 limits with the highest percentage (meter list).
- Storage card: total of limit, tall segmented bar by category, link to Storage.
- Usage trend: messages per day, current period vs previous (line, previous in gray).
- Open alarms (if any), last 5 activity events.

### 5.2 My plan (plan dashboard)

- Header: plan, version, cycle, period, renewal, status (Active, Trial, Past due, Grace).
- Groups of meter lists: **Build** (AI agents, bots, calling agents, team members, data sources,
  knowledge databases, live APIs, integrations), **Use this period** (messages, call minutes, API
  calls, reports, embedding tokens, pages crawled), **Store** (storage), **Per item** (largest file,
  longest audio/video, API requests per minute).
- Each row: name, meter, "used of limit", mode (stops / billed / warns), alert levels, and actions:
  "See usage" (→ explorer filtered), "Request more" (→ quota request prefilled).
- Rows changed by an override or add-on say so ("10 GB plan + 10 GB add-on").
- Side panel: features on and off in this plan, compared with the next plan up.

### 5.3 Storage

- KPI row: Total stored, Free space, Objects, Change in the last 30 days, Largest agent.
- Main chart: storage over time, stacked by category (daily snapshots), limit line drawn as a
  reference rule, labelled.
- Breakdowns: by category (ranked bars), by file type (ranked bars: PDF, Word, Spreadsheets, Images,
  Audio, Video, Web pages, Database tables, Text, Records), by agent (ranked bars), by person.
- Table: largest items (name, type, category, agent, added by, added on, size, actions: open source,
  delete with confirm → space comes back, shown immediately).
- Timeline: recent changes ("Priya added sales.pdf, 4.2 MB, to Support agent · 2 h ago";
  "Database orders learned, +210 MB").
- Each category row explains itself in one line (what it is, why it takes space, how to reduce it).

### 5.4 Usage explorer

- Controls: metric (grouped select from the catalogue), group by (none, agent, feature, channel,
  person, API key), granularity (hour, day, month; tied to range), range.
- Main chart: stacked columns or lines by the chosen grouping (≤ 6 groups; the rest as "Other").
- Table: group, quantity, share, estimated cost, change vs previous range. CSV export.
- Saved views (later phase): name a view, pin it to Overview.

### 5.5 Agents

- List: every agent with messages, storage, API calls, call minutes, estimated cost this period;
  thin bars in the columns; sortable.
- Agent page: the same KPI row and charts as Overview and Storage, filtered to one agent, plus that
  agent's training data split by type and its bots' media.

### 5.6 API usage

- KPI row: Calls this period (of limit), Error rate, p95 latency, Peak requests per minute.
- Calls over time (line), by status class (2xx / 4xx / 5xx stacked).
- By key (table with last used), by route (ranked bars), recent requests (last 7 days: time, key
  name, method, route, status, duration).

### 5.7 Monitoring

- Metrics: pick up to 4 metrics, each its own small chart on a shared time axis (small multiples,
  never two scales on one chart).
- Alarms: table (name, metric, condition, state with icon, last change), "Create alarm" panel:
  metric → filter → condition (`above` / `below`, threshold, window) → notify (in-app, email to
  chosen members) → name. Preview shows the last 30 days with the threshold drawn.
- Budgets: monthly amount, alerts at 50/80/100% of estimated charges.
- Alarm history: state changes with value and time.

### 5.8 Activity

Filterable event list (time, person or key, feature, agent, metric, quantity, resource link). Cursor
paging, 50 per page, CSV export. This answers "who used how much, where".

### 5.9 Plans (compare and buy)

- Cycle switch (monthly / yearly, with the yearly saving).
- Plan cards: Free, Starter, Growth (+ "Talk to us" for Enterprise). Current plan marked.
- Below: full comparison table of every limit and feature, from the same catalogue as My plan.
- Choosing a plan → confirm panel: price, proration credit, amount today, what changes, when
  (downgrades: "from 1 Jan; until then you keep Growth"), warnings if current use is above the new
  plan's limits (which limits, by how much, what happens) → "Pay ₹… with Cashfree" → hosted
  checkout → return page that waits for the payment result (polls; "Payment received, you are on
  Growth" or "Payment failed, nothing was changed").

### 5.10 Quota requests

Form: limit (select), current limit and use shown, new value, reason. List of requests with status
and staff note.

---

## 6. Admin plan builder

A step form with a live preview of the pricing card on the right (desktop) or below (mobile).

1. **Basics**: name, key (lowercase, fixed after publish), description, badge ("Most popular"),
   public or private, sort order, currency.
2. **Price**: monthly, yearly (shows the saving), setup fee, trial days. Free = all zero.
3. **Limits**: one row per catalogue limit: value, unlimited switch, mode (Stops / Billed /
   Warns), overage price and unit (when Billed), alert levels. Grouped as on My plan. Starting from
   a template ("copy from Starter").
4. **Features**: the existing feature switches, grouped.
5. **Review**: everything that changed against the current version, how many workspaces are on the
   plan, and what happens to them (new version applies to new subscribers; existing ones keep theirs
   until renewal, or "apply to everyone at next renewal").
6. **Publish** creates a new `PlanVersion`; drafts are kept until published. Version history lists
   every version with its date, author and differences.

Validation: yearly price ≤ 12 × monthly; a Billed limit needs an overage price; Free plans cannot use
Billed mode; key unique; at least one limit changed to publish a new version.

---

## 7. States

Every page and card defines: loading (skeletons the size of the content), empty ("No API calls yet,
create a key on API Keys & SDK"), error (message + retry, never a blank card), no permission
(explains which permission is missing), and partial data (a "Data up to 14:00, updated hourly" note
on rollup-based charts).

---

## 8. Checks in every phase that touches a screen

1. Screenshots at 1440 px, 768 px, 390 px, light and dark; no horizontal overflow.
2. Keyboard only: every control reachable, focus visible, tooltips on focus.
3. axe sweep (`tests/a11y-sweep.test.jsx`) passes for the new pages.
4. Chart palette validator run for any new categorical set.
5. Numbers on screen match the API for one known workspace (seeded fixture).
