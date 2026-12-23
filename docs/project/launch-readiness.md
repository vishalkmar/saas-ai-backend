# Launch readiness

The whole build in one place: what each phase delivered, what is still open, how the product goes
live in stages, and the checklist that has to be green before each stage. Phase 32 (modules
32.07–32.09). Written 2026-11-16.

**Summary.** The code is complete through Phase 32. Every test suite is green: 1,433 backend
tests, 247 frontend tests, and 6 load scenarios. **Nothing is deployed.** What stands between
this repository and a beta is mostly accounts and decisions that only the owner can make, listed
in §5. None of it is code.

## 1. What each phase delivered

| Phase | Area                                                                                   | Record                                                             | Open ends                                                                                               |
| ----- | -------------------------------------------------------------------------------------- | ------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------- |
| 0     | Foundations, repos, CI, docker-compose                                                 | `phase-00-foundations.md`                                          | Cloudflare and Cloudinary accounts (0.07, 0.08)                                                         |
| 1     | Core schema, tenant isolation                                                          | `phase-01-core-schema.md`, `docs/schema.md`                        | ERD versioning (1.11)                                                                                   |
| 2     | Auth, roles, API keys, impersonation                                                   | `phase-02-authentication.md`, `docs/auth.md`                       | —                                                                                                       |
| 3     | Leads and onboarding pipeline                                                          | `phase-03-leads-pipeline.md`                                       | Stalled-lead reminder email is not scheduled (3.10)                                                     |
| 4     | Contracts and e-signature                                                              | `phase-04-contracts.md`, `docs/contracts.md`                       | —                                                                                                       |
| 5     | Plans and pricing                                                                      | `phase-05-plans-pricing.md`, `docs/feature-flags.md`               | —                                                                                                       |
| 6     | Provisioning and activation                                                            | `phase-06-provisioning.md`                                         | Content deletion on churn (6.08)                                                                        |
| 7–9   | Billing, subscriptions, invoicing, revenue                                             | `phase-07…09`, `docs/billing.md`, `docs/metrics.md`                | Mandate-based auto-debit (7.02) is a product choice                                                     |
| 10–11 | Email, in-app and cross-channel notifications                                          | `phase-10`, `phase-11`, `docs/emails.md`, `docs/events.md`         | —                                                                                                       |
| 12    | Customer dashboard shell                                                               | `phase-12-tenant-dashboard.md`                                     | —                                                                                                       |
| 13–16 | Training studio: uploads, parsing, media, web                                          | `phase-13…16`, `docs/training-formats.md`                          | Audio and video need `STT_*` keys                                                                       |
| 17–18 | RAG core, orchestration and LLM failover                                               | `phase-17`, `phase-18`, `docs/rag-architecture.md`                 | **The configured LLM chain is dead** (§5)                                                               |
| 19–20 | Persona, chat                                                                          | `phase-19`, `phase-20`                                             | —                                                                                                       |
| 21–27 | Voice, WhatsApp, email channel, DB connector, widget, public API and SDKs, docs portal | git history; `docs/voice.md`, `docs/api-versioning.md`             | No phase docs for 21–27. SDK publishing (26.08) and staging-run doc samples (27.08) need a staging host |
| 28    | Reports generator                                                                      | `phase-28-reports.md`, `docs/reports.md`                           | —                                                                                                       |
| 29    | Usage metering and AI cost                                                             | `phase-29-usage-cost.md`, `docs/cost-model.md`                     | —                                                                                                       |
| 30    | Security hardening                                                                     | `phase-30-security.md`, `docs/security.md`                         | Cloudflare (30.01); backup scheduling (30.11)                                                           |
| 31    | Support tickets and SLA                                                                | `phase-31-support.md`, `docs/support-sla.md`                       | —                                                                                                       |
| 32    | QA, load, deployment, operations                                                       | `phase-32-launch.md`, `docs/load-testing.md`, `docs/operations.md` | Staging deploy and staging load run                                                                     |
| 48    | Usage, storage, plans, self-serve sign-up, Cashfree checkout, monitoring                | `docs/usage-platform/` (incl. `launch-readiness.md`)               | Cashfree sandbox walkthrough, plan sign-off, Neon migration (usage-platform launch-readiness §6–7)       |

