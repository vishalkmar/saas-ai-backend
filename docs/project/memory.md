# memory.md — Running Project Memory

> Single source of truth for decisions, conventions and open questions across build sessions.
> Read this file **first** in every new session, before touching code.
> Companion files: `modules.md` (flat module checklist), `phase-N.md` (one per completed phase),
> `docs/` (deep reference docs), `AI_SaaS_System_Documentation.pdf` (the build spec).

---

## 1. What this project is

A multi-tenant **AI-Agent-as-a-SaaS** platform. A business (the _tenant_) trains its own AI agent
from its own documents through a no-code GUI, then deploys that agent via chat widget, voice/call,
WhatsApp, email, or a public REST API + SDKs — while the platform itself is run as a real SaaS
business (leads → contracts → activation → plans → billing → support).

Key product constraint: **no public self-serve signup.** Admin staff capture a lead, issue a
contract, and only after the contract is signed does an Admin explicitly _activate_ the tenant and
assign a plan. Everything a tenant can do afterwards is gated by that plan's feature flags.

---

## 2. Repository layout (two folders 2026-08-01, two separate repos 2026-08-02)

The spec (Section 13, Phase 0) proposes an `apps/*` monorepo. The project owner asked instead for
**two folders**, and then — because the two deploy separately onto their own servers — for **two
independent git repositories**. Each stands alone: clone it, `npm ci`, run it.

```
<api repo>/                      <web repo>/
├─ src/                          ├─ src/
├─ prisma/                       ├─ tests/
├─ tests/                        ├─ docs/coding-standards.md
├─ storage/                      ├─ .github/workflows/ci.yml
├─ docs/                         ├─ .gitignore
│  ├─ schema.md, auth.md, …      ├─ .env.example
│  ├─ coding-standards.md        └─ vite.config.js
│  └─ project/
│     ├─ memory.md   ← this file
│     ├─ modules.md
│     └─ phase-NN-*.md
├─ docker-compose.yml
├─ .github/workflows/ci.yml
└─ .env.example
```

**Nothing is shared between them at build time.** The ESLint rule block is duplicated rather than
published as a package: a config that reaches outside its own directory cannot be cloned or built on
its own, which defeats the point of splitting them. `.prettierrc.json` is likewise copied.

`docs/project/` is the system of record for the whole product, including the phases that build the
web app. The web repo carries its own conventions but not this history — two copies of an
append-only log drift.

**Decision — one frontend, four route trees.** Rather than four separate Vite apps, `frontend/` is a
single Vite app with four isolated route trees and four layout shells:

| Route prefix | Surface            | Auth realm     |
| ------------ | ------------------ | -------------- |
| `/`          | Marketing site     | public         |
| `/admin/*`   | Admin Console      | AdminStaff JWT |
| `/app/*`     | Tenant Dashboard   | TenantUser JWT |
| `/docs/*`    | Developer/API docs | public         |

_Why:_ one build pipeline, one design-token set, one API client, no duplicated auth plumbing —
while route-level code-splitting keeps the admin bundle out of a tenant's download. The embeddable
widget is deliberately **not** part of this app; it ships from `frontend/widget/` as a standalone
vanilla-JS bundle (Phase 25) because it must stay tiny and dependency-free.

---

## 3. Conventions

- **Language:** JavaScript (ESM, `"type": "module"`) everywhere — no TypeScript, per the spec's
  stated stack. Type safety comes from Prisma's generated client + Zod schemas at the boundaries.
- **Naming:** DB tables/columns `snake_case`; Prisma models `PascalCase`; JS variables `camelCase`;
  React components `PascalCase.jsx`; everything else kebab-case files.
- **API:** every route lives under `/v1/...` and is grouped exactly as in Section 6 of the spec.
- **Layering (backend):** `routes/` (HTTP + Zod validation) → `services/` (business logic, no
  `req`/`res`) → `lib/` (infrastructure: prisma, mail, queue, storage). Controllers are thin.
- **Errors:** every failure throws an `AppError` subclass; one Express error middleware maps them to
  the frozen error envelope `{ error: { code, message, details, requestId } }`.
- **Validation:** Zod on every route. Frontend validation is UX only, never the security boundary.
- **Commits:** Conventional Commits (`feat(billing): …`, `fix(auth): …`, `chore(deps): …`).

---

## 4. Decisions log

