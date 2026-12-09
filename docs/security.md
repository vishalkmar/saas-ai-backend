# Security

How the platform is protected, what is enforced in code and what is still an operational task, and
the checklist to complete before production launch. Phase 30. Earlier phases built most of the
controls; this document is the single place that lists them.

Status key: ✅ enforced in code and tested · ⚙️ needs deployment configuration · ⛔ open before launch.

> **Phase 42 (2026-12-09)** added two-step sign-in for both portals, one-time codes, per-realm token
> keys, instant session revocation, the bot guard, connect-time SSRF checks, upload magic bytes, the
> API sandbox CSP, Vercel headers, and fixed everything an attack review found. See
> [`project/phase-42-security-hardening.md`](project/phase-42-security-hardening.md) and the CVE
> register [`security-cve-register.md`](security-cve-register.md). Where a section below disagrees
> with that file, that file is newer.

---

## 1. Edge and transport

| Control                                                                                           | Status | Where                                                           |
| ------------------------------------------------------------------------------------------------- | ------ | --------------------------------------------------------------- |
| All public traffic through Cloudflare (proxy, WAF, DDoS, origin hidden)                           | ⛔     | Account not provisioned. Runbook below.                         |
| HSTS (1 year, subdomains, preload) on the API                                                     | ✅     | `app.js` (helmet)                                               |
| Plain HTTP **refused** (403, not redirected) in production                                        | ✅     | `requireHttps` in `middleware/transport-security.middleware.js` |
| `TRUST_PROXY` required in production, so `req.ip` is the client, not Cloudflare                   | ✅     | `productionProblems()` in `config/env.js`                       |
| Web app headers: CSP, HSTS, `X-Frame-Options: DENY`, `nosniff`, Referrer and Permissions policies | ✅     | `frontend/public/_headers`                                      |

**Why refused rather than redirected.** A redirect still sends the bearer token and body in the clear
on the first request. A client that gets 403 is fixed once by whoever configured it; HSTS stops
browsers ever trying.

**The web app's CSP** allows no inline script, no `eval` and no third-party origin; the build was
checked to contain none. `connect-src` is `'self' https:` until the API's production origin is
fixed — then narrow it to that one origin.

### Cloudflare runbook (30.01)

1. Proxy (orange-cloud) the API and web app hostnames. SSL mode **Full (strict)**.
2. Keep the origin unreachable except from Cloudflare: Cloudflare Tunnel, or a firewall allowing only
   Cloudflare's published IP ranges. An origin reachable directly bypasses the WAF entirely.
3. WAF: the managed ruleset on; a rate-limiting rule on `/v1/auth/*` and `/v1/leads` as an outer
   layer to the API's own limits; block countries only if the business has a reason.
4. Set `TRUST_PROXY=true` on the API — the boot check requires it.
5. Enable "Always Use HTTPS" and HSTS at the edge as well.
6. Serve the web app from Cloudflare Pages so `_headers` applies.

---

## 2. Authentication and sessions (Phase 2)

| Control                                                                                                                                      | Status |
| -------------------------------------------------------------------------------------------------------------------------------------------- | ------ |
| Passwords: argon2id; "no such account" and "wrong password" indistinguishable                                                                | ✅     |
| Lockout after `LOGIN_MAX_ATTEMPTS` failures, for `LOGIN_LOCKOUT_MIN`                                                                         | ✅     |
| Access token 15 min, in memory; refresh token 30 days, `HttpOnly`, `Secure`, `SameSite=Strict` (Phase 42), path `/v1/auth`, rotated on use, reuse detected | ✅     |
| Phase 42: access token refused as soon as its session is revoked; one signing key per realm                                                  | ✅     |
| Phase 42: staff always need a second step (email code or authenticator app); workspace people may opt in; changes need an emailed code     | ✅     |
| API keys: high-entropy, stored as a peppered hash, shown once, scoped, optionally agent- and domain-bound                                    | ✅     |
| Impersonation: no refresh token, read-only, audited                                                                                          | ✅     |

---

