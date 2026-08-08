# Phase 0 — Foundations, Monorepo & Environment Setup

**Goal:** stand up the repository, environments and shared conventions everything else depends on.
**Status:** complete, except items that need an external account (listed below).
**Date:** 2026-08-01/02

---

## What was built

**Repository.** Two folders, `backend/` and `frontend/`, per the owner's instruction rather than
the `apps/*` monorepo in the spec. (Split again on 2026-08-02 into two independent repos, one per deploy target — see `memory.md` §2.) Git initialised, `.gitignore` covering `.env`, build output,
coverage and editor files.

**Backend skeleton.** Express app factory (`src/app.js`) separated from the HTTP server and process
lifecycle (`src/index.js`), so integration tests can mount the app with supertest without binding a
port. Helmet, CORS with an origin allow-list, compression, JSON body parsing that preserves the raw
bytes (webhook signature verification in Phases 7 and 22 needs them), pino request logging with
health checks excluded from the noise, and graceful shutdown on SIGTERM/SIGINT with a hard timeout.

**Environment strategy.** `src/config/env.js` validates the whole environment through Zod on boot
and exits with a readable list of problems rather than surfacing `undefined` three phases later.
Later phases' keys are optional today; `requireEnv()` lets a service assert its own keys at the seam
that needs them. Empty values in a `.env` file are treated as "unset", so unfilled placeholders do
not fail their own type check.

**Error contract.** `src/lib/errors.js` defines the whole error vocabulary and one middleware maps
everything — including Zod issues, Prisma error codes and malformed JSON — into a single frozen
envelope with a `requestId`. `FeatureNotInPlanError` and `QuotaExceededError` are deliberately
distinct from `ForbiddenError` so the UI can offer an upgrade instead of a dead end.

**Request context.** AsyncLocalStorage carrying request id, actor and tenant. Everything downstream
— tenant isolation, audit logging, log correlation — reads from it instead of threading a `ctx`
argument through every signature.

**Logging and error tracking.** pino with secret redaction by path. Error tracking is a seam
(`captureException`) rather than an SDK, since there is no DSN to send to yet — wiring Sentry later
is a change to one file.

**Frontend.** Vite + React 18 + Tailwind v4, one app with four route trees (`/`, `/admin`, `/app`,
`/docs`), code-split at the surface boundary. Design tokens in `styles/index.css` are the only place
colour is defined. Shared UI primitives including the loading/empty/error set the Definition of Done
requires on every screen. API client decoding the error envelope into a typed `ApiError`. A real,
wired `/status` screen proving the whole path works.

**Tooling.** Shared ESLint base config consumed by both packages, root Prettier config, Vitest in
both, GitHub Actions running lint + test + build per package with a Postgres service container,
`docker-compose.yml` with pgvector Postgres and Redis.

---

## Verified

```
backend   npx eslint .    → clean
backend   npx vitest run  → 38 passed
frontend  npx eslint .    → clean
frontend  npx vitest run  → 10 passed
frontend  npx vite build  → built in 3.07s
```

Live end-to-end: `curl localhost:5173/v1/health/ready` → `{"status":"ready","checks":{"database":
{"status":"ok","latencyMs":10.77}}}`, i.e. browser → Vite proxy → Express → Prisma → Postgres.

---

## Decisions

| Decision                                   | Why                                                                                              |
| ------------------------------------------ | ------------------------------------------------------------------------------------------------ |
| Two folders, not `apps/*`                  | Owner instruction; avoids workspace tooling overhead this early.                                 |
| One Vite app, four route trees             | One pipeline and one token set; route-level splitting keeps admin code out of a tenant's bundle. |
| Widget stays out of this app               | Phase 25 needs a tiny dependency-free bundle; it cannot share a React app.                       |
| Relative `/v1` API paths + Vite proxy      | No build ever hardcodes an API host, and there is no CORS preflight in dev.                      |
| Tailwind v4 with `@theme` tokens           | No `tailwind.config.js`/PostCSS config to maintain; tokens live with the stylesheet.             |
| Error tracking as a seam, not an SDK       | No DSN exists; installing an SDK now is weight without benefit.                                  |
| `POSTGRES_PORT` is configurable in compose | See below.                                                                                       |

---

## Problems hit

**A native Postgres on 5432 shadowed the container.** The first migration failed with
`extension "vector" is not available`: this machine runs a Windows Postgres service on 5432, which
won the connection ahead of the container, and stock Postgres has no pgvector. Fixed by making the
container's host port configurable (`POSTGRES_PORT`, default 5432) and setting `5433` in the local
root `.env`, rather than stopping or reconfiguring an existing install. Documented in
`.env.example` and the README.

Side effect worth knowing: Prisma created an empty `saas_system` database on that native Postgres
before the failure. It holds one failed migration row and nothing else. It is not used by anything
and can be dropped whenever convenient — left in place rather than dropping a database on an install
that is not ours to change.

**Prettier/ESLint disagreement on `no-console`.** ESLint 9 rejects `['error', { allow: [] }]`;
plain `'error'` is the correct spelling.

---

## Blocked on credentials

These are Phase 0 checklist items that need an account rather than code. All are marked `[!]` in
`modules.md`, and none of them block Phases 1–2.

| Item                  | Needed for                    | Blocks                                 |
| --------------------- | ----------------------------- | -------------------------------------- |
| NeonDB project        | Production/staging database   | deploy only — local dev runs on Docker |
| Cloudflare zone       | TLS, WAF, DDoS, origin hiding | Phase 30                               |
| Cloudinary account    | File storage                  | Phase 13                               |
| Google Workspace SMTP | Transactional email           | Phase 10                               |
| Cashfree sandbox      | Payments                      | Phase 7                                |
| NVIDIA NIM API key    | Interim model inference       | Phase 18                               |

---

## Follow-ups

- `package.json#prisma` is deprecated in Prisma 7; migrate to a config file when upgrading.
  Staying on Prisma 6.19 for now — a major upgrade mid-Phase-1 buys nothing.
- CI's `npm audit` step is advisory (`|| true`) until Phase 30 turns the gate on.
- Playwright is not installed yet; E2E arrives with the first full user journey in Phase 6.
