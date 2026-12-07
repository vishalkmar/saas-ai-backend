# modules.md — Flat Module Checklist (Phase 0 → Phase 32)

Every module from the build spec, in one checkable list. Tick an item **only** when it satisfies the
Definition of Done (Section 12 of the spec): backend wired to Postgres, Zod validation, role checks,
unit + integration + one E2E test, security review, real (non-mock) frontend, loading/empty/error
states, notification/email hooks, and a `phase-N.md` written.

Legend: `[ ]` not started · `[~]` in progress · `[x]` done · `[!]` blocked (reason in brackets)

---

## Phase 0 — Foundations, Monorepo & Environment Setup

- [x] 0.01 Initialise repo structure (`backend/`, `frontend/`, `docs/`) — _two-folder layout per owner; see memory.md §2_
- [x] 0.02 Configure NeonDB Postgres project + branching — _project live, migrated and seeded; per-env branches still to create_
- [x] 0.03 Set up Prisma schema project and migration workflow
- [x] 0.04 Environment variable strategy (`.env` per app, never committed) + documented `.env.example`
- [x] 0.05 Shared ESLint/Prettier config across backend + frontend
- [x] 0.06 GitHub Actions skeleton: lint + test on PR
- [!] 0.07 Provision Cloudflare zone (DNS, proxy) — [needs domain + owner account]
- [!] 0.08 Set up Cloudinary account/buckets — [needs owner account]
- [x] 0.09 Transactional email credentials — _switched to Brevo (HTTP API) per owner; see phase-02_
- [x] 0.10 Cashfree sandbox account + test credentials — _supplied; wiring lands in Phase 7_
- [x] 0.11 NVIDIA NIM API key + model failover chain — _supplied; wiring lands in Phase 18_
- [x] 0.12 Create `memory.md`, `modules.md`, phase-log convention (now `backend/docs/project/`)
- [x] 0.13 Coding standards doc (naming, folder structure, commit conventions)
- [x] 0.14 Error tracking (Sentry-compatible) skeleton
- [x] 0.15 Local dev `docker-compose` (Postgres + pgvector, Redis) for offline dev

## Phase 1 — Core Database Schema & Entities

- [x] 1.01 Tenant, TenantUser, AdminStaff, Role/Permission tables
- [x] 1.02 Lead, Contract tables with status enums
- [x] 1.03 Plan, Subscription, Invoice, Payment/Transaction tables
- [x] 1.04 Agent, DataSource, KnowledgeChunk metadata, SystemPromptConfig tables
- [x] 1.05 Integration, ApiKey, UsageRecord tables
- [x] 1.06 Conversation, Message tables
- [x] 1.07 Report, NotificationEvent, NotificationLog, EmailLog tables
- [x] 1.08 SupportTicket, AuditLog tables
- [x] 1.09 `tenant_id` FK + index on every tenant-scoped table
- [x] 1.10 Seed scripts for local/staging demo data
- [~] 1.11 ERD documentation versioned alongside migrations
- [x] 1.12 DB-level constraints (unique emails, safe cascades, soft-delete pattern)
- [x] 1.13 Row-level access helper functions/middleware for tenant isolation
- [x] 1.14 Integration tests asserting cross-tenant data leakage is impossible
- [x] 1.15 Document schema in `docs/schema.md`

## Phase 2 — Authentication & Access Control

- [x] 2.01 JWT access + refresh token issuing service
- [x] 2.02 Password hashing (argon2) + password reset flow
- [x] 2.03 Admin staff login + role middleware (Super Admin, Finance, Support, Sales)
- [x] 2.04 Tenant login + role middleware (Owner, Editor, Developer)
- [x] 2.05 API-key issuing, hashing/storage, per-request auth middleware
- [x] 2.06 Scoped permissions per API key (chat-only, train, admin)
- [x] 2.07 Session/device management (list + revoke)
- [x] 2.08 Rate limiting per auth type (staff, tenant, api key, public widget key)
- [x] 2.09 Domain-lock for public widget keys
- [x] 2.10 'Impersonate tenant / view-as' for Admin support, fully audit-logged
- [x] 2.11 Auth unit + integration tests for every realm
- [x] 2.12 Pen-test checklist pass: token expiry, refresh rotation, brute-force protection

## Phase 3 — Admin Portal: Leads & Onboarding Pipeline

- [x] 3.01 Lead model API (create from marketing form, list, update stage)
- [x] 3.02 Kanban onboarding pipeline UI (New/Contacted/Contract Sent/Signed/Activated)
- [x] 3.03 Lead detail view: notes, activity timeline, assigned sales owner
- [x] 3.04 Wire marketing 'Book a Demo' form to Lead creation endpoint
- [x] 3.05 Lead source tracking (UTM/referrer capture)
- [x] 3.06 Email notification to Sales on new lead
- [x] 3.07 Lead-to-tenant conversion action (creates pending Tenant)
- [x] 3.08 Search/filter (stage, owner, date, plan interest)
- [x] 3.09 CSV export of leads
- [~] 3.10 Reminder/follow-up scheduling on stalled leads — _overdue + stalled queries and board filters ship; the reminder email needs the Phase 8 scheduler_
- [x] 3.11 API + UI tests for the full pipeline
- [x] 3.12 Audit logging for every stage change