## 2. Definition-of-done review (32.09)

The Definition of Done (spec §12, `modules.md` header) was checked against every phase.

| Criterion                                              | State                                                                                                                                                                                                   |
| ------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Backend wired to Postgres, Zod validation, role checks | ✅ Enforced by tests rather than by review: the validation-coverage, HTTP isolation sweep (54 routes) and audit-coverage suites fail on any route that skips them                                       |
| Unit + integration tests                               | ✅ 1,433 backend, 247 frontend                                                                                                                                                                          |
| One E2E test                                           | ⚠️ API-level end to end only: every flow is exercised over HTTP through the real app and database. There is **no browser E2E** (Playwright is not installed). Recommended before GA, not a beta blocker |
| Security review                                        | ✅ Phase 30. External penetration test still open (security.md §12 item 13)                                                                                                                             |
| Real frontend; loading, empty and error states         | ✅ Tested per page in `frontend/tests`                                                                                                                                                                  |
| Notification and email hooks                           | ✅ `docs/events.md` and `docs/emails.md` are checked against the code by tests                                                                                                                          |
| `phase-N.md` written                                   | ⚠️ Missing for 21–27. Their record is the git history                                                                                                                                                   |

Earlier partial items closed by later phases and verified in this review: 4.06 (renewal reminders
are scheduled as `contracts:renewal-reminders`), 8.06 and 9.08 (overage and margin read the
rollups Phase 29 writes), 10.07 and 11.07 (quota warnings are emitted by `usage-rollup.service.js`,
ticket updates by Phase 31). Still genuinely partial: 1.11, 3.10, 6.08, 7.02.

Under concurrency, Phase 32 found four defects that the sequential suite could not see. They are
described in `docs/load-testing.md`. Three are fixed. The fourth, the per-address rate limit, is a
decision for the owner (§5).

## 3. Staged rollout (32.07)

Each stage starts only when the checklist for it (§4) is green and the previous stage has run
for its minimum period **without a critical alert caused by the release**.

| Stage        | Who                                                                     | Minimum | Exit criteria                                                                                                                                                              |
| ------------ | ----------------------------------------------------------------------- | ------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 0 · Staging  | The team, test workspaces only                                          | 1 week  | Deploy and rollback each rehearsed once; staging load run (`scripts/load-chat.mjs`) meets its SLO; restore drill against a staging backup                                  |
| 1 · Internal | Our own workspace on production, real channels                          | 1 week  | No P1 incident; every scheduled job has succeeded at least once on production (`scheduled_job_last_success_timestamp_seconds`); a real Cashfree payment settled end to end |
| 2 · Beta     | 3–5 invited customers, hand-held onboarding, plan with priority support | 4 weeks | Support SLA met on ≥ 95 % of tickets; chat 5xx < 0.5 %; no cross-tenant incident; margin per tenant positive (`usage:margin`)                                              |
| 3 · GA       | Public sign-up                                                          | —       | Pen-test findings closed; browser E2E in CI; capacity re-measured on production-size data                                                                                  |

**Beta customers are chosen for low blast radius.** Pick customers who can tolerate a rollback,
are not regulated, and have no data-residency requirement until question 4 in `memory.md` §6 is
answered. Each one is told it is a beta.

**Rolling forward between stages is a configuration change, not a deploy.** The same build
serves every stage. Plans and feature flags (Phase 5) decide who sees what.

## 4. Go-live checklist

Status: ✅ done · ⚙️ configuration on the day · ⛔ blocked on the owner. "Stage" is the first
stage that needs it.

