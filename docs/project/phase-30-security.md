# Phase 30 — Security hardening & compliance

A pass across the whole system rather than a module. The reference is
[`docs/security.md`](../security.md); this is what the pass found and what was decided.

## Found and fixed

| Finding                                                                                                                                    | Severity             | Fix                                                                                                                                                |
| ------------------------------------------------------------------------------------------------------------------------------------------ | -------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| A Redis outage made **every** `/v1` request a 500, and an unhandled rejection at start-up shut the API down                                | High (availability)  | `FailoverStore`: in-memory counting during an outage, 30 s circuit breaker, fail-fast Redis client. Verified live against a dead and a live Redis. |
| Webhook signing secrets stored in the clear                                                                                                | Medium               | AES-256-GCM with the integration-credential key; conversion script for existing rows                                                               |
| handlebars (critical, template injection), proxy-addr (critical, IP spoofing), body-parser, compression, qs, nodemailer, undici advisories | High/critical        | Upgraded package by package (`npm audit fix` downgraded the Prisma CLI and was not used)                                                           |
| 38 routes accepted an unvalidated body                                                                                                     | Low                  | `validate({ body })` everywhere, `noBody` for actions; a coverage test reads the router                                                            |
| Manual billing/retention job runs, notification routing and email suppressions left no audit trail                                         | Medium               | Route-level `auditAction`, written only on success                                                                                                 |
| `GET /tenant/data-sources/:id/content` answered 200 (empty) for another tenant's id                                                        | Low (no data leaked) | 404, like every other route                                                                                                                        |
| Three public limiters used the library's per-process memory store                                                                          | Low                  | Shared store via `createLimiter`                                                                                                                   |
| Dashboard chat/voice limited only by the 300/min global ceiling                                                                            | Low (cost)           | 30/min per user on model-backed routes                                                                                                             |
| Restoring with a newer `pg_restore` than the server fails part-way                                                                         | Ops                  | The restore drill checks versions first                                                                                                            |

## Added

- `requireHttps` (plain HTTP refused in production) and `requireTrustedOrigin` (CSRF second layer on
  the cookie routes).
- Production boot refusal without `FIELD_ENCRYPTION_KEY`, with localhost in `CORS_ORIGINS`, without
  `TRUST_PROXY`, or with equal JWT secrets.
- CI gates in both repositories: `security:secrets` (credential scanner) and `security:audit`
  (high/critical production advisories, reasoned allowlist with review dates).
- `tenant-isolation-http.test.js` — tenant B attacks all 51 parameterised routes with tenant A's ids.
- `db:backup` and `db:restore-drill`; the drill was run against the test database.
- `frontend/public/_headers` — CSP and the other security headers for Cloudflare Pages.

## Not done, and why

- **30.01 Cloudflare** — no account yet. Runbook in `security.md` §1.
- **Credential rotation** — the owner's action with each provider. The working copy of
  `.env.example` still holds a real Brevo key; the scanner flags it.
- **Scheduled off-site backups, Neon PITR retention** — deployment configuration.
- **Zod 4 / Prisma 7** — breaking migrations; their advisories are allowlisted to 2027-01-31 with
  reasons.
- **External penetration test** — by definition not something this suite can be.

## Tests

Backend 1,401 (+21), frontend 239. The known digest flake failed once in the full run and passes
alone.