| Date       | Decision                                                                                                     | Rationale                                                                                                                                                                                                                                                                                                                                 |
| ---------- | ------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 2026-08-01 | Two-folder repo (`backend/`, `frontend/`) instead of `apps/*` monorepo                                       | Explicit owner instruction; avoids workspace tooling overhead at this stage.                                                                                                                                                                                                                                                              |
| 2026-08-01 | Single Vite app, four route trees, separate widget bundle                                                    | One pipeline + shared tokens; widget kept standalone for bundle size.                                                                                                                                                                                                                                                                     |
| 2026-08-01 | Plain JavaScript + JSDoc, not TypeScript                                                                     | Spec's stated stack is "React 18 + Vite, JavaScript".                                                                                                                                                                                                                                                                                     |
| 2026-08-01 | **Prisma** as ORM (not Drizzle)                                                                              | Spec's recommendation; mature migration workflow, good NeonDB support.                                                                                                                                                                                                                                                                    |
| 2026-08-01 | **pgvector on NeonDB** as the vector store for v1                                                            | Keeps infra to one database, no extra vendor/bill during build; the RAG layer sits behind a `VectorStore` interface so Pinecone/Weaviate can be swapped in Phase 17 without touching callers.                                                                                                                                             |
| 2026-08-01 | Money stored as **integer minor units** (paise) + ISO currency code, never floats                            | Float arithmetic on money is a correctness bug waiting to happen in billing/revenue maths.                                                                                                                                                                                                                                                |
| 2026-08-01 | Every tenant-scoped table carries `tenant_id` **and** is only ever reached through `tenantScope()` helpers   | Row-level isolation is the single highest-severity risk in a multi-tenant AI platform.                                                                                                                                                                                                                                                    |
| 2026-08-01 | Soft delete (`deleted_at`) on tenant-visible entities; hard delete only via the Phase 6 offboarding job      | Accidental data loss is unrecoverable; churn flow handles real deletion with a retention window.                                                                                                                                                                                                                                          |
| 2026-08-02 | Stay on **Prisma 6.19**, not 7                                                                               | 7 is out but needs a documented major-version migration and a `prisma.config.ts`; not worth the detour mid-Phase-1. Revisit before Phase 17.                                                                                                                                                                                              |
| 2026-08-02 | A mismatched explicit `tenantId` is **rejected**, never silently rewritten — on reads _and_ writes           | Rewriting it puts the row in the right place but reports success for an attempted cross-tenant write, hiding exactly the signal a leak investigation needs. Found by the Phase 1 integration tests.                                                                                                                                       |
| 2026-08-02 | `Subscription` points at a **`PlanVersion`**, not a `Plan`                                                   | Satisfies spec module 5.05 structurally in Phase 1: editing a live plan cannot retroactively re-price existing subscribers.                                                                                                                                                                                                               |
| 2026-08-02 | Postgres container host port is `POSTGRES_PORT` (default 5432)                                               | This machine runs a native Postgres on 5432 that shadowed the container and broke migrations (stock Postgres has no pgvector). Local root `.env` sets `5433`.                                                                                                                                                                             |
| 2026-08-02 | **NeonDB is now the app database**; local Docker Postgres is the _test_ database only                        | Integration tests create and delete fixtures; pointing them at a shared database would destroy real data. `DATABASE_URL`=pooled, `DIRECT_URL`=unpooled (Prisma Migrate needs it — DDL and advisory locks do not survive PgBouncer).                                                                                                       |
| 2026-08-02 | **Brevo** replaces Google Workspace SMTP for transactional email                                             | Owner supplied Brevo credentials. Uses Brevo's HTTP API, not the SMTP relay: it returns a `messageId` synchronously (needed by `EmailLog` in Phase 10) and holds no long-lived socket.                                                                                                                                                    |
| 2026-08-02 | **argon2id** for passwords, via `@node-rs/argon2`                                                            | Prebuilt Rust bindings — no native build toolchain needed on Windows. The verifier also accepts the Phase 1 seed's scrypt hashes and rehashes on login, so no seeded account had to be invalidated.                                                                                                                                       |
| 2026-08-02 | Refresh token is `<sessionId>.<secret>`, stored hashed, rotated per use                                      | The clear session id is what makes reuse detection possible — a replayed, already-rotated token can be traced to its session and kill it. Without it, a stolen token is indistinguishable from a typo.                                                                                                                                    |
| 2026-08-02 | Refresh token in an httpOnly cookie; access token in a JS variable                                           | `localStorage` is readable by any injected script. A 15-minute token in memory is a far smaller prize than a 30-day one on disk.                                                                                                                                                                                                          |
| 2026-08-02 | `runAsSystem` **awaits its callback internally**                                                             | Prisma promises are lazy, so the natural spelling `() => prisma.x.find()` executed after the scope closed and was rejected. Fixing the helper beats asking every call site to remember `async () =>`. Note: it now always returns a Promise.                                                                                              |
| 2026-08-02 | Every sub-router mounted under an explicit path prefix                                                       | `router.use(subRouter)` with no path leaks that router's own middleware onto every request reaching it — this cost an hour of debugging a 401 that looked like a token problem.                                                                                                                                                           |
| 2026-08-02 | Impersonation issues **no refresh token** and blocks all writes                                              | A forgotten view-as tab must not become standing access, and an admin write under a customer's identity is indistinguishable in the logs from the customer doing it.                                                                                                                                                                      |
| 2026-08-02 | Lead stage transitions are an explicit map, not free movement                                                | The pipeline is a report as well as a workflow — a lead jumping NEW→SIGNED makes the conversion funnel lie.                                                                                                                                                                                                                               |
| 2026-08-02 | `ACTIVATED` is unreachable from the stage endpoint                                                           | It is a consequence of Phase 6 provisioning, not something asserted by dragging a card.                                                                                                                                                                                                                                                   |
| 2026-08-02 | Lead conversion creates a **PENDING** tenant only                                                            | Keeps "we won the deal" and "the customer has a working account" as two separately-authorised events.                                                                                                                                                                                                                                     |
| 2026-08-02 | Public and admin lead schemas are separate                                                                   | A shared schema would let a form on the public internet set its own owner and stage.                                                                                                                                                                                                                                                      |
| 2026-08-02 | New-lead email is fire-and-forget                                                                            | Proven correct in practice: Brevo rejected a send on an IP restriction and the lead was still captured.                                                                                                                                                                                                                                   |
| 2026-08-02 | `SIGNED` contracts are terminal and immutable; `bodySnapshot` freezes the text at send                       | A record that can be edited afterwards is not a record. Template edits must not change what a customer agreed to.                                                                                                                                                                                                                         |
| 2026-08-02 | The signing link is the credential — unauthenticated, hashed, single-use, expires with the offer             | The recipient is a prospect with no account; requiring one would invert the onboarding flow.                                                                                                                                                                                                                                              |
| 2026-08-02 | **pdfkit**, not Puppeteer, for documents                                                                     | ~300 MB of Chromium per deploy is a heavy price for headings and a pricing table. Cost is a restricted template syntax, validated on save.                                                                                                                                                                                                |
| 2026-08-02 | `storage.js` is a 3-function seam; local driver **refuses to boot in production**                            | Cloudinary lands in Phase 13 with no caller changes. Writing signed contracts to ephemeral disk is worse than failing loudly.                                                                                                                                                                                                             |
| 2026-08-02 | `renderPdf` (no storage) is separate from `generatePdf` (stores a version)                                   | Downloading a document must not add to its version history — that history exists to answer "what did we actually send them?".                                                                                                                                                                                                             |
| 2026-08-02 | Contract numbers are chosen **before** insert, with the unique index as arbiter                              | Inserting a placeholder and patching it meant every concurrent create collided on the placeholder.                                                                                                                                                                                                                                        |
| 2026-08-02 | Feature-flag **registry lives in code**, the matrix lives in data                                            | Keys are referenced by code and should be typo-catchable; which plan has which flag is a daily business decision. Unknown keys are rejected at the API, not stored.                                                                                                                                                                       |
| 2026-08-02 | Plan edit creates a new version **only when somebody is subscribed**                                         | A version per keystroke buries the real history; editing in place with live subscribers retroactively changes what they agreed to.                                                                                                                                                                                                        |
| 2026-08-02 | No active subscription ⇒ **no features at all**, not defaults                                                | Suspension has to actually remove capability.                                                                                                                                                                                                                                                                                             |
| 2026-08-02 | Plan entitlements memoised **per request**, never in a TTL cache                                             | Caching authorisation across requests means a downgrade keeps granting access until it expires.                                                                                                                                                                                                                                           |
| 2026-08-02 | Cashfree needs uppercase `plan_interval_type` and rejects parentheses in `plan_name`                         | Learned from the real sandbox, not the docs. Both would have been guesses otherwise.                                                                                                                                                                                                                                                      |
| 2026-08-02 | argon2 uses the **cheapest legal parameters in tests only**                                                  | The suite hashes hundreds of passwords across parallel workers; at 39 MiB each that killed Vitest workers twice. Test hashes are discarded and defend nothing. Production params unchanged.                                                                                                                                               |
| 2026-08-02 | Activation provisions in **one transaction**; API keys are issued outside it                                 | A half-provisioned tenant is worse than a retryable failure, but a rolled-back transaction must not invalidate a key already shown to somebody.                                                                                                                                                                                           |
| 2026-08-02 | The subscription amount comes from the **contract**, not the plan list price                                 | Negotiated enterprise deals must be billed what was actually signed.                                                                                                                                                                                                                                                                      |
| 2026-08-02 | New owners get a **set-password link**, never an emailed password                                            | A credential in an inbox is permanent; a single-use link is not. Reuses `PasswordResetToken` rather than a second implementation.                                                                                                                                                                                                         |
| 2026-08-02 | Offboarding deletes nothing; a separate sweep does, and it **defaults to a dry run**                         | The reversible and destructive halves must not be the same action.                                                                                                                                                                                                                                                                        |
| 2026-08-02 | `resolveTemplate` **refuses an ambiguous contract template**                                                 | It used to pick whichever active template sorted first — fine with one, silently wrong with two, and two is a normal state.                                                                                                                                                                                                               |
| 2026-08-02 | Vitest uses `pool: forks` and test files **never call `$disconnect()`**                                      | Worker threads share the parent heap and died under Prisma+argon2+pdfkit; a manual disconnect raced the engine shutdown. `singleFork` is wrong — it shares module state across files.                                                                                                                                                     |
| 2026-08-02 | **Kimi-K3 (TokenRouter, free) is a fallback/background model, not the primary chat model**                   | Tested live: quality is good (refusals, RAG grounding with citations, JSON mode all correct) but latency ranged 1.7s–51s for identical prompts and ~13% of requests timed out past 180s. It is a reasoning model and thinking cannot be disabled (400 from the API) — `reasoning_effort: low` is mandatory. Credentials are in `LLM_5_*`. |
| 2026-08-02 | **No card data ever touches the platform** — hosted checkout only                                            | PCI scope is avoided, not managed. There is no endpoint that accepts a card number and there should never be one.                                                                                                                                                                                                                         |
| 2026-08-02 | The **invoice number is the Cashfree order id**                                                              | Makes order creation idempotent for free. A duplicate returns 409, which is handled by fetching the existing order — not an error.                                                                                                                                                                                                        |
| 2026-08-02 | `amountPaidMinor` is **recomputed from payment rows**, never incremented                                     | Webhooks arrive twice and out of order; recomputation converges, incrementing accumulates.                                                                                                                                                                                                                                                |
| 2026-08-02 | Webhooks always answer **200 after a valid signature**                                                       | A non-2xx makes the gateway retry a permanent failure forever. The log and reconciliation are what recover it.                                                                                                                                                                                                                            |
| 2026-08-02 | Suspension for non-payment lives in a **scheduled sweep**, not the webhook                                   | Cutting a customer off is a consequence of elapsed time, not of one declined charge.                                                                                                                                                                                                                                                      |
| 2026-08-02 | Tax is **basis points** with a single `Math.round` at the end                                                | Truncation under-charges by a paise on every invoice; floats produce 5999.940000000001.                                                                                                                                                                                                                                                   |
| 2026-08-02 | `src/config/env.js` **freezes the environment on first import**                                              | A variable set in a `beforeAll` is too late — the frozen copy has the old value. Test env vars belong in `tests/setup.js`.                                                                                                                                                                                                                |
| 2026-08-02 | **Upgrades apply now, downgrades at period end**                                                             | An immediate downgrade removes features already paid for _and_ leaves us owing money. `effective: 'immediate'` forces it and issues a credit note.                                                                                                                                                                                        |
| 2026-08-02 | A pending plan change **never touches `planVersionId`**                                                      | Entitlement is read through it, so a scheduled downgrade must not take features away early.                                                                                                                                                                                                                                               |
| 2026-08-02 | **`cancelledAt` ≠ `endedAt`**                                                                                | One records the request, the other the last day of service. Conflating them takes away access already paid for.                                                                                                                                                                                                                           |
| 2026-08-02 | `SERVING_STATUSES` (incl. CANCELLED) vs `LIVE_STATUSES` (MRR)                                                | A customer who cancelled is not future revenue but is still a customer — using the wrong list hides their own subscription from them.                                                                                                                                                                                                     |
| 2026-08-02 | Credit is an **append-only ledger**, applied as a Payment (`gateway: 'credit'`)                              | A stored balance has nothing to rebuild it from; as a discount it would wrongly reduce the taxable amount.                                                                                                                                                                                                                                |
| 2026-08-02 | `immediate` is **absent** from the tenant cancel schema, not defaulted false                                 | No client bug or crafted request can cost a customer access they paid for.                                                                                                                                                                                                                                                                |
| 2026-08-02 | Scheduler is **off by default** and refuses without `REDIS_URL` in production                                | Two instances with a naive cron double-bills everyone. No billing beats double billing.                                                                                                                                                                                                                                                   |
| 2026-08-02 | `addMonths` **clamps** to month end                                                                          | `setMonth` turns Jan 31 into Mar 3, and the billing day never recovers.                                                                                                                                                                                                                                                                   |
| 2026-08-02 | **`tests/setup.js` parses `.env` but never applies it**                                                      | Loading it puts real credentials in the test process and the services then make live calls — the Phase 7 flakiness, reintroduced. Only `TEST_DATABASE_URL` is taken; everything else is blanked.                                                                                                                                          |
| 2026-08-02 | Test env defaults use `\|\|=`, not `??=`                                                                     | A placeholder line (`FOO=`) sets the empty string, which `??=` leaves alone and `env.js` then discards — a default that looks applied and is not.                                                                                                                                                                                         |
| 2026-08-02 | **Two independent git repos**, not one with two folders                                                      | They deploy onto separate servers. Each must clone, install and run on its own, so nothing is shared at build time — the ESLint rule block and `.prettierrc.json` are duplicated on purpose.                                                                                                                                              |
| 2026-08-02 | Migrations run **in-process at boot** (`src/lib/migrate.js`)                                                 | A separate release step gets forgotten, skipped on rollback, or configured on one platform and not another — and the symptom is a column-not-found error an hour later, not "migrations did not run". `migrate deploy` only; `migrate dev` can reset the database.                                                                        |
| 2026-08-02 | `postinstall: prisma generate`                                                                               | The Prisma client is generated code, not a published package. Without this a fresh `npm ci && npm start` on a server fails at the first import.                                                                                                                                                                                           |
| 2026-08-02 | `.gitattributes` with `eol=lf` in both repos                                                                 | Prettier is configured `endOfLine: lf` and CI runs on Linux; a Windows checkout otherwise rewrites every file to CRLF and `format:check` fails on files nobody touched.                                                                                                                                                                   |
| 2026-08-08 | Invoice PDF prints **PROFORMA** until supplier GST details are configured                                    | A document headed "TAX INVOICE" without a GSTIN cannot be used for input tax credit, and the customer finds out at audit.                                                                                                                                                                                                                 |
| 2026-08-08 | Tax is **divided**, never recomputed, for the PDF                                                            | Recomputing from the rate can land a paise from the stored figure and make the document disagree with the database.                                                                                                                                                                                                                       |
| 2026-08-08 | **pdfkit built-in fonts have no ₹** (U+20B9)                                                                 | It silently renders as `¹`. Money on invoices reads `Rs. 39,999.00`. Found by looking at a rendered PDF, not by a test.                                                                                                                                                                                                                   |
| 2026-08-08 | pdfkit **auto-paginates below the bottom margin**                                                            | Writing a footer into that margin adds a blank page, then the loop footers the page it caused. Zero the margin for the duration.                                                                                                                                                                                                          |
| 2026-08-08 | `PAST_DUE` **counts in MRR**; trials never do                                                                | Excluding dunning makes MRR drop and recover with every expired card — that describes the processor, not the business. Trials have paid nothing.                                                                                                                                                                                          |
| 2026-08-08 | Churn denominator is the base at **window start**                                                            | Including customers who joined during the window makes a fast-growing month look like a retention win.                                                                                                                                                                                                                                    |
| 2026-08-08 | Margin reports `costDataAvailable: false` rather than 100%                                                   | Not measuring and measuring 100% look identical in a number.                                                                                                                                                                                                                                                                              |
| 2026-08-08 | CSV cells starting `=` `+` `-` `@` get a **tab prefix**                                                      | Excel executes them as formulas, and the attacker controls the field by typing their own company name. Quoting does not help — Excel unquotes first.                                                                                                                                                                                      |
| 2026-08-08 | Charts are **hand-drawn SVG**, y-axis pinned to zero                                                         | 400 KB of library for a polyline; and a non-zero baseline makes 2% look like a cliff.                                                                                                                                                                                                                                                     |
| 2026-08-08 | **Every email goes through `sendTemplatedEmail`**                                                            | Six services each had their own HTML and four had their own copy of the same layout. One path means one layout, a log row, retries and suppression.                                                                                                                                                                                       |
| 2026-08-08 | The `EmailLog` row is written **before** the send                                                            | "We have no record of that email" is the worst answer to "did you email me", and logging after success produces exactly that when it matters.                                                                                                                                                                                             |
| 2026-08-08 | **Transactional mail is never suppressible**, checked inside `isSuppressed`                                  | Somebody who unsubscribed from everything must still get their invoice and be able to reset their password. Checking at call sites means a future caller gets it wrong.                                                                                                                                                                   |
| 2026-08-08 | Email **category comes from the code registry**, not the database row                                        | It decides who may opt out; letting an admin reclassify marketing as transactional by editing a template is the abuse the split prevents.                                                                                                                                                                                                 |
| 2026-08-08 | **Handlebars escaping breaks URLs**: `?token=abc` → `?token&#x3D;abc`                                        | A browser decodes it so the HTML link works, but the plain-text part of every email carried a dead link. Use `{{safeUrl x}}`, which also blocks `javascript:` schemes.                                                                                                                                                                    |
| 2026-08-08 | Unsubscribe is a **GET with no authentication**, guarded by an HMAC                                          | It is clicked from a mail client by somebody not logged in. A login wall produces spam complaints instead of unsubscribes.                                                                                                                                                                                                                |
| 2026-08-08 | A forged unsubscribe token returns the **same message** as a malformed one                                   | Otherwise the endpoint confirms which addresses exist on this platform.                                                                                                                                                                                                                                                                   |
| 2026-08-08 | Template preview renders in a `sandbox=""` **iframe**                                                        | The body is HTML an admin typed; `dangerouslySetInnerHTML` would execute it with the console session.                                                                                                                                                                                                                                     |
| 2026-08-08 | Internal notices send **once per recipient**, not one to a shared `to`                                       | A shared `to` exposes the internal distribution list in every copy and collapses five deliveries into one log row.                                                                                                                                                                                                                        |
| 2026-08-09 | **Emitting an event is not sending anything**                                                                | The emitter states a fact; `notification.service.js` decides who hears it and how. Routing changes without touching the twenty places that emit.                                                                                                                                                                                          |
| 2026-08-09 | The `NotificationEvent` row is written **first, unconditionally**                                            | Writing it after a successful fan-out means the events most worth investigating — the failed ones — have no row.                                                                                                                                                                                                                          |
| 2026-08-09 | Every fan-out channel is wrapped **separately**                                                              | A webhook endpoint being down must not stop the in-app notification, and neither must turn a committed payment into a 500.                                                                                                                                                                                                                |
| 2026-08-09 | The event catalog is the **floor** for preferences, not a default                                            | Otherwise an admin enables WEBHOOK on an ADMIN-scoped event and posts internal business to a customer endpoint.                                                                                                                                                                                                                           |
| 2026-08-09 | **SSE, not WebSockets**, and the stream may drop messages                                                    | Traffic is one-way. Every notification is a database row before it is published, so a drop costs latency, not information.                                                                                                                                                                                                                |
| 2026-08-09 | `X-Accel-Buffering: no` is what makes SSE work behind nginx                                                  | Without it the proxy buffers and the client sees nothing until the buffer fills — invisible in development.                                                                                                                                                                                                                               |
| 2026-08-09 | Webhook signature puts the **timestamp inside the signed material**                                          | Signing the body alone lets a captured delivery replay forever.                                                                                                                                                                                                                                                                           |
| 2026-08-09 | `assertDeliverableUrl` is an **SSRF guard**, not a format check                                              | A tenant controls the URL and the server fetches it; `169.254.169.254` would read cloud credentials. Redirects are not followed either.                                                                                                                                                                                                   |
| 2026-08-09 | **Prisma cannot upsert a compound unique containing nulls**                                                  | `upsert` throws on the system-default row. `findFirst` then create-or-update; Postgres would not have enforced it either, since NULL is distinct from NULL.                                                                                                                                                                               |
| 2026-08-09 | `EventSource` cannot send an `Authorization` header                                                          | The stream is opened with `fetch`, so the reconnect is hand-written — and gives up after four tries, leaving the 60s poll to carry on.                                                                                                                                                                                                    |
| 2026-08-02 | **The test suite never calls a live payment gateway** — Cashfree credentials are blanked in `tests/setup.js` | `plans.test.js` was firing ~30 live HTTPS calls per run, some in flight at teardown, which was the main cause of the long-running "Worker exited unexpectedly" flakiness. A suite that depends on a third party fails for reasons that are not ours. Combined with `teardownTimeout: 30s`, six consecutive runs are clean.                |