## 3. CSRF and CORS (30.09)

Only two routes read a cookie — `/v1/auth/refresh` and `/v1/auth/logout(-all)`. Everything else is a
bearer token in a header, which a cross-site page cannot attach.

- The cookie is `SameSite=Lax`, so a cross-site form does not carry it. ✅
- **Second layer (Phase 30):** when the cookie is present, `Origin` (or `Referer`) must be in
  `CORS_ORIGINS`. A forged request from another site is refused even if a browser bug or a same-site
  subdomain gets the cookie attached. ✅ `requireTrustedOrigin`
- CORS: credentialed requests only from `CORS_ORIGINS`; production refuses to start with
  `localhost` in it. ✅ The widget routes are deliberately open to any origin and carry no
  credentials — the domain lock on the public key protects them (Phase 25).

There is one web app (four route trees on one origin), so "per-app allow-lists" is one list for the
dashboard plus the widget's own rule.

---

## 4. Input validation (30.04)

Every route validates its path parameters and its body with Zod, **without exception except those
listed in `tests/integration/validation-coverage.test.js`** — signed webhooks (the signature is the
validation) and raw binary uploads (size-capped, type-sniffed, scanned). The test reads the live
router, so a route added without a schema fails the build.

Action endpoints that take no body (`publish`, `close`, `retry`, job runs) now validate an empty
object strictly (`noBody`), so a field a client sends is an error rather than silently ignored.

Bodies are capped at 1 MB (JSON) and `MAX_UPLOAD_MB` (uploads).

---

## 5. Rate limiting and brute force (30.05)

| Surface                                                | Limit                                                 | Key                    |
| ------------------------------------------------------ | ----------------------------------------------------- | ---------------------- |
| Everything under `/v1`                                 | `RATE_LIMIT_MAX` per `RATE_LIMIT_WINDOW_MS` (300/min) | API key, user, else IP |
| Login, refresh                                         | 20 per 15 min                                         | IP + submitted email   |
| Password reset                                         | 5 per hour                                            |                        |
| Public API                                             | the key's own `rateLimitPerMin`                       | API key                |
| Dashboard chat, voice turns, retrieval, prompt preview | 30 per minute                                         | user                   |
| Widget visitor messages                                | 20 per minute                                         | IP                     |
| Contract signing page                                  | 30 per 15 min                                         | IP                     |
| Lead form                                              | 5 per hour                                            | IP                     |

All share one store: Redis, with the failover below.

**Fixed in Phase 30 — a Redis outage took the API down.** The limiter in front of all of `/v1`
threw when Redis was unreachable (every request → 500), and an unhandled rejection from the store's
start-up shut the process down. Now `FailoverStore` counts in memory while Redis is down — limits
become per-instance, never absent — with a 30-second circuit breaker so requests do not wait on a
dead connection, and the Redis client fails fast instead of queueing. Verified by booting against a
dead Redis port (all requests 200 in milliseconds) and against a live one (21st login → 429, key in
Redis). The three route-local limiters that used the library's in-memory default now use the shared
store too.

API keys are not separately brute-force limited: they are 32+ random bytes, and guessing one is not
a rate problem.

---

## 6. Secrets (30.06)

- **Never in the repository.** `npm run security:secrets` scans every tracked file for the
  credential formats this platform uses (Brevo, NVIDIA, Cashfree, platform live keys, private keys,
  AWS, Cloudinary, database URLs with passwords, `*_SECRET=` assignments) and fails CI on a find. It
  prints file and line, never the value. A tracked `.env` is a finding on its own.
- **History** was scanned in Phase 30: no credentials in either repository's history (the Neon
  endpoint _name_ appears in `memory.md`; it is not a secret).
- **Injected at deploy time**, from the host's secret store. Production refuses to start without
  `FIELD_ENCRYPTION_KEY`, with `localhost` in `CORS_ORIGINS`, without `TRUST_PROXY`, or with identical
  access and refresh JWT secrets.