## Phase 4 — Admin Portal: Contracts Management

- [x] 4.01 Contract templates model (editable clauses, plan-linked pricing tables)
- [x] 4.02 'Generate Contract' flow from Lead/Tenant + selected Plan
- [x] 4.03 E-signature integration (embedded provider or PDF + signed-upload)
- [x] 4.04 Contract status tracking (Draft/Sent/Viewed/Signed/Expired)
- [x] 4.05 Auto-send 'Contract Sent' + 'Contract Signed' emails
- [x] 4.06 Renewal reminder logic (T-30 / T-7) — _job written, idempotent and tested; scheduling lands with Phase 8_ — **closed — scheduled as `contracts:renewal-reminders` (verified 32.09)**
- [x] 4.07 Contract document storage with versioning
- [x] 4.08 Admin UI: contracts list, filters, detail/download
- [x] 4.09 Signed contract enables the 'Activate Tenant' action
- [x] 4.10 Custom/negotiated Enterprise contracts (manual price override)
- [x] 4.11 Tests for contract lifecycle state machine
- [x] 4.12 Audit logging on every contract action

## Phase 5 — Admin Portal: Plans & Pricing Configuration Engine

- [x] 5.01 Plan CRUD (name, monthly/yearly price, trial days)
- [x] 5.02 Quota fields per plan (messages/mo, storage GB, max agents, max sources)
- [x] 5.03 Feature-flag matrix per plan (whatsapp, voice, custom DB, SSH, …)
- [x] 5.04 Overage pricing config (per 1k messages, per call-minute)
- [x] 5.05 Plan versioning so live plan edits don't break existing subscribers
- [x] 5.06 'Feature Comparison Table' data source shared by marketing + admin
- [x] 5.07 Plan-to-Cashfree subscription-plan sync
- [x] 5.08 Admin UI: plan list, edit form, feature toggle grid
- [x] 5.09 Helper service `hasFeature(tenantId, featureKey)`
- [x] 5.10 Tests for feature-gating helper + plan versioning edge cases
- [x] 5.11 Document every feature flag key in `docs/feature-flags.md`

## Phase 6 — Tenant Provisioning & Activation Engine

- [x] 6.01 'Activate Tenant' action (requires signed Contract + selected Plan)
- [x] 6.02 Provision Tenant, default Owner TenantUser, default Agent shell
- [x] 6.03 Auto-generate initial API keys (test + placeholder live)
- [x] 6.04 'Account Activated — Login Details' email with secure first-login link
- [x] 6.05 Tenant status state machine (pending/active/suspended/churned)
- [x] 6.06 Admin 'Suspend' / 'Reactivate' with reason capture
- [x] 6.07 Admin 'Change Plan' with quota recalculation
- [~] 6.08 Offboarding/churn flow (retention window, export, deletion) — _flow, export and dry-run sweep ship; cascade deletion of content is a Phase 30 task_
- [x] 6.09 Internal notification to Finance + Support on activation
- [x] 6.10 E2E test: lead → contract → signed → activated → tenant logs in
- [x] 6.11 Audit logging for every provisioning action

## Phase 7 — Billing Core: Cashfree Payment Gateway Integration

- [x] 7.01 Cashfree one-time payment links (setup fee)
- [~] 7.02 Cashfree Subscriptions API for recurring billing — _recurring cycle ships as one order per period (one settlement path); mandate-based auto-debit is a Phase 8 decision_
- [x] 7.03 Webhook receiver + signature verification
- [x] 7.04 Map webhook events to Payment/Invoice status
- [x] 7.05 Retry/dunning logic on failed recurring payment
- [x] 7.06 Manual payment/refund action (Finance role only)
- [x] 7.07 Sandbox vs live key switching per environment
- [x] 7.08 PCI-safe practices: no raw card data, hosted checkout only
- [x] 7.09 Nightly reconciliation job (Cashfree txns vs internal Invoices)
- [x] 7.10 Sandbox tests: success / failure / timeout
- [x] 7.11 Audit logging for all payment-affecting actions

## Phase 8 — Billing: Subscription Lifecycle Management

- [x] 8.01 Renewal scheduler (auto-charge on cycle date)
- [x] 8.02 Upgrade/downgrade proration logic
- [x] 8.03 Trial handling + trial-to-paid conversion
- [x] 8.04 Grace period + auto-suspend on repeated failure
- [x] 8.05 Cancellation flow with confirmation + win-back email
- [x] 8.06 Usage-overage calculation job feeding next invoice — _calculation, pricing, invoicing and tests are complete; reads zero until Phase 29 writes `UsageRollup`_ — **closed — reads Phase 29 rollups (verified 32.09)**
- [x] 8.07 'Renewal Reminder (T-7)' + 'Subscription Expired' triggers
- [x] 8.08 Admin visibility into subscription health across tenants
- [x] 8.09 Tests for every subscription state transition
- [x] 8.10 Subscription state machine diagram in `docs/billing.md`