---

## 5. Environment / accounts status

| Service                           | Status             | Note                                                                                                                                                                                |
| --------------------------------- | ------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **NeonDB (app database)**         | ✅ live            | `ep-aged-sea-azs90dgj`, ap-southeast-1. Migrated + seeded. Pooled URL for the app, direct URL for migrations.                                                                       |
| Local Postgres (Docker)           | ✅ running         | pgvector image on host port **5433**. Used **only** as the integration-test database.                                                                                               |
| Local Redis (Docker)              | ✅ running         | Port 6379. Backs rate limiting today; queues from Phase 13.                                                                                                                         |
| **Brevo (email)**                 | ✅ key supplied    | HTTP API. Sender must be verified in the Brevo account or sends are rejected.                                                                                                       |
| **NVIDIA NIM (LLM + embeddings)** | ✅ key supplied    | Failover chain in `env.llmModels`; embeddings `nv-embedqa-e5-v5` @ 1024 dims. Wired in Phases 17–18.                                                                                |
| **Cashfree (sandbox)**            | ✅ live            | Plan sync + orders + hosted checkout verified against the real sandbox. ⚠ `CASHFREE_WEBHOOK_SECRET` is still blank — **live webhooks are rejected until it is set** (deliberately). |
| Cloudinary                        | ⏳ not provisioned | Phase 13 blocker only.                                                                                                                                                              |
| Cloudflare                        | ⏳ not provisioned | Phase 30.                                                                                                                                                                           |
| Vision / STT keys                 | ⏳ blank           | Optional; Phase 15.                                                                                                                                                                 |