- ⛔ **Rotate before launch:** the Neon, Brevo, NVIDIA and Cashfree credentials were shared over chat
  during development (`memory.md` §5), and the working copy of `.env.example` currently holds a real
  Brevo key (uncommitted — the scanner flags it). Rotate all of them with the providers and keep
  `.env.example` to placeholders.

---

## 7. Encryption at rest (30.07)

| Data                                                           | Protection                                                       |
| -------------------------------------------------------------- | ---------------------------------------------------------------- |
| Passwords                                                      | argon2id hash                                                    |
| Refresh tokens, password-reset tokens, contract signing links  | SHA-256 hash; the clear value is never stored                    |
| API keys                                                       | peppered hash                                                    |
| Integration credentials (WhatsApp, mailbox, customer database) | AES-256-GCM, `FIELD_ENCRYPTION_KEY` (Phase 22)                   |
| **Webhook signing secrets**                                    | AES-256-GCM — **new in Phase 30**; they were stored in the clear |
| Everything else                                                | Neon's storage encryption (AES-256 at rest), TLS in transit      |

Webhook secrets cannot be hashed — every delivery is signed with them — so encryption is the next
best thing: a copy of the database alone does not let anyone forge deliveries to a customer.
Existing rows are read either way; `node scripts/encrypt-webhook-secrets.mjs --apply` converts them
(idempotent, safe to re-run).

**Key rotation** is not automated. The ciphertext carries a version prefix (`v1.`) so a second key
can be introduced without a flag day; until then, losing `FIELD_ENCRYPTION_KEY` means reconnecting
every integration. Keep it in two separate secret stores.

---

## 8. Tenant isolation (30.08)

Three layers, each tested on its own:

1. **Data layer** — every tenant-scoped model is filtered by the Prisma extension; a query with no
   tenant in context is refused (`tenant-isolation.test.js`).
2. **Raw SQL** — the few `$queryRaw` paths (vector search, reports, rollups) carry the tenant filter
   in fixed SQL; the reports compiler is checked for a tenant predicate on every joined table
   (`report-plan.test.js`).
3. **HTTP** — **new in Phase 30:** `tenant-isolation-http.test.js` reads every parameterised
   tenant-facing route off the router (51 today), and has tenant B — authenticated as its Owner and
   with its own API key — call each one with tenant A's real ids and a body that passes validation.
   No request may succeed, and afterwards every one of A's records must be unchanged. A route the
   test does not know how to fill fails it.

The sweep found one inconsistency: `GET /v1/tenant/data-sources/:id/content` answered 200 with an
empty document for another tenant's id. Nothing leaked — both reads were tenant-filtered — but every
other route answers 404, and now this one does too.

---

## 9. Audit logging (30.10)

Admin and tenant actions are audited by the service that performs them (90+ action types: logins
and lockouts, impersonation, plan and pricing changes, activation, suspension, offboarding,
invoices, refunds, credits, contracts, API keys, webhook endpoints, team changes, prompt publishes).
Each entry records actor, IP, user agent and request id; before/after snapshots never contain a
credential.

The Phase 30 review found admin actions with **no** trail and added one at the route
(`middleware/audit.middleware.js`), written only when the action succeeded:

- running a job by hand — recurring billing, dunning, reconciliation, mark-overdue, the retention
  sweep (which deletes churned tenants' data), subscription jobs, webhook deliveries, digests, email
  retries (`job.run_manually`, naming the job);
- changing notification routing (`notification.config_updated`);
- adding or removing an email suppression (`email.suppression_added` / `_removed`).

Audit entries are append-only through the application: nothing in the code updates or deletes one,
and deleting a tenant keeps its entries (`onDelete: SetNull`), so the record of what was done to an
offboarded customer outlives the customer.

---

## 10. Dependencies (30.03)

`npm run security:audit` fails CI on any **high or critical** advisory in a **production**
dependency not on `security/audit-allowlist.json`. Each allowlist entry has a reason and a review
date, after which it fails again.

Phase 30 fixed, among others: handlebars (critical — template injection; it renders every email),
proxy-addr (critical — IP spoofing, which would defeat IP-keyed rate limits), body-parser,
compression, qs (pinned to 6.17 via `overrides` until express ships it), nodemailer 9 → 10 and
mailparser (email tests pass), undici.

Accepted until **2027-01-31**:

| Advisory            | Package                     | Why it is acceptable for now                                                                       |
| ------------------- | --------------------------- | -------------------------------------------------------------------------------------------------- |
| GHSA-mrhx-c7xc-m3w5 | zod 3                       | Memory exhaustion on oversized collections; bodies are capped at 1 MB. Fix is the Zod 4 migration. |
| GHSA-ggr8-5vv4-36mx | deepmerge-ts via Prisma CLI | Only merges Prisma's own config, never request data. Fix needs Prisma 7.                           |

Development-only advisories (vitest, vite in the test runner) are reported but do not fail the gate:
they are never deployed. The vitest 2 → 5 upgrade is worth doing on its own.

`npm audit fix` was **not** used as-is: it downgraded the Prisma CLI from 6.19 to 6.12 under a
6.19 client. Fixes were applied package by package.

---

## 11. Backups (30.11)

Two independent copies:

1. **Neon point-in-time restore** — on Neon's side. ⚙️ Check the history retention on the current
   plan covers at least 7 days.
2. **Logical backups off Neon** — `npm run db:backup` (`pg_dump`, custom format) writes the dump and
   a manifest (sha256 plus every table's row count). ⚙️ Schedule it daily on the deployment, encrypt
   the file and ship it to object storage with its own credentials, so losing the Neon account is not
   also losing the backups.

**Restore drill** — `npm run db:restore-drill -- <file>` restores into a throwaway database on a
separate server and checks the checksum, a clean `pg_restore`, every table's row count and the
migration history, then reports the recovery time. Run in Phase 30 against the test database
(49 tables, every count matched, 3 s for 4.4 MB); a deliberately altered manifest failed it.

Found by the drill: **`pg_restore` must not be newer than the target server.** pg_restore 18 into
Postgres 16 fails part-way. The drill now checks versions before starting.

⚙️ Run the drill monthly, and after any Postgres major upgrade, against a real production backup.

---

## 12. Pre-launch checklist (30.12)

| #   | Item                                                                                                     | Status |
| --- | -------------------------------------------------------------------------------------------------------- | ------ |
| 1   | Cloudflare in front of API and web app; origin not reachable directly                                    | ⛔     |
| 2   | `TRUST_PROXY=true`, production `CORS_ORIGINS` set; API boots in production mode                          | ⚙️     |
| 3   | Narrow the web app's CSP `connect-src` to the API origin                                                 | ⚙️     |
| 4   | Rotate every credential shared during development; clean `.env.example`                                  | ⛔     |
| 5   | `FIELD_ENCRYPTION_KEY` generated, stored in two secret stores; run `encrypt-webhook-secrets.mjs --apply` | ⚙️     |
| 6   | `CASHFREE_WEBHOOK_SECRET` set (payment webhooks are rejected until it is)                                | ⛔     |
| 7   | Redis provisioned (`REDIS_URL`) so rate limits are shared across instances                               | ⚙️     |
| 8   | Scheduler enabled on exactly one instance                                                                | ⚙️     |
| 9   | Daily off-site backups scheduled; one restore drill run against a production backup                      | ⚙️     |
| 10  | CI security gates green on both repositories                                                             | ✅     |
| 11  | Validation coverage, HTTP isolation sweep and audit coverage tests green                                 | ✅     |
| 12  | Zod 4 and Prisma 7 migrations scheduled before the allowlist review date                                 | ⚙️     |
| 13  | Independent penetration test of the deployed stack (external, not this suite)                            | ⛔     |
| 14  | Data-residency decision (`memory.md` §6, question 4) before signing a customer who needs it              | ⛔     |

---

## 13. Reporting a vulnerability

Until a public policy page exists: report to the company contact address in `COMPANY_EMAIL`, with
"SECURITY" in the subject. Do not open a public issue.