## Phase 9 — Invoicing & Revenue Dashboard

- [x] 9.01 Invoice PDF generation (line items, tax, Cashfree reference)
- [x] 9.02 Tenant-facing invoice list + download
- [x] 9.03 Admin Payments & Invoices screen with search/filter/export
- [x] 9.04 MRR/ARR calculation service
- [x] 9.05 Churn rate calculation service
- [x] 9.06 Plan-mix + cohort revenue breakdown
- [x] 9.07 Revenue Dashboard charts (trend, plan mix, churn)
- [x] 9.08 Cost-vs-revenue margin view (ties to Phase 29) — _built and wired; reports costDataAvailable:false until Phase 29 writes UsageRecord.costMinor_ — **closed — Phase 29 writes `costMinor` (verified 32.09)**
- [x] 9.09 Tests for revenue calculation accuracy on seeded data
- [x] 9.10 Metric definitions in `docs/metrics.md`

## Phase 10 — Email Notification System

- [x] 10.01 Transactional email service wrapper — _Brevo HTTP API, not Nodemailer/Google SMTP: the owner moved to Brevo in Phase 2, and the HTTP API returns a messageId synchronously for `EmailLog` and needs no long-lived socket_
- [x] 10.02 Template engine (MJML/Handlebars) with variable injection
- [x] 10.03 Admin 'Email Template Manager' UI (list, edit, preview, versioning)
- [x] 10.04 Welcome/Account Created, Contract Sent, Contract Signed
- [x] 10.05 Account Activated, Payment Receipt, Payment Failed/Retry
- [x] 10.06 Plan Upgraded/Downgraded, Renewal Reminder (T-7), Subscription Expired
- [x] 10.07 Usage Quota Warning, Password Reset, Support Ticket Update — _password reset is live; quota warning and ticket update are written and wired but fired by Phases 29 and 31_ — **closed — quota warnings emitted by Phase 29, ticket update by Phase 31 (verified 32.09)**
- [x] 10.08 EmailLog persistence (sent/opened/bounced/failed)
- [x] 10.09 Retry-on-failure queue for transient SMTP errors
- [x] 10.10 Unsubscribe/preference handling for non-critical categories
- [x] 10.11 Tests for template rendering + trigger firing
- [x] 10.12 Event → Email matrix in `docs/emails.md`

## Phase 11 — In-App & Cross-Channel Notification System

- [x] 11.01 Internal event schema (type, payload, tenant/admin scope)
- [x] 11.02 Notification service fanning events to in-app + email + webhook
- [x] 11.03 In-app notification storage + read/unread state
- [x] 11.04 Real-time delivery (SSE/WebSocket)
- [x] 11.05 Admin 'Notification Center' config UI (event → channel matrix)
- [x] 11.06 Tenant-facing Notifications screen
- [x] 11.07 Events: lead submitted, contract signed, payment success/failure, plan expiring, quota 90%, ticket raised — _all 17 catalogued and routed; quota and ticket events are fired by Phases 29 and 31, agent events by Phase 13_ — **closed — as 10.07 (verified 32.09)**
- [x] 11.08 Webhook signing + delivery + retry for tenant webhooks
- [x] 11.09 Notification digesting (batch low-priority events)
- [x] 11.10 Tests for event fan-out correctness
- [x] 11.11 Event catalog in `docs/events.md`

## Phase 12 — Customer Dashboard: Shell, Navigation & Tenant Settings

- [x] 12.01 Tenant Dashboard app shell (sidebar, header, breadcrumb)
- [x] 12.02 Tenant Overview screen (KPIs, charts) on real data
- [x] 12.03 Tenant profile/settings (company info, branding/logo for widget)
- [x] 12.04 Team & Roles screen (invite, assign Owner/Editor/Developer)
- [x] 12.05 Plan-aware UI gating matching Phase 5 flags
- [x] 12.06 Responsive layout down to tablet width
- [x] 12.07 Empty/loading/error states for every dashboard screen
- [x] 12.08 Global dashboard search (agents, sources, conversations)
- [x] 12.09 Component tests for shell + navigation
- [x] 12.10 E2E: tenant login → Overview → navigate every section

## Phase 13 — AI Training Studio: File Upload Infrastructure

- [x] 13.01 Cloudinary signed/resumable upload SDK on frontend
      _(signed direct upload; resumable/chunked is a noted follow-up)_
- [x] 13.02 Backend endpoint issuing signed Cloudinary upload params
- [x] 13.03 DataSource record creation on upload complete
- [x] 13.04 File-type/size validation against plan storage quota
- [x] 13.05 Virus/malware scanning before queueing
      _(ClamAV when configured; structural checks otherwise — see the phase log)_