> ⚠️ The Neon, Brevo, NVIDIA and Cashfree credentials in `backend/.env` were supplied over chat.
> They work and nothing is blocked, but **rotate them before anything real runs on them.**

Nothing above blocks Phase 3.

---

## 6. Open questions

1. **Currency / tax** — INR-only with GST, or multi-currency? Affects Invoice line items and the
   Cashfree integration. _Assumed for now:_ INR (`paise`), GST fields present but nullable.
2. **E-signature provider** (Phase 4) — embedded vendor (DocuSign/Zoho Sign) or generate-PDF +
   signed-upload? _Assumed for now:_ generate-PDF + upload, with a `SignatureProvider` seam.
3. **Telephony provider** (Phase 21) — Twilio vs Plivo vs Exotel (India numbers). Undecided.
4. **Data residency** — any tenant contract requiring India-only storage? Affects Neon region choice.
5. **Replacement LLM chain** (found in Phase 28). The NVIDIA endpoint lists 83 models; the Phase 28
   planner was verified against `nvidia/nemotron-3.5-lightning-30b-a3b` with
   `mistralai/mistral-large-4-1t-a52b` as fallback, by overriding the env for one run only. Which
   models to put in `.env` (and re-testing chat/RAG quality on them) is the owner's call.
   The embedding model should be checked at the same time.

---

## 7. Current state

- **Phase 0 — Foundations:** ✅ complete. Only Cloudinary and Cloudflare remain unprovisioned.
- **Phase 1 — Core schema:** ✅ complete. 37 tables, isolation enforced and tested.
- **Phase 2 — Auth & access control:** ✅ complete. All 12 modules; see `phase-02-authentication.md`.
- **Phase 3 — Admin leads & onboarding pipeline:** ✅ complete. See `phase-03-leads-pipeline.md`.
- **Phase 4 — Contracts management:** ✅ complete. See `phase-04-contracts.md`.
- **Phase 5 — Plans & pricing configuration engine:** ✅ complete. See `phase-05-plans-pricing.md`.
- **Phase 6 — Tenant provisioning & activation engine:** ✅ complete. See `phase-06-provisioning.md`.
- **Phase 7 — Billing core (Cashfree payments):** ✅ complete. See `phase-07-billing.md`.
- **Phase 8 — Subscription lifecycle management:** ✅ complete. See `phase-08-subscriptions.md`.
- **Phase 9 — Invoicing & revenue dashboard:** ✅ complete. See `phase-09-invoicing.md`.
- **Phase 10 — Email notification system:** ✅ complete. See `phase-10-email.md`.
- **Phase 11 — In-app & cross-channel notifications:** ✅ complete. See `phase-11-notifications.md`.
- **Phase 12 — Customer dashboard shell & tenant settings:** ✅ complete. See `phase-12-tenant-dashboard.md`.
- **Phase 13 — AI Training Studio: file upload infrastructure:** ✅ complete. See `phase-13-file-uploads.md`.
- **Phase 14 — AI Training Studio: document parsing pipeline:** ✅ complete. See
  `phase-14-document-parsing.md` and `docs/training-formats.md`.
- **Phase 15 — AI Training Studio: media pipeline (image, audio, video):** ✅ complete. See
  `phase-15-media-pipeline.md`. Images work with no configuration (Tesseract); audio and video
  need `STT_*` set, and video also needs ffmpeg.