| #   | Item                                                                                                                      | Stage | Status |
| --- | ------------------------------------------------------------------------------------------------------------------------- | ----- | ------ |
| 1   | Hosting chosen for API and web app; `DEPLOY_HOOK_URL`, `API_URL`, `APP_URL` set per environment (`docs/operations.md` §5) | 0     | ⛔     |
| 2   | `production` GitHub environment with required reviewers, in both repositories                                             | 0     | ⚙️     |
| 3   | Staging Neon branch; staging never shares a database with production                                                      | 0     | ⚙️     |
| 4   | **Replacement LLM chain** in `LLM_n_MODEL`; chat and RAG quality re-checked on it                                         | 0     | ⛔     |
| 5   | Rotate every credential shared during development; clean `.env.example` (security §12 item 4)                             | 0     | ⛔     |
| 6   | `METRICS_TOKEN` set and scraped; the alert rules in operations §3 created                                                 | 0     | ⚙️     |
| 7   | `ALERT_WEBHOOK_URL` pointing at a channel someone reads                                                                   | 0     | ⚙️     |
| 8   | Log shipping from the host to the aggregator; one request found end to end by its `requestId`                             | 0     | ⚙️     |
| 9   | Deploy, smoke and rollback rehearsed on staging                                                                           | 0     | ⚙️     |
| 10  | Staging load run with the real model meets its SLO (`docs/load-testing.md`)                                               | 0     | ⚙️     |
| 11  | Cloudflare in front of API and web app; origin hidden (security §12 item 1)                                               | 1     | ⛔     |
| 12  | `TRUST_PROXY`, production `CORS_ORIGINS`, CSP `connect-src` narrowed (security §12 items 2–3)                             | 1     | ⚙️     |
| 13  | `FIELD_ENCRYPTION_KEY` generated, stored twice; webhook secrets encrypted (security §12 item 5)                           | 1     | ⚙️     |
| 14  | `CASHFREE_WEBHOOK_SECRET` set; Cashfree production credentials (security §12 item 6)                                      | 1     | ⛔     |
| 15  | Redis provisioned; scheduler on exactly one instance (security §12 items 7–8)                                             | 1     | ⚙️     |
| 16  | Daily off-site backups scheduled; a restore drill against a production backup (security §12 item 9)                       | 1     | ⚙️     |
| 17  | Brevo sender domain verified (SPF, DKIM) on the production domain                                                         | 1     | ⚙️     |
| 18  | `RATE_LIMIT_MAX` decided for single-server integrations (load-testing finding 4)                                          | 2     | ⛔     |
| 19  | Terms, privacy policy and data-processing agreement published; `COMPANY_*` legal fields set for invoices                  | 2     | ⛔     |
| 20  | Support rota covering the SLA hours promised in `docs/support-sla.md`                                                     | 2     | ⛔     |
| 21  | Data-residency decision (security §12 item 14)                                                                            | 2     | ⛔     |
| 22  | Cloudinary provisioned, or local storage on a persistent volume accepted for beta                                         | 2     | ⛔     |
| 23  | Independent penetration test (security §12 item 13)                                                                       | 3     | ⛔     |
| 24  | Browser E2E (Playwright) of sign-in, upload, chat and checkout, in CI                                                     | 3     | ⚙️     |
| 25  | Publish the SDKs (26.08); run the doc samples against staging (27.08)                                                     | 3     | ⛔     |
| 26  | CI security gates, validation, isolation and audit coverage green on both repositories                                    | 0     | ✅     |
| 27  | Load suite green: chat, ingestion, webhooks, rate limits, isolation under concurrency                                     | 0     | ✅     |

## 5. What only the owner can unblock

In order of what blocks the earliest stage:

1. **A host** for the API (Node 20, one long-running process per instance) and for the static web
   app. Cloudflare Pages is assumed for the web app because of `public/_headers`.
2. **The LLM chain.** All four configured models are retired or not available to the account
   (`memory.md` §6, question 5). Nothing that answers a question works until they are replaced.
3. **Credential rotation.** Every key used in development was shared in chat.
4. **Cloudflare, Cashfree production and the webhook secret**: accounts and secrets.
5. **Decisions:** `RATE_LIMIT_MAX`, data residency, the telephony provider (Phase 21), and
   mandate-based auto-debit (7.02).
6. **Legal and people:** terms and privacy, company invoice fields, the support rota, and the
   external penetration test.

## 6. Rollback

`docs/operations.md` §6 is the runbook. In short, the API rolls back with Actions → Rollback, and
the web app by redeploying an earlier commit. The database never rolls back, which is why every
migration must leave the schema usable by the previous release (expand, then contract).