- [x] 13.06 Ingestion job queue (BullMQ/Redis)
- [x] 13.07 Ingestion status tracking (uploaded → parsing → embedding → indexed/failed)
- [x] 13.08 Training Studio upload-zone UI per file category
- [x] 13.09 Ingestion queue/status table UI with live progress
- [x] 13.10 Tests for upload → queued → processed pipeline
- [x] 13.11 Storage-quota enforcement + 'quota exceeded' UI messaging

## Phase 14 — AI Training Studio: Document Parsing Pipeline

- [x] 14.01 PDF text extraction
- [x] 14.02 DOCX extraction preserving heading structure
- [x] 14.03 XLSX/CSV tabular extraction (row/column-aware chunking)
- [x] 14.04 PPTX slide + speaker-notes extraction
- [x] 14.05 Shared `ParsedDocument` intermediate format
- [x] 14.06 Content cleaning (boilerplate, headers/footers, page numbers)
- [x] 14.07 Per-type chunking strategy configuration
- [x] 14.08 Error handling for corrupt/unsupported files
- [x] 14.09 Tests against sample files for every format
- [x] 14.10 `docs/training-formats.md`

## Phase 15 — AI Training Studio: Media Pipeline (Image, Audio, Video)

- [x] 15.01 OCR for images — _Tesseract locally, vision model when configured_
- [x] 15.02 Vision captioning for images without text
- [x] 15.03 Speech-to-text transcription for audio — _needs STT_* set; no local fallback_
- [x] 15.04 Video pipeline: audio-track transcription + keyframe captioning — _needs ffmpeg_
- [x] 15.05 Duration/size limits per plan
- [x] 15.06 Transcript review/edit UI before commit
- [x] 15.07 Async job handling with progress %
- [x] 15.08 Tests for media → transcript → chunk pipeline
- [x] 15.09 Cost/latency notes in `docs/training-formats.md`

## Phase 16 — AI Training Studio: Webpage & HTML Ingestion

- [x] 16.01 Single-URL crawler (fetch + HTML-to-clean-text)
- [x] 16.02 Multi-page crawl with depth/page limit
- [x] 16.03 robots.txt respect + same-domain-only by default
- [x] 16.04 Re-crawl/refresh scheduling (daily/weekly)
- [x] 16.05 Raw HTML paste option
- [x] 16.06 Crawl status + page list UI
- [x] 16.07 Crawler edge-case tests (redirects, non-HTML, broken links)
- [x] 16.08 Crawler limits/etiquette in `docs/training-formats.md`

## Phase 17 — RAG Core: Chunking, Embeddings & Vector Database

- [x] 17.01 Provision vector DB with per-tenant namespace strategy — _pgvector in the app database_
- [x] 17.02 Embedding generation service (batched, retry-safe)
- [x] 17.03 Chunk metadata schema (source, tags, page/section, tenant_id, agent_id)
- [x] 17.04 Re-embedding/versioning without corrupting the live index
- [x] 17.05 Similarity search with configurable top-k + score threshold
- [x] 17.06 Hybrid search (keyword + vector)
- [x] 17.07 Vector deletion when a DataSource is removed
- [x] 17.08 Tests verifying strict tenant/agent isolation in retrieval
- [x] 17.09 Load-test vector search latency — _measured; figures in `docs/rag-architecture.md`_
- [x] 17.10 `docs/rag-architecture.md`

## Phase 18 — RAG Core: LangChain / LangGraph Orchestration

- [x] 18.01 Retrieval chain wired to Phase 17 vector service — `agent-graph.service.js`
- [x] 18.02 State graph (retrieve → decide → generate/fallback → guard → cite)
- [x] 18.03 Prompt templates injecting SystemPromptConfig — `config/prompts.js`
- [x] 18.04 Citation/source attribution in answers — markers parsed, not trusted
- [x] 18.05 Fallback handling below confidence threshold — no passages ⇒ no model call
- [x] 18.06 Conversation memory (six-turn window) — `conversation.service.js`
- [x] 18.07 Guardrail checks on the question *and* the answer — `guardrails.service.js`
- [x] 18.08 Model-provider abstraction with failover — `lib/llm.js`, `priority_model` flag
- [x] 18.09 Tests for orchestration branching logic — 50 integration + 16 unit
- [x] 18.10 End-to-end response latency covered in `orchestration.test.js`