- **Phase 16 — AI Training Studio: webpage & HTML ingestion:** ✅ complete. See
  `phase-16-web-ingestion.md`. Every `DataSourceType` now has a way in.
- **Phase 17 — RAG Core: chunking, embeddings & vector database:** ✅ complete. See
  `phase-17-rag-core.md` and `docs/rag-architecture.md`. The ingestion pipeline now runs to
  `INDEXED`; there are no unregistered stages left.
- **Phases 18–27** (orchestration, persona, chat, voice, WhatsApp, email channel, database
  connector, widget, public API + SDKs, docs portal): ✅ complete — see the git history of both
  repos. Phase docs were written for 18–20 only; 21–27 have none (catch-up item). Two open ends:
  26.08 (publishing the SDKs) is blocked on registry accounts and the real API host; 27.08 (running
  doc samples against staging) is partial until a staging deployment exists.
- **Phase 28 — Reports Generator:** ✅ complete (2026-11-15). See `phase-28-reports.md` and
  `docs/reports.md`.
- **Phase 29 — Usage metering & AI cost monitoring:** ✅ complete (2026-11-15). See
  `phase-29-usage-cost.md` and `docs/cost-model.md`.
- **Phase 30 — Security hardening & compliance:** ✅ code complete (2026-11-16), with 30.01
  (Cloudflare) blocked on an account and 30.11/30.12 partly operational. See `phase-30-security.md`
  and `docs/security.md` §12 for the pre-launch checklist.
- **Phase 31 — Support ticket system:** ✅ complete (2026-11-16). See `phase-31-support.md` and
  `docs/support-sla.md`.
- **Phase 32 — QA, load testing, deployment & launch readiness:** ✅ code complete (2026-11-16).
  See `phase-32-launch.md`, `launch-readiness.md`, `docs/load-testing.md`, `docs/operations.md`.
  **All 33 phases are built; nothing is deployed.** What remains is the owner's list in
  `launch-readiness.md` §5 (host, LLM chain, credential rotation, accounts, decisions).
- Test suite (2026-11-16): **1,433 backend + 247 frontend**, plus the load suite (`npm run test:load`), all green. The digest flake in
  `notifications.test.js` was fixed in Phase 31 (DB/app clock skew). The search-latency test in
  `retrieval.test.js` can still fail under full-suite load and passes alone. Frontend builds.
- ⚠️ **The configured LLM chain is dead** (found 2026-11-15): all four `LLM_n_MODEL` values in
  `backend/.env` are retired (410) or not available to the account (404). Chat, RAG, voice and
  reports all fail until it is replaced — see open question 5.
- Two independent git repos: `backend/` and `frontend/`. Nothing deployed.
- **Phase 38 — Bots (visual flow builder):** ✅ built (2026-11-17), the first of the owner's
  "Turbodev-style" customer features. See `phase-38-bots.md`.
- **Phase 39 — Inbox:** ✅ built (2026-11-17), the owner's task 2. See `phase-39-inbox.md`.
  Intervene and spam both stop the bots and the agent from replying.
- ⚠️ **Neon dev DB drift (2026-11-17):** it was already missing migrations phase28/31/32; a
  `prisma db push` during Phase 38 then synced it to the current schema. `migrate deploy` there
  will now fail on phase28/31/38 (objects exist) — fix with `prisma migrate resolve --applied`
  for each, then run phase32's SQL by hand. Never `db push` without overriding **both**
  `DATABASE_URL` and `DIRECT_URL` — the schema's `directUrl` silently wins.

### Gotchas to remember

**Prisma promises are lazy.** The tenant-isolation extension runs at `await` time, not at query
build time. `runAsSystem` awaits internally so it is safe, but `runWithContext` cannot (Express
calls it with a synchronous `() => next()`), so awaiting a query outside that scope loses the
tenant. It fails closed with a `TenantIsolationError` — the right direction, but a confusing error
the first time.

**Mount every sub-router under an explicit path.** `router.use(subRouter)` with no path applies that
router's `router.use(...)` middleware to _every_ request that reaches it, not just its own routes.
This produced a 401 on the impersonation endpoint that looked entirely like a token bug.

**Tests must never touch a live third party.** Cashfree is switched off in `tests/setup.js`. If a
new phase adds a provider, blank its credentials there too — in-flight requests at worker teardown
produce crashes that look like anything but a network call.

**Prisma's `contains` does not escape LIKE metacharacters.** It is parameterised, so there is no
injection — but the parameter lands inside `ILIKE '%' || $1 || '%'`, and a `%` in the search term
therefore matches every row. Any new search must run its term through `escapeLike`
(`src/services/tenant-overview.service.js`) or repeat the bug.

**Role and plan are separate questions with separate status codes.** `403` means "not you"
(`requireTenantRole`); `402` means "not on this plan" (`assertFeature`). Collapsing them tells an
Owner they lack permission when what they lack is the feature.

**`emitEvent(type, payload, { tenantId })`** — three arguments, with the tenant id in the _options_.
Calling it as `emitEvent(type, { tenantId, payload })` does not throw: the event is logged as
"emitted without a tenantId" and silently dropped. This cost a whole notification path in Phase 13.

**Never enforce a quota on a number the client sent.** The upload flow checks the claimed size to
decide whether to sign, then checks again against the size the storage provider reports. The first
check is a courtesy; only the second is enforcement.

**`Number(null)` is `0` and passes `Number.isFinite`.** Any formatter guarding "missing" must test
for `null`/`undefined` explicitly, or a missing file size renders as "0 B" and an unstarted job as
"0ms".

**The ingestion pipeline's stages are registered by import side effect.** `ingestion.service.js`
registers `SCANNING`; `parsing.service.js` registers `PARSING` and `CHUNKING`. Anything that runs
jobs must import both — `src/index.js` and `src/jobs/index.js` do, and so must any test that
exercises the pipeline, or it silently runs a shorter one depending on which file the worker loaded
first. `registeredStages()` says what is installed.

**In OOXML, `id` and `r:id` are different attributes on the same element.** A regex that treats the
namespace prefix as optional returns the wrong one, and nothing fails — in Phase 14 it numbered
every slide in a rearranged deck by creation order instead of presentation order. `attr()` matches a
name containing a colon exactly.

**A new quota column does nothing until it is in `PLAN_QUOTAS`.** `getQuota` builds its answer from
that list in `src/config/feature-flags.js`, and a key that is missing resolves to `0` — which every
caller reads as _unlimited_. The limit then silently passes everything. Cost Phase 15 a working
duration cap that looked fine in the schema.

**`parseDocument` replaces the message of any error that is not marked `expose`.** The messages most
worth showing come from below the parsers — "install ffmpeg", "set STT_BASE_URL" — so those layers
wrap theirs in `exposeMessage()` (`src/parsers/parse-error.js`). Without it an operator is sent to
inspect a file when the problem is in the deployment's configuration.

**Passages and queries are embedded differently — cosine 0.84 for the same text.** `embedMany`
and `embedOne` require `inputType` and refuse to default, because getting it wrong throws nothing
and only shows up as answers that are quietly worse.

**An embedding model is not permanent.** Phase 17 opened by finding the configured one had reached
end of life three days earlier (`410 Gone`). Vectors from two models are not comparable, so
`Agent.embeddingVersion` exists: a new version is written alongside the old and made live by one
`UPDATE`. `EMBED_DIM` must match both the model and the `vector(2048)` column; it is asserted at
boot.

**pgvector cannot index a `vector` column above 2000 dimensions.** This model is 2048, so the
index is on a `halfvec` cast — and the query's `ORDER BY` must match that expression _exactly_ or
Postgres silently sequential-scans instead. Filtered searches also need
`hnsw.iterative_scan`, or a small namespace can have every candidate discarded.

