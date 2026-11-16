# AI-Agent SaaS Platform — API

The backend for a multi-tenant platform where a business trains its own AI agent on its own
documents through a no-code studio, then deploys that agent through a website widget, WhatsApp,
email, a voice line, or a REST API and SDKs — while the platform itself is run as a real SaaS
business (leads → contracts → activation → plans → billing → support).

Node.js + Express + Prisma/PostgreSQL. Deploys independently of the web app, which lives in its own
repository.

The full specification is **`docs/AI_SaaS_System_Documentation.pdf`** (33 phases, ~15–20 modules
each). This repository is the implementation of that plan.

---

## Quick start

```bash
cp .env.example .env      # fill in DATABASE_URL (Neon) — everything else has a default
npm install               # postinstall generates the Prisma client
npm run dev               # http://localhost:4000
```

**There is no migrate step.** `npm run dev` and `npm start` apply pending migrations before the
server accepts a request — see [Migrations](#migrations) below.

Check it: `curl http://localhost:4000/v1/health/ready`

### Local databases

Production runs on **NeonDB**. Docker provides the _test_ database and Redis:

```bash
docker compose up -d
```

That runs Postgres 16 with **pgvector** (the schema declares it for Phase 17) plus Redis, and
creates `saas_system_test` for integration tests.

Integration tests deliberately never run against Neon — they create and delete fixtures, and must
not touch a shared database. `TEST_DATABASE_URL` points them at the container.

> Already running Postgres natively on 5432? Set `POSTGRES_PORT=5433` in `.env`, otherwise the
> local install wins the connection and migrations fail on the missing `vector` extension.

### Demo data

```bash
npm run db:seed
```

Password for all seeded accounts: `ChangeMe!123` (override with `SEED_PASSWORD`). Seeded hashes are
scrypt and are transparently upgraded to argon2id on first login.

| Email                    | Role          |
| ------------------------ | ------------- |
| `owner@platform.test`    | Super Admin   |
| `finance@platform.test`  | Finance Admin |
| `support@platform.test`  | Support Agent |
| `sales@platform.test`    | Sales         |
| `owner@acmeretail.test`  | Tenant Owner  |
| `editor@acmeretail.test` | Tenant Editor |
| `dev@acmeretail.test`    | Tenant Dev    |

---

## Migrations

Migrations are applied **in-process at boot**, by `src/lib/migrate.js`, before anything connects or
serves. Deploying is just starting the server.

A separate `prisma migrate deploy` in a release command is one more thing that can be forgotten,
skipped on a rollback, or configured on one platform and not another — and when it is missed the
symptom is not "migrations did not run", it is a column-not-found error deep in a request an hour
later. Running it at boot means the code and the schema it needs ship together and cannot separate.

Three properties worth knowing:

- **`migrate deploy`, never `migrate dev`.** `migrate dev` can decide the database has drifted and
  **reset it**, dropping every table. It is interactive and must never run unattended.
- **Concurrent boots are safe.** Prisma takes a Postgres advisory lock, so several instances
  starting at once means one applies and the rest find nothing to do.
- **A failed migration stops the server.** An API answering requests against a schema it was not
  built for corrupts data quietly, which is worse than being down loudly.

To create a migration during development:

```bash
npm run db:migrate            # prisma migrate dev — interactive, local only
```

Set `AUTO_MIGRATE=false` only where something else genuinely owns migrations.

---

## Deploying

The server needs `DATABASE_URL` and, on Neon, `DIRECT_URL` (the unpooled endpoint — DDL and advisory
locks do not survive PgBouncer). Everything else has a default or is optional per phase.

```
npm ci && npm start
```

That is the whole deploy: `postinstall` generates the Prisma client, `start` migrates and serves.

Two settings that must be deliberate in production:

| Setting             | Why it matters                                                                                                                                                                                                                                               |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `SCHEDULER_ENABLED` | Off by default. Turn it on for **exactly one** deployment, with `REDIS_URL` set. These jobs raise invoices and suspend customers; two instances with a naive cron bills everybody twice. The API refuses to start the scheduler in production without Redis. |
| `TRUST_PROXY`       | Only true when something actually sets `X-Forwarded-For`. Trusting it otherwise lets a client spoof its own IP and walk past the rate limiter.                                                                                                               |

---

## Everyday commands

| Command              | What it does                            |
| -------------------- | --------------------------------------- |
| `npm run dev`        | Dev server with reload (migrates first) |
| `npm start`          | Production server (migrates first)      |
| `npm test`           | Unit + integration tests                |
| `npm run lint`       | ESLint                                  |
| `npm run format`     | Prettier                                |
| `npm run db:migrate` | Create and apply a migration (dev only) |
| `npm run db:seed`    | Idempotent demo data                    |
| `npm run db:studio`  | Browse the database                     |
| `npm run db:reset`   | Drop, re-migrate, re-seed (destructive) |

---

## Build status

| Phase | Title                                                                                   | Status   |
| ----- | --------------------------------------------------------------------------------------- | -------- |
| 0     | Foundations & environment setup                                                         | ✅ done¹ |
| 1     | Core database schema & entities                                                         | ✅ done  |
| 2     | Authentication & access control                                                         | ✅ done  |
| 3     | Admin portal — leads & onboarding                                                       | ✅ done  |
| 4     | Admin portal — contracts                                                                | ✅ done  |
| 5     | Plans & pricing configuration                                                           | ✅ done  |
| 6     | Tenant provisioning & activation                                                        | ✅ done  |
| 7     | Billing core — Cashfree                                                                 | ✅ done  |
| 8     | Subscription lifecycle                                                                  | ✅ done  |
| 9     | Invoicing & revenue dashboard                                                           | ✅ done  |
| 10    | Email notification system                                                               | ✅ done  |
| 11    | In-app & cross-channel notifications                                                    | ✅ done  |
| 12–27 | Dashboard, training studio, RAG, chat, voice, channels, widget, API & SDKs, docs portal | ✅ done² |
| 28    | Reports generator                                                                       | ✅ done  |
| 29    | Usage metering & AI cost monitoring                                                     | ✅ done  |
| 30    | Security hardening & compliance                                                         | ✅ done³ |
| 31    | Support ticket system                                                                   | ✅ done  |
| 32    | QA, load testing & launch                                                               | ✅ done  |

¹ Cloudinary (Phase 13) and Cloudflare (Phase 30) are still unprovisioned and marked `[!]` in
`docs/project/modules.md`.

² Except 26.08 (publishing the SDKs — blocked on registry accounts and the real API host) and
27.08 (running doc samples against staging — partial until staging exists).

³ Code complete. Cloudflare (30.01) is blocked on an account; scheduled off-site backups and the rest
of the pre-launch checklist are in `docs/security.md` §12.

Current test count: **1,433** backend, **247** frontend, plus the load suite (`npm run test:load`).

---

## Documentation

| Document                           | Contents                                                                                                                               |
| ---------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| `docs/schema.md`                   | Every table, why it exists, and the isolation rules                                                                                    |
| `docs/auth.md`                     | Token model, realms, API keys, impersonation, rate limits                                                                              |
| `docs/contracts.md`                | Contract lifecycle, e-signature evidence, templates, PDF/storage                                                                       |
| `docs/billing.md`                  | Invoices, webhooks, dunning, refunds, reconciliation, the subscription state machine, proration, credit ledger, overage, the scheduler |
| `docs/feature-flags.md`            | Every plan feature-flag key and what it gates                                                                                          |
| `docs/reports.md`                  | Reports generator: how a question becomes a file, what can be asked, plan limits                                                       |
| `docs/cost-model.md`               | What a tenant costs to serve: metering, rates and their assumptions, rollups, margin, quotas                                           |
| `docs/security.md`                 | Security posture and the pre-launch checklist                                                                                          |
| `docs/support-sla.md`              | Support SLA: targets by tier and priority, how the clocks run, notifications                                                           |
| `docs/operations.md`               | Health, metrics, alerts, logs, deploying and the rollback runbook                                                                      |
| `docs/load-testing.md`             | Load SLOs, measured results, what load testing found                                                                                   |
| `docs/project/launch-readiness.md` | Phase roll-up, staged rollout, go-live checklist, owner blockers                                                                       |
| `docs/coding-standards.md`         | Naming, layering, error handling, commit conventions                                                                                   |
| `docs/project/memory.md`           | **Read this first in a new session** — decisions, trade-offs, open questions                                                           |
| `docs/project/modules.md`          | The full 33-phase module checklist                                                                                                     |
| `docs/project/phase-NN-*.md`       | Written at the end of each phase                                                                                                       |

`docs/project/` is the system of record for the whole product, including the phases that build the
web app. The frontend repo carries its own conventions but not this history.

---

## Ground rules

These hold for every phase, not just the one being built:

1. **No mock data in a shipped screen.** A screen is either wired to a real endpoint or it renders
   an honest placeholder naming the phase that will build it.
2. **Tenant isolation is enforced in the data layer**, not by remembering to add a `where` clause.
   See `src/lib/tenant-scope.js`.
3. **Server-side validation on every route.** Frontend validation is a convenience, never the
   security boundary.
4. **Money is an integer in minor units** plus a currency code. Never a float.
5. **Secrets never enter the repository.** `.env` is ignored; `.env.example` documents the keys.
6. **Auth failures are indistinguishable.** "No such account" and "wrong password" return the same
   status and the same message — the login form must not become a customer list.