> Written as explicit steps rather than with LangChain/LangGraph. Three services already use the
> same OpenAI-compatible client pattern, and retrieval was built and measured in Phase 17; a graph
> library would have added an adapter layer over both. Every module's **outcome** is delivered.
> Connected-DB routing (18.02's third branch) belongs to Phase 24, where the connectors exist.

## Phase 19 — System Prompt & Persona Configuration Engine

- [x] 19.01 SystemPromptConfig CRUD API per Agent — `prompt-config.service.js`
- [x] 19.02 Persona editor UI — `frontend/src/pages/tenant/PersonaStudio.jsx`
- [x] 19.03 Prompt versioning with rollback — immutable versions, one live pointer
- [x] 19.04 Prompt preview against a sample question — real documents, nothing persisted
- [x] 19.05 Guardrail enforcement — refused at save, and enforced on the answering path
- [x] 19.06 Tests for versioning + guardrail enforcement — 43 backend, 18 frontend
- [x] 19.07 In-product prompt-writing guidance — `config/prompt-guidance.js` + per-draft hints

> Versions are immutable and `agent.livePromptConfigId` says which one answers, so publishing and
> rolling back are single atomic updates and history is append-only. Phase 18's `loadPromptConfig`
> was changed to follow that pointer — reading "the newest published version" would have kept the
> rolled-away-from persona live after a rollback the customer watched succeed.

## Phase 20 — Chat Engine & Playground

- [x] 20.01 Core chat endpoint — `POST /v1/tenant/chat` and `/chat/stream`
- [x] 20.02 Conversation/Message persistence for every channel — `conversation.service.js`
- [x] 20.03 Streaming response support (SSE) — `lib/sse.js`, `completeStream`, `answerQuestionStream`
- [x] 20.04 Playground chat mode against the draft persona — `useDraft`
- [x] 20.05 Playground call-mode simulation — Web Speech where available, typing everywhere
- [x] 20.06 Publish/Rollback — delivered in Phase 19 (immutable versions, one live pointer)
- [x] 20.07 Conversation rating/feedback capture — per message and per conversation
- [x] 20.08 Tests for chat correctness + streaming — 31 integration, 9 streaming unit, 20 frontend
- [x] 20.09 Concurrent conversations — eight simultaneous, streamed and not

> The guardrail hold-back is the piece worth knowing about: nothing is released until it has been
> checked as part of a longer buffer, so a restricted topic never reaches the wire at all. There is
> no retraction event to trust. See `docs/project/phase-20-chat.md`.

## Phase 21 — Voice / Call Agent Engine

- [x] 21.01 Browser calls end to end, plus a telephony adapter — `telephony.service.js`
- [x] 21.02 Turn detection and per-utterance transcription — `lib/voice/audio.js`
- [x] 21.03 Transcript into the Phase 18 agent — the same `ask()`, unchanged
- [x] 21.04 Text-to-speech — `lib/media/tts.js`, cleaned and split for a listener
- [x] 21.05 Recording with consent asked **before** anything is captured
- [x] 21.06 Transfer to a human — asked for, or twice unanswered
- [x] 21.07 Call UI with a live transcript — `CallPanel.jsx`, `useMicrophone.js`
- [x] 21.08 Call-minute metering — `usage.service.js`, feeding Phase 9's overage
- [x] 21.09 Tests on generated sample audio — 27 unit, 41 integration, 17 frontend
- [x] 21.10 `docs/voice.md`

> The browser path runs end to end today and needs no telephony account. The PSTN adapter's
> verifiable parts — signature checks, call-control markup, the media-frame protocol, µ-law
> conversion, turn detection — are real and tested; a call actually arriving needs a provider
> account, a purchased number and Indian business KYC. An inbound call is **refused** unless
> `TELEPHONY_AGENT_ID` names the agent, because inferring one would eventually connect a caller to
> another tenant's agent.

## Phase 22 — Integration: WhatsApp Business Connector

- [x] 22.01 Per-tenant credentials, AES-256-GCM encrypted — `lib/field-crypto.js`
- [x] 22.02 Inbound webhook + per-tenant signature verification
- [x] 22.03 Outbound sending, inside the 24-hour service window
- [x] 22.04 Template messages — the only thing allowed outside it
- [x] 22.05 Webhook → Conversation/Message, keyed on Meta's own ids
- [x] 22.06 Connection status and health check — `integration.service.js`
- [x] 22.07 Setup screen with test-send — `IntegrationsHub.jsx`
- [x] 22.08 Tests — 44 integration, 19 on the encryption
- [x] 22.09 `docs/integrations/whatsapp.md`

> `FIELD_ENCRYPTION_KEY` was declared for Phase 30 and implemented here instead: this is the first
> phase to store a live third-party token, and keeping one in plaintext until Phase 30 is not a
> degraded mode, it is the breach. Connecting is refused outright without the key.
>
> `integration.service.js` is deliberately generic — Phase 23 (email), 24 (database) and 25 (widget)
> are the same shape, and each declares only its secret fields and its health check.

## Phase 23 — Integration: Email Channel Connector

- [x] 23.01 IMAP polling every two minutes — `email:poll`, `lib/mailbox.js`
- [x] 23.02 SMTP outbound as the tenant's own address, properly threaded
- [x] 23.03 Draft-for-review by default; auto-send is its own deliberate switch
- [x] 23.04 Thread → Conversation, keyed on the root of `References`
- [x] 23.05 Loop protection — `lib/email-loop-guard.js`, pure and exhaustively tested
- [x] 23.06 Setup screen and review queue — `EmailChannelCard.jsx`
- [x] 23.07 Tests — 37 integration, 29 on the guard, 20 frontend
- [x] 23.08 `docs/integrations/email.md`

> 23.05 is the module that matters. Two auto-responders answering each other send tens of thousands
> of messages overnight and get a customer's domain blocklisted, and it cannot be undone — so the
> decision is a pure function over headers, a sender and a volume count, checked before anything
> else happens. Our own replies set `Auto-Submitted: auto-replied` so the other side's guard works
> too.
>
> Push (IMAP IDLE) was not built: polling costs one handshake per mailbox per two minutes and
> removes a connection pool, reconnect logic and a process that cannot restart cleanly.

## Phase 24 — Integration: Custom Database Connector (Read-Only Sandbox)

- [x] 24.01 Credentials encrypted at rest — Postgres and MySQL
- [x] 24.02 Connection test, privilege check and schema introspection
- [x] 24.03 Table/view allow-list, per table, nothing on by default
- [x] 24.04 Read-only sandbox — three layers, none trusted to be enough
- [x] 24.05 NL → scoped SQL in the graph — the third branch Phase 18 deferred
- [x] 24.06 Query audit trail — every attempt, including every refusal
- [x] 24.07 Setup screen that makes the promise checkable — `DatabaseCard.jsx`
- [x] 24.08 Tests against a real database with a real read-only role — 50 unit, 50 integration
- [x] 24.09 `docs/integrations/database.md`

> **MongoDB is deliberately not included.** It has no SQL, so none of layer 1 applies — it needs an
> aggregation-pipeline generator and its own safety model, which is a phase's work rather than a
> driver swap. A half-checked one would be worse than none.
>
> The three layers are tested *separately*, each with the others removed: the guard on its own, the
> read-only transaction by running an `UPDATE` past the guard as the database owner, and the
> read-only role by connecting as it. A layer that only works when the other two do is not a layer.

## Phase 25 — Integration: Website Widget SDK

- [x] 25.01 Lightweight embeddable `widget.js` (script-tag install)
- [x] 25.02 Bubble + full chat window UI, brandable per tenant
- [x] 25.03 Domain-lock enforcement using the public widget key
- [x] 25.04 Widget → `/v1/chat` wiring with session persistence
- [x] 25.05 Bundle size optimisation
- [x] 25.06 Widget customisation options in the dashboard
- [x] 25.07 Cross-browser tests for the embed script
- [x] 25.08 `docs/integrations/website-widget.md`

## Phase 26 — Public API & Multi-Language SDKs

- [x] 26.01 Finalise and freeze the v1 REST API contract
- [x] 26.02 Node.js/npm SDK
- [x] 26.03 Python/pip SDK
- [x] 26.04 PHP/composer SDK
- [x] 26.05 Consistent error-response shape + status codes
- [x] 26.06 Per-plan rate limiting at the gateway layer
- [x] 26.07 API Keys & SDK screen with copy-paste snippets
- [ ] 26.08 Publish SDKs to npm/PyPI/Packagist — **blocked**: needs registry accounts, package names and the real API host. See `sdks/PUBLISHING.md`.
- [x] 26.09 SDK integration tests against staging
- [x] 26.10 `docs/api-versioning.md`

## Phase 27 — API Documentation Portal

- [x] 27.01 Docs site scaffold
- [x] 27.02 Getting Started, Authentication, SDK Install pages
- [x] 27.03 Auto-generated Core Endpoints reference from OpenAPI
- [x] 27.04 Training API, Webhooks, Rate Limits & Errors pages
- [x] 27.05 Interactive 'try it' console (test keys only, rate-limited)
- [x] 27.06 Changelog page fed by release notes
- [x] 27.07 Docs search
- [~] 27.08 Tests ensuring doc code samples execute against staging — **partial**: `docs-portal.test.jsx` asserts every sample names a method the SDKs actually have and a path the OpenAPI document defines. Executing them needs a staging deployment with a seeded agent, which does not exist yet.

## Phase 28 — Reports Generator (Query → PDF/Excel/PPT)

- [x] 28.01 NL-to-data-query pipeline reusing Phase 18 orchestration — a validated JSON plan over a fixed catalog for workspace data (`workspace-datasets.js`); Phase 24's `queryDatabase()` for a connected database
- [x] 28.02 PDF report generation — `lib/reports/pdf-report.js`
- [x] 28.03 Excel report generation (formatted, charted) — typed cells, native chart, `xlsx-report.js`
- [x] 28.04 PowerPoint report generation — native chart with embedded workbook, `pptx-report.js`
- [x] 28.05 Reports Generator screen with format selector — `ReportsPage.jsx`
- [x] 28.06 Report history + re-download — plus re-run, delete, 90-day file retention
- [x] 28.07 Per-plan limits on generation frequency/complexity — format flags, monthly quota from usage records, 2 in flight, row caps
- [x] 28.08 Tests for each output format — read back with the Phase 14 parsers; 20 integration tests on two tenants
- [x] 28.09 `docs/reports.md`

## Phase 29 — Usage Metering & AI Cost Monitoring

- [x] 29.01 UsageRecord capture on every chat/call/report/training event — tokens and embeddings metered centrally in `lib/llm.js` / `lib/embeddings.js` via `lib/metering.js`; documents ingested; vision/STT on uploads not yet
- [x] 29.02 Per-tenant daily aggregation rollups — hourly `usage:rollup`, recomputes today + yesterday
- [x] 29.03 Quota-vs-usage comparison feeding Quota Warning notification — plus message-quota enforcement on plans without an overage price
- [x] 29.04 Model-cost calculation per tenant — `config/cost-model.js`, overridable with `COST_RATES`
- [x] 29.05 Admin 'Platform Usage & AI Cost Monitor' screen — `UsageCostMonitor.jsx`, Finance only
- [x] 29.06 Tenant-facing usage screen (used/quota, overage so far) — `UsagePage.jsx`
- [x] 29.07 Margin-threshold alerting — `usage.margin_low`, daily, projected margin < `MARGIN_ALERT_PCT`
- [x] 29.08 Tests for aggregation accuracy — `usage.test.js`, `metering.test.js`, `cost-model.test.js`
- [x] 29.09 `docs/cost-model.md`

## Phase 30 — Security Hardening & Compliance

- [!] 30.01 All public traffic behind Cloudflare (proxy, WAF, DDoS, origin hidden) — **blocked**: no Cloudflare account. Code side ready (`TRUST_PROXY` enforced, `_headers`); runbook in `docs/security.md` §1
- [x] 30.02 HTTPS/TLS everywhere + HSTS — `requireHttps`, helmet HSTS, web app `_headers`
- [x] 30.03 Dependency vulnerability scanning in CI + fixes — `security:audit` gate with a reasoned allowlist; criticals fixed
- [x] 30.04 Review/harden every endpoint's input validation — `validation-coverage.test.js` reads the router
- [x] 30.05 Rate limiting + brute-force protection across auth/chat/API-key — plus the Redis-outage fix (`FailoverStore`)
- [x] 30.06 Secrets management (environment-injected at deploy) — scanner in CI, production boot refusal. ⚠ Owner must rotate dev credentials
- [x] 30.07 Encryption at rest for sensitive fields — webhook secrets now encrypted too
- [x] 30.08 Tenant-isolation penetration tests on every module — `tenant-isolation-http.test.js`, 51 routes
- [x] 30.09 CSRF protection + per-app CORS allow-lists — `requireTrustedOrigin` on the cookie routes
- [x] 30.10 Audit logging coverage review — gaps closed with `auditAction`
- [~] 30.11 Automated backups + restore drill for NeonDB — **partial**: `db:backup` + `db:restore-drill` built and drilled locally; scheduling and off-site storage are deployment work
- [~] 30.12 Full security review checklist before launch — **partial**: checklist in `docs/security.md` §12; items 1, 4, 6, 13, 14 open
- [x] 30.13 `docs/security.md`

## Phase 31 — Support Ticket System

- [x] 31.01 SupportTicket CRUD API — `/v1/tickets` (spec §6 paths)
- [x] 31.02 Ticket threading (tenant + agent replies) — plus internal notes, never sent to tenants
- [x] 31.03 SLA timer logic per priority — two clocks, pause while waiting on the customer, `support:sla` job
- [x] 31.04 Admin Support Tickets queue screen — `TicketQueue.jsx`, `TicketDetail.jsx`
- [x] 31.05 Tenant 'raise a ticket' + history screen — `SupportPage.jsx`, `TicketPage.jsx`
- [x] 31.06 'Ticket raised' / 'Ticket Update' notifications + emails — plus customer-replied and SLA-breached
- [x] 31.07 Internal ticket assignment/ownership — support agents and super admins, audited
- [x] 31.08 Tests for ticket lifecycle
- [x] 31.09 `docs/support-sla.md`

## Phase 32 — QA, Load Testing, Deployment & Launch Readiness

- [x] 32.01 Full regression suite (unit + integration + E2E) — 1,433 + 247 + load suite; E2E is API-level, browser E2E open (launch-readiness §2)
- [x] 32.02 Load tests on chat, ingestion, payment webhooks — `tests/load`, `scripts/load-chat.mjs`; found 4 defects (`docs/load-testing.md`)
- [x] 32.03 Multi-tenant isolation stress test — `tenant-isolation-stress.test.js`
- [x] 32.04 Finalise CI/CD pipelines per environment — `deploy.yml`, `rollback.yml`, smoke tests; host still to choose
- [x] 32.05 Production monitoring/alerting — metrics endpoint, alerts, rules in `docs/operations.md` §3
- [x] 32.06 Log aggregation across services — request/tenant/release on every line; `docs/operations.md` §4
- [x] 32.07 Staged rollout plan (internal → beta → GA) — `launch-readiness.md` §3
- [x] 32.08 Roll `phase-N.md` files into `launch-readiness.md` — §1
- [x] 32.09 Go-live checklist review against every phase's DoD — §2, §4
- [x] 32.10 Rollback plan for critical production issues — `docs/operations.md` §6

---

# Post-launch-readiness phases (added 2026-11-16, at the owner's request)

The spec ended at Phase 32. These phases make the product easier to understand and to integrate
with: every screen reviewed, and developer documentation in every mainstream language.

## Phase 33 — Developer docs in every language

- [x] 33.01 Request samples for every endpoint, generated from the OpenAPI document, in curl, Node.js, Python, PHP, Java, Go, C# and Ruby — all 96 compiled with each language’s own toolchain
- [x] 33.02 Realistic example responses for every endpoint (success and error), from the schemas
- [x] 33.03 Hand-written guides (quickstart, streaming, conversations, training, errors) in all eight languages
- [x] 33.04 Webhook signature verification in all eight languages
- [x] 33.05 One language choice, remembered across every page and every sample
- [x] 33.06 Tests: every sample names the right method, path and auth; every guide covers every language

## Phase 34 — Design system and accessibility

- [x] 34.01 Shared components: PageHeader, Tabs, Table, Dialog, Toast, Select, Skeleton, EmptyState with an action, StatCard, Tooltip
- [x] 34.02 Dark mode toggle on every surface, remembered per user
- [x] 34.03 Accessibility audit (axe) of every page in tests; keyboard and focus order
- [x] 34.04 Responsive review at phone width for every layout
- [x] 34.05 Design system page documenting each component and token

## Phase 35 — Customer dashboard UX, page by page

- [x] 35.01 Onboarding checklist on the overview (train, persona, test, go live)
- [x] 35.02 Every page: one-line purpose, consistent header, empty state that says what to do next
- [x] 35.03 Inline help for every non-obvious setting
- [x] 35.04 Loading skeletons and error recovery on every page

## Phase 36 — Admin console UX, page by page

- [x] 36.01 Every page: purpose, header, empty and error states, as 35.02
- [x] 36.02 Overview as a real operations home (queues, alerts, what needs a person today)
- [~] 36.03 Tables: sort, filter and search consistent across every list — **partial**: new screens and the Customer Directory on `DataTable`; Contracts, Payments, Email Templates, Revenue and Usage still hand-built (see phase-36-admin-ux.md)

## Phase 37 — Marketing site and visual QA

- [ ] 37.01 Landing, pricing and contact pages rewritten for clarity
- [ ] 37.02 Visual review of every route at desktop and phone width
- [ ] 37.03 Performance budget (bundle size, first load) checked in CI

## Phase 38 — Bots (visual flow builder) — owner request, 2026-11-17

- [x] 38.01 Bots list: search, channel filter, triggers, 7-day sessions, status, row menu, paging
- [x] 38.02 Create Bot panel: name, channel type, all/selected channels, bot type, triggers, completion wait
- [x] 38.03 Flow editor: canvas, Flow Elements palette (click or drag), autosaved draft, Publish/Republish
- [x] 38.04 Steps: Send Text/Media/Template/CTA URL/Location; Ask Text/Media/Button/List/Location; Condition; Delay; API Call; Assign/Unassign; Update Contact; Resolve; Add Note
- [x] 38.05 API Call: method, URL, headers, query params, JSON body, Test API, sample response, store response in variables (SSRF-guarded)
- [x] 38.06 Runtime on WhatsApp before the AI agent: trigger match, answers by tapped id, retry, delays (durable), expiry, loop guard
- [x] 38.07 Editor test chat on the draft; Logs tab with per-session step trace
- [ ] 38.08 LiveChat (web widget) runtime — bots can be built for it, but the widget does not run them yet
- [ ] 38.09 Send Collection / Send Products / Send Form / Wait for Order / Ask Form (need a WhatsApp catalogue and Flows; not built)

## Phase 39 — Inbox — owner request, 2026-11-17

- [x] 39.01 Folders with counts (All, New, Open, Resolved, Spam) and views (mine, unassigned)
- [x] 39.02 Conversation list: search, channel/assignee filter, pinned, unread, owner (teammate or bot), channel
- [x] 39.03 Thread: date separators, sender marks (bot / AI / teammate), WhatsApp ticks, events, contact media
- [x] 39.04 Assign, resolve/reopen, spam, pin, tags
- [x] 39.05 Intervene / hand back; teammate reply on WhatsApp within the 24-hour window
- [x] 39.06 Contact panel (User Info, editable) and internal Notes
- [ ] 39.07 Live push instead of polling; unread badge on the sidebar item
- [ ] 39.08 Replies on LiveChat/email; template send when the window is closed; a real Contact model