**A URL a customer supplied must never be fetched without `src/lib/url-guard.js`.** Hostname
strings prove nothing — DNS is resolved, every answer is checked, every redirect hop is
re-validated, and IPv6 is expanded to groups because the URL parser rewrites `::ffff:127.0.0.1`
as `::ffff:7f00:1` and a regex sees nothing. The target is `169.254.169.254`.

**A stage that reads the stored file must check there is one.** Websites and pasted HTML have no
stored bytes; `SCANNING` died on every crawl until it skipped them.

**Never write literal invisible characters into source.** Non-breaking space, zero-width joiners and
the soft hyphen are indistinguishable from a space in every editor and diff, so a re-format or a
copy-paste turns the guard into a no-op and only the hashes notice. Use `\uXXXX` escapes — see
`normaliseWhitespace` in `src/parsers/parsed-document.js`.

**The test database is managed by `prisma db push`, not `migrate deploy`.** Its migration history
drifted long ago. After a schema change: `DATABASE_URL=$TEST_DATABASE_URL npx prisma db push`.
Neon takes `migrate deploy` normally.

**Kill stray dev servers before starting a new one.** A stale `node src/index.js` holding port
4000 makes a freshly started server exit while the old build keeps answering — which looks exactly
like new routes not existing.

**Brevo's API key has IP restrictions.** Sends fail with `401 unrecognised IP address` until the
sending IP is authorised at app.brevo.com/security/authorised_ips.

**Refresh must be single-flight on the client.** Refresh tokens rotate, so two concurrent refreshes
mean the second presents an already-exchanged token — which the backend correctly treats as theft
and punishes by killing the session. The api-client serialises them.

**A model provider retires models constantly.** Four of five configured chat models were `410 Gone`
by Phase 18, and the embedding model died the phase before. Probe every model before building on it,
treat `410` as permanent (retire it for the process — retrying adds a full timeout to every answer),
and record the date and verdict in `.env` next to the chain.

**Never trust a model's citation markers.** Parse `[n]`, validate against the passage list, drop
anything out of range. A citation to a document that was never retrieved is what makes a wrong
answer believable — worse than no citation at all.

**Grounding rules go after the customer's persona in the system prompt**, never before. The last
instruction wins, and the persona is text a customer can write anything into.

**Check a restricted topic on the question, not only on the answer.** A model that correctly refuses
still says "I can't discuss competitor pricing", which confirms the topic — and checking up front
saves a retrieval and a generation on a question that was always going to be blocked.

**Retrieval finding nothing must skip the model entirely.** Asking a model to answer from an empty
context costs money and produces exactly the invention the score threshold exists to prevent.

**Conversation memory is a replay window, never a summary.** A summary is the model's own paraphrase
in the context, and the agent will quote it as if it were sourced.

**The bag-of-words embedding fake has no semantics.** Tests using it must word questions from the
passages' own vocabulary; a correct paraphrase scores zero and looks like a retrieval bug. Retrieval
_quality_ is measured against the live model and recorded in `docs/rag-architecture.md`.

**Express 4 has no `req.signal`** — that is Express 5. Passing it reads as wired-up cancellation
while always being `undefined`.

**`tests/setup.js` blanks credentials but not model names.** The developer's own `.env` chain leaks
into the suite, so a test asserting on the chain must set `LLM_*_MODEL` itself or it passes or fails
depending on whose machine ran it.

**Immutable versions plus a live pointer, never "the latest row".** `agent.livePromptConfigId` is
the record of which persona answers, the same shape as `agent.embeddingVersion`. Reading "the newest
published version" instead makes rollback a lie: the UI shows v1 live, the history looks right, and
the agent keeps answering as v2. Test it by asserting on what the agent _says_, not on the pointer.

**Validate the merged document, not the patch.** An editor that PATCHes single fields as somebody
types sends `{ personaName }` with no prompt in it — validating the patch rejects every partial save
with "a persona needs a prompt".

**A new draft seeds from what is live, not from defaults.** Otherwise changing one field silently
reverts the other nine to values the customer never chose.

**Attribute a publish to whoever published it.** Copy the draft's content into a new row rather than
renumbering the draft in place; the draft's `createdById` is whoever started it.

**Per-field problems belong in `error.details`, not in the message.** One banner covering everything
wrong with a form is a banner nobody reads.

**Preview must run the real code path.** A parallel "preview" implementation is a demo, and the gap
shows up the moment a customer publishes. `answerQuestion` takes a `config` override for this.

**Never assert a global metric in a shared test database.** Platform-wide percentages depend on
every row every other suite left behind, so the test passes or fails on unrelated work. Assert on
the scenario's own deltas. (`revenue.test.js` churn was fixed this way in Phase 19.)

**The test database accumulates fixtures.** Suites that fail or are interrupted never run their
`afterAll`, so tenants, plans and subscriptions pile up — hundreds of them — slowing every run and
coupling any global-metric assertion to junk. Worth clearing periodically with
`DATABASE_URL=$TEST_DATABASE_URL npx prisma db push --force-reset` when it gets bad.

**Streaming plus guardrails: hold back, never retract.** Release nothing until it has been checked as
part of a longer buffer, holding back as many characters as the longest restricted topic. A
"discard that" event means the restricted text was already displayed and relies on the client
honouring a retraction. Assert on the concatenation of deltas _sent_, not on the final answer — a
broken hold-back still produces a correct final result.

**Failover must stop once a token has been sent.** Splicing a second model's answer onto a
half-finished first one reads as an answer and contradicts itself mid-sentence.

**Parse SSE from a buffer, never per chunk.** A JSON frame gets cut in half at an arbitrary byte
under load. Per-chunk parsing works in development and corrupts in production. Applies on both the
server and the browser side.

**Three headers decide whether streaming survives deployment:** `X-Accel-Buffering: no`,
`Cache-Control: no-transform`, `Content-Encoding: identity` — plus a comment-line heartbeat, because
a load balancer closes a connection with no bytes on it.

**Once a 200 has been sent there is no status code left.** Anything that should be a 404 has to be
resolved _before_ the stream opens, or the client gets a successful response carrying an error event.

**JSON-encode SSE data.** A raw newline inside a `data:` line ends the event early and splits one
message into two malformed ones.

**Validate ownership before writing, not only before answering.** `openConversation` created a row
for another workspace's agent and only then failed — nothing leaked, but the row lied about who
talked to whom.

**`null` is not `undefined` for an optional Zod field.** `z.string().uuid().optional()` rejects
`null`, so a client that sends an unset id as `null` gets a 422 on the first request only.

**An async generator does not start until its first `next()`.** So
`runWithContext(ctx, () => generator(...))` hands back a generator with the context already unwound,
and every query inside runs unscoped. Iterate inside the context.

**Guard `scrollIntoView` with `?.()`, not just `?.`** — it is missing from jsdom and some embedded
webviews, and an auto-scroll that throws takes the whole component down.

**Clean up in `afterEach` before asserting in it.** An assertion that throws first skips the cleanup
below it, and the _next_ test fails on stale data instead of on its own behaviour.

**`z.coerce.boolean()` must never touch a query string.** It is `Boolean(value)`, and
`Boolean('false')` is **true** — so `?immediate=false` cancels a subscription immediately. Three of
these were live before Phase 21 found them. Use `queryBoolean()` from `src/schemas/query.js`, and
`bool()` from `env.js` for environment variables.

**`'.!?'.includes('')` is true.** `String.prototype.includes('')` always returns true, so a
`while` loop testing `text[i] ?? ''` never terminates at the end of a string. Test the character
itself.

**A regex that cannot match at a position skips forward and loses text.** `[^.!?]+([.!?]+(?=\s|$))`
fails on "₹1.50" and silently matches from _after_ the stop — "The fee is ₹1" disappears. Scan
character by character when nothing may be dropped.

**Ask for consent before opening the microphone, not after.** "We started listening and will stop if
you object" is not consent. On telephony that means the announcement is the first `<Say>` in the
answer markup; in a browser it means before `getUserMedia` is called at all.

**A phone number carries no tenant.** Routing an inbound call to "the default agent" eventually
connects one company's caller to another company's agent, and looks like a working line the whole
time. Name the agent explicitly or refuse the call.

**Decode µ-law before measuring loudness.** It is logarithmic: byte values have no linear
relationship to energy, so a detector measuring raw bytes ends every turn in the wrong place.

**Filter out the agent's own voice on a telephone line.** It is one channel, so the agent hears
itself, transcribes itself, and answers its own answer until the call runs away.

**Clean text before speaking it.** A voice reads `[1]` as "bracket one" and `**` as "asterisk
asterisk". `toSpokenChunks` exists for this.

**Render an error outside the state branch that caused it.** A call that failed to _open_ never
reaches the connected state, so an error rendered only there leaves a button that appears to do
nothing.

**`UsageRecord` is written by `recordUsage` in `usage.service.js`** — nothing wrote to it before
Phase 21, though Phase 9 has read it since it was built. Metering failures are logged, never thrown:
losing a minute of billing costs a rupee, failing the call costs a customer.

**WhatsApp's 24-hour service window is the rule that shapes the whole connector.** A business may
reply freely only within a day of the customer's last message; outside it only a pre-approved
template is delivered (Meta error `131047`). Check it before sending and explain it — a connector
that ignores it works perfectly in testing and fails on every overnight enquiry.

**One webhook URL serves every customer, so the tenant must be identified before the signature can
be checked.** The phone number id in the payload is the only link. A platform-wide secret would let
any connected customer forge messages for any other.

**Acknowledge a provider webhook before doing the work.** Meta retries anything slower than it likes,
and a retry storm multiplies whatever went wrong.

**A webhook has no tenant context.** Nothing has authenticated, so every tenant-scoped query is
denied by default — background work started from one must run inside `runWithContext({ tenantId,
actorType: 'END_USER' })`. This was a real bug: every WhatsApp reply failed until it was added.

**Claim a provider's message id with a unique constraint, not a read-then-write.** Two redeliveries
arriving together both pass a check and both get answered.

**`FIELD_ENCRYPTION_KEY` — AES-256-GCM, in `lib/field-crypto.js`.** Third-party credentials are
encrypted per field, versioned as `v1.<iv>.<tag>.<ciphertext>`. GCM's tag matters: without
authentication, an attacker who can write to the database can flip bits and get _different_
plaintext out. Connecting is refused when the key is missing rather than falling back to plaintext.

**A secret goes in and never comes back out.** Read paths report a field as set, nothing more —
masking ciphertext says nothing, and masking the real value would mean decrypting on every read.

**Validate required fields against the merged record, not the patch.** Same class of bug as Phase
19's draft: a customer editing a phone number cannot re-type a token they were never shown.

**Whatever a health check returns becomes public** — it is stored in `config`, which the hub shows.

**Prisma CLI's `.env` wins over a shell-set `DATABASE_URL`.** `DATABASE_URL=... npx prisma db push`
silently targets whatever `.env` says. Use `prisma db execute --url` for a specific database, and
check the "Datasource" line the CLI prints before trusting where a command went.

**Email loop protection is the most damaging thing to get wrong in this codebase.** Two
auto-responders answering each other send tens of thousands of messages overnight and get the
customer's domain blocklisted, and it cannot be undone. Never reply when `Auto-Submitted` is
anything but `no`, when `Precedence` is bulk/list/junk, when `X-Auto-Response-Suppress` is set, when
`List-Id`/`List-Unsubscribe` is present, when `Return-Path` is `<>`, when the local part is
`no-reply`/`MAILER-DAEMON`/`postmaster`, or when the sender is the mailbox itself — plus a volume
cap. And always set `Auto-Submitted: auto-replied` on outgoing, so the _other_ side's guard works.

**Match robot addresses on the whole local part.** `noreplyservices@agency.example` is a real
company; substring matching never answers them.

**An absent `Return-Path` is not an empty one.** Mail read over IMAP routinely has no return path —
treating that as a bounce blocks every message.

**Strip quoted history before asking the agent.** A reply carries the whole previous conversation;
sending it buries the question and makes retrieval match the quote rather than the new sentence.

**Thread on the root of `References`, not `In-Reply-To`.** The root is stable for the life of the
thread; `In-Reply-To` changes with every reply and splits one conversation into many.

**IMAP: use `\Seen`, not a remembered UID.** UIDs reset when a mailbox is migrated, and the
connector then replays everything or skips everything. Mark read only _after_ parsing, so an
unparseable message is retried rather than dropped.

**Poll mailboxes sequentially.** A burst of simultaneous IMAP connections from one IP is what gets a
provider to start rate-limiting an address that was working.

**A health check's return value is merged into `config`, never substituted for it.** `config` also
holds the customer's own settings, so replacing it turns a routine check into a silent reset — this
was a real bug: every mailbox lost `autoSend` on connect.

**Auto-send stays off until somebody turns it on**, and it is its own endpoint so it cannot ride
along with a password change. An answer the agent could not give is drafted even when auto-send is
on: in an inbox, "I do not know" is worse than the enquiry waiting for a person.

**Two similar cards on one page need `role="region"` and an `aria-label`.** For a screen reader
first, and it is what lets a test scope to one of them.

**A language model writing SQL against a customer's production database needs three independent
layers, and none may be trusted alone.** (1) Parse and check the statement — one SELECT, allow-listed
tables only. (2) A read-only transaction with a statement timeout, so the _server_ refuses a write.
(3) Verify the account is read-only rather than believing it. Test each with the others removed —
a layer that only works when the others do is not a layer.

**Run the lexical checks before the parser.** The parser is a dependency whose bugs become security
holes; semicolons outside literals, comments, null bytes and "does not start with SELECT" are wrong
shapes regardless of what any parser thinks.

**`SELECT … INTO` parses as a select and creates a table.** A statement-type check alone misses it.

**A read-only transaction does not stop `pg_read_file`, `dblink` or `load_file`** — reading a file
is a read. Only the statement check can.

**In a SQL AST, a column reference carries a table name too** — `SELECT c.name FROM customers c`
gives a node with `table: 'c'`, the alias. Only `FROM` entries are tables; recording aliases refuses
every aliased join.

**A CTE named after a real table is not that table.** The parser's flat table list loses the
distinction, so `WITH orders AS (SELECT * FROM salaries)` satisfies an allow-list entry for `orders`
while reading `salaries`. Walk the tree.

**An unqualified table name may match a qualified allow-list entry, but only when exactly one entry
has that name.** Two schemas with the same table means the reference is ambiguous — refuse rather
than guess which of a customer's tables to expose.

**Never probe write access with `CREATE TEMP TABLE`.** `TEMP` is granted to `PUBLIC` by default, so
a properly restricted account passes and the probe reports "writable" for everybody. Ask
`has_table_privilege` — not `information_schema.table_privileges`, which lists only _direct_ grants
and misses everything inherited through a role.

**`node-sql-parser` is CommonJS.** `import { Parser }` throws under plain Node; Vitest's transform
hides it, so the failure appears only when the server boots. Default-import and destructure.

**Prisma's introspection queries differ per engine.** Passing a parameter to a Postgres statement
with no placeholder is a bind error, not a no-op.

**A public key is a different kind of thing from a secret, and hashing it is theatre.** A widget key
lives in the page source of a customer's public website. Presenting it once and hashing it means
somebody who loses their snippet must re-issue the key and re-edit their site, in exchange for
nothing — the control on a widget key is the domain lock, not secrecy. It is stored in the clear on
the widget's own `Integration` row, and the hash still drives authentication so every key type takes
the same code path.

**Do not overload a field that a lookup runs on.** Storing the whole key in `keyPrefix` for widget
keys looked tidy and broke every widget request: `authenticateApiKey` queries
`keyPrefix = plaintext.slice(0, 16)`, which cannot match a full-length value. The failure was a 404
from a route that had nothing wrong with it.

**Normalising away `www.` silently widens a domain lock.** The matcher already treats a registered
`example.com` as covering `www.example.com`, so stripping the prefix on the way in turns "only the
www site" into "the bare domain and every subdomain of it" — a permission nobody granted. It also
lists a domain back to the customer that is not the one they typed.

**A public route has no tenant context, so every scoped query inside it is denied.** Same shape as
the WhatsApp webhook bug: wrap the work in `runWithContext({ tenantId, actorType: 'END_USER' })`
once the key has resolved the tenant. Anything reached from outside the authenticated API needs
this, and the failure is a 500 rather than anything that names the cause.

**CORS is not an access control for an embed.** These routes answer `Access-Control-Allow-Origin: *`
because the callers are customers' own websites and there is no list of those to configure. CORS
stops a _page_ reading a response, not a server making a request; `Origin` — which a browser sets
and a page cannot forge — is what the check is actually on, and a request with no `Origin` is
refused.

**A test that queries by text will collide with the prose explaining that text.** The card's help
line names `example.com` while the list of registered domains contains it. Give the list an
`aria-label` and scope the query — better for a screen reader, and the test then asserts on the
list rather than on whatever happens to be on the page.

**A "coming soon" list has to be deleted when the last item ships.** A permanently empty card, or
one still naming a phase that has landed, reads as breakage.

**A public API contract is frozen by a test, not by a document.** `public-api.test.js` asserts the
exact _key set_ of every response — a missing field fails and an unexpected one fails too. The
second half is that nothing in `public-api.service.js` returns a Prisma record; every response goes
through a named presenter. Without both, the usual thing happens: somebody adds a column, a
presenter grows a field, and an integration sees something nobody designed.

**Do not build a frozen surface on a shaper the dashboard owns.** `listDataSources` shapes rows for
a list screen and is free to change with it — and it carries no timestamps, so the public presenter
was returning nulls for `createdAt`. The public API reads its own explicit column list.

**`answered: false` must be a 200.** The agent declining to guess is the product working. A 4xx
would make every SDK throw on a correct refusal, every integration would learn to catch and ignore
it, and that is how a real error gets swallowed six months later.

**A router mounted at `/` must attach its middleware per route, never with `router.use`.** Otherwise
every unmatched path in the whole API answers 401 instead of 404, which reads as a broken token and
sends somebody hunting through their credentials for a routing mistake. `identify` is per-router in
this codebase, not global — a new router that forgets it gets a 401 on a perfectly good key.

**An SDK must not retry a network failure.** A 429 or a 5xx means the request was refused; a timeout
or a dropped socket means it may have _arrived_. Retrying that could mean two answers and two
charges for one question. All three SDKs retry the first and never the second.

**Never let a plaintext key into the query cache.** It exists for one render. Cached data is
re-read, persisted by devtools, and outlives the dialog that needed it — the mutation returns it and
the component holds it in state until unmount.

**An interleaved measurement is the only fair one.** The retrieval latency test measured ten bulk
searches and then five small ones, so a load spike during the first block inflated one side only —
it failed in a full suite run and passed alone, reporting a ratio that said nothing about the code.
Alternating the two puts both samples through the same machine. An absolute millisecond budget
measures whoever's laptop is running the suite; keep one only as a loose smoke alarm.

**Publishing to a public registry is not a build step.** A version number, once taken, can never be
reused and a package name, once claimed by someone else, is gone. Phase 26 wrote the SDKs and the
release process and deliberately published nothing — the names, the real API host and the tokens
are the business's decisions to make first.

**Documentation drifts silently, and only a test stops it.** The docs landing page had been
documenting `@agent-platform/sdk` and `client.chat({ agentId, message })` — a package and a method
that have never existed. Nobody noticed because nothing checked. Every sample now lives in one
module and a test asserts each method named in one exists on a shipped SDK and each path exists in
the OpenAPI document.

**Generate the reference from the schemas the server validates with.** A hand-written spec is a
second description of the API: wrong within a month, and wrong in the worst way, because it looks
authoritative. `/v1/openapi.json` is built from the same Zod schemas `validate()` runs, and
`openapi.test.js` reads the routes off the Express router — so an endpoint added without being
documented, or documented after being removed, fails the build.

**A schema converter must throw on what it does not recognise.** Emitting `{}` for an unknown Zod
construct publishes a spec saying "this field accepts anything", and somebody builds against it. A
failing build is the cheaper outcome.

**A "try it" console is the one part of a docs site that can do damage.** It refuses `sk_live_`
before the request is built — a live key there would spend the customer's quota and appear in their
real transcripts as though a customer had asked. It is offered on reads and on chat only: a button
that deletes somebody's documents from a public page is not a feature, however it is labelled. The
key is never stored anywhere.

**Read the implementation before documenting it.** The webhook page's header name, signature
format, tolerance and retry schedule were all read out of `webhook.service.js`. A webhook page that
gets the signing scheme slightly wrong costs every reader an afternoon.

**In-browser search beats an index for a corpus this small.** A few dozen sections match in under a
millisecond with no service to run and nothing that can go stale — which is the usual failure of
docs search, answering from the index of a version no longer deployed. The endpoint half of the
corpus is built from the live OpenAPI document, so a new endpoint is searchable the moment it
deploys.

**A model must not write SQL against the platform's own database** (Phase 28). `$queryRaw` bypasses
the tenant-isolation extension. Workspace reports have the model fill in a JSON plan over a fixed
catalog, and `compilePlan` builds the SQL with the tenant filter inside every dataset's `FROM`.
Anything new that reads platform data from model output should follow the same shape.

**Do not let a model do date arithmetic.** Asked for "this quarter" on 15 November, a real model
answered August–October. `referenceRanges()` in `report-planner.service.js` computes the named
ranges and the prompt hands them over; the model only picks one.

**Test prompts against a real model before calling them done.** Scripted replies prove the pipeline,
not the prompt. The first live run of the report planner failed two of five reasonable questions;
two rules (`normaliseDraft`) and three examples in the prompt took it to seven of seven.

**Meter in the library, not in the feature** (Phase 29). Every model call goes through `lib/llm.js`
and every embedding through `lib/embeddings.js`; that is where tokens are counted, through the
`lib/metering.js` seam (a library must not import a service). A new feature that calls a model is
metered without anyone remembering to. Work outside a request names its tenant with
`withMeteringTenant`.

**Never store a per-call cost in an integer column.** One call costs a fraction of a paisa. Raw usage
records carry tokens and the model; the rollup prices a day per model and rounds once.

**A dependency in front of every request must fail soft** (Phase 30). The Redis-backed rate limiter
sat in front of all of `/v1`; when Redis went away every request became a 500 and an unhandled
rejection stopped the process. Anything shared that every request touches needs a degraded mode and
a test that runs it with the dependency down.

**Do not run `npm audit fix` blind.** It "fixed" an advisory by downgrading the Prisma CLI below the
client. Upgrade package by package and read the lockfile diff.

**New routes are covered automatically or not at all.** Validation coverage and the HTTP isolation
sweep read the live router (`tests/helpers/route-table.js`); a route added without a schema, or with
an id the sweep cannot fill, fails the build.

**Never compare a database timestamp with the app's clock without slack** (Phase 31). Rows stamped
by Postgres `now()` and a filter built from `new Date()` disagree by the skew between two machines —
5 ms against the local container, more against a managed database. That was the notifications
digest flake for several phases. Either stamp the time in the app, or allow tolerance.

**Sequential tests cannot see concurrency bugs** (Phase 32). 1,424 green tests missed four
defects that the first load run found in minutes: duplicate webhooks each sending a receipt, a
wrong field name that made Prisma drop a filter (`id: undefined` matches any row), a query plan
that only goes quadratic on stale statistics, and a rate limit keyed differently than documented.
Any new write path that a client or a gateway can call twice at once needs a concurrent test.

**Prisma treats `undefined` in `where` as "no filter".** A typo in a field name does not fail; it
widens the query. Guard ids with `requireId()` (`src/lib/errors.js`) on any path that looks a row
up by an id handed over from another function.

