# Phase 42 — Security hardening (owner's 21-point list) and attack review

Asked by the owner on 2026-12-09: go through SQL injection, CSRF, validation and uploads, CORS/XSS,
broken authorisation, rate limiting, JWT secrets, server-side secrets, password hashing, MFA for
both portals (staff: email by default + authenticator app; any change confirmed by an emailed code),
OTP rules, server-side sessions, webhook signatures, SSRF, source maps and secrets, logs,
dependencies, CDN/WAF/DDoS, bot protection, and famous CVEs. Then attack the result with several
agents and fix what they find.

Built on Phase 30 (`docs/security.md`), which already had most edge, validation and isolation
controls. This phase found and fixed what was still open. The CVE register is
[`docs/security-cve-register.md`](../security-cve-register.md).

## Found and fixed (my own review)

| #   | Finding                                                                                                                                                                                 | Severity | Fix                                                                                                                                          |
| --- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | Workspace sign-in listed every workspace an address belongs to **before checking the password** (enumeration + company names)                                                           | High     | Password checked first; only workspaces that password opens are listed (`auth.service.js`)                                                   |
| 2   | Unknown accounts answered instantly (no argon2), a timing oracle for which emails exist                                                                                                 | Medium   | Dummy argon2 hash of equal cost                                                                                                              |
| 3   | Access tokens kept working up to 15 min after sign-out, password reset, disable or "sign out everywhere"                                                                                | High     | `assertSessionLive` on every request (PK read, 5 s per-instance cache, cleared on revoke)                                                    |
| 4   | One HMAC key for staff and workspace tokens; audience not pinned                                                                                                                        | Medium   | Per-realm keys (HKDF or `JWT_ADMIN/TENANT_ACCESS_SECRET`), `kid` from a fixed table, audience + `typ` pinned                                 |
| 5   | Sign-out with an expired access token left the server session alive                                                                                                                     | Medium   | Logout also ends the refresh cookie's session — only after verifying its secret                                                              |
| 6   | Reset link could be spent twice by two simultaneous submissions                                                                                                                         | Medium   | Conditional spend inside the transaction                                                                                                     |
| 7   | `GET /v1/files/*` let any signed-in caller of any workspace read another workspace's files by key                                                                                        | High     | Ownership by namespace; staff need `customers:read`; staff reads audited                                                                     |
| 8   | Public lead form accepted `javascript:` as website; admin console rendered it as a link (stored XSS)                                                                                   | High     | http(s)-only schema; `safeHref` on every data-driven link in the SPA                                                                         |
| 9   | Webhook URL check was a regex: `[::1]`, `[::ffff:127.0.0.1]`, `0.0.0.0`, decimal IPs passed; DNS rebinding open everywhere                                                             | High     | Shared SSRF guard + connect-time address check (`publicDispatcher`, undici)                                                                  |
| 10  | Customer database / IMAP / SMTP hosts were never checked — `localhost:5432` reached our own Postgres                                                                                   | High     | `assertPublicHost`, connection pinned to the vetted IP, TLS checked against the name                                                         |
| 11  | Uploads trusted extension/MIME; any bytes could be stored as `.pdf`                                                                                                                     | Medium   | Magic-byte check (`lib/file-signature.js`)                                                                                                   |
| 12  | Web app proxies `/v1` on its own origin: an SVG/HTML response would run script there and could call `/auth/refresh`                                                                     | High     | API-wide `CSP: default-src 'none'; sandbox`; inbox media served inline only for safe types                                                  |
| 13  | Production build served 103 source maps                                                                                                                                                 | Medium   | `sourcemap: false`; `.map` requests 404 on Vercel                                                                                            |
| 14  | Deployed on Vercel, which ignores `_headers` — CSP/HSTS/X-Frame-Options were never sent                                                                                                 | High     | Headers in `vercel.json`; `connect-src` narrowed to self + Cloudinary                                                                         |
| 15  | Cashfree sends a millisecond timestamp; every real payment webhook would have been refused                                                                                              | (bug)    | Either unit accepted; window unchanged                                                                                                       |
| 16  | Emails and lockout details in log lines; OTP/challenge fields not redacted                                                                                                             | Low      | `maskEmail`, wider redaction list                                                                                                           |
| 17  | Production accepted placeholder / low-variety secrets and identical keys                                                                                                               | Medium   | `weakSecret` in `productionProblems`                                                                                                         |
| 18  | pdf.js font eval path (CVE-2024-4367 class)                                                                                                                                              | Medium   | `isEvalSupported: false`                                                                                                                     |
| 19  | `effect` ReDoS (Prisma CLI), frontend `react-router`/`ws`/`cross-spawn` advisories                                                                                                      | High     | Override / updates; both audit gates pass                                                                                                    |

## Added

- **Two-step sign-in, both portals.** Staff: always (refused off in production) — emailed code by
  default, authenticator app replaces it once set up. Workspace people: optional, email or app.
  Enabling/disabling anything, renewing recovery codes, and a Super Admin turning off a colleague's
  2FA all need the password (where relevant) **and** a code emailed at that moment to the acting
  account's own address, bound to the session that asked.
- **One-time codes** (`one-time-code.service.js`): 6 digits, HMAC-stored, 10 min, 5 tries, single
  use, purpose-bound, new code kills old, 60 s resend gap, 6/hour; never in a response, log, or the
  stored email subject.
- **Bot guard** (`bot-guard.middleware.js` + `frontend/src/lib/bot-proof.js`): signed proof-of-work
  puzzle (`428 BOT_CHALLENGE`) on sign-in, reset and contact forms for scripted or busy clients —
  the same idea as AWS WAF's challenge action. The SPA solves it silently (~1 s).
- Per-IP sign-in ceiling against password spraying; refresh cookie `SameSite=Strict`; strict CORS
  method/header list; `X-Robots-Tag` on the API; `robots.txt`.
- Account & security page for workspace people (`/app/account`); staff page updated.
- Migration `20261209200000_security_mfa_otp`. New env vars in `.env.example`.

## Attack review (four agents, 2026-12-09)

Four agents were sent to attack: auth/MFA, authorisation, injection, config/logic. Two were stopped
early by the model's safety filter and returned partial, code-reading findings; two completed with
dynamic proof against the local test database. Every finding below was fixed and most have a
regression test (`security-hardening.test.js`, `sql-guard-security-phase.test.js`).

| Finding                                                                                                                          | Severity | Fix                                                                                         |
| -------------------------------------------------------------------------------------------------------------------------------- | -------- | ------------------------------------------------------------------------------------------- |
| "Read-only" impersonation could write: cancel billing, publish prompts, add webhooks, delete data, sign the owner out everywhere | High     | Every non-GET refused in `identify` for impersonation tokens (only `/auth/logout` passes)    |
| Staff with no permissions (or a pending forced password change) could read all tenant files                                      | High     | `customers:read` checked fresh from the database                                            |
| Customer-DB SQL guard: an alias/CTE named like an unshared table hid it (`FROM orders AS secret, public.secret`) — confirmed live | High     | Scope-aware table collection; aliases never hide a table                                    |
| SQL guard deny-list missed `query_to_xml`, `table_to_xml`, `ts_stat`, `dblink_exec`, `current_setting`, locks — confirmed live   | High     | Function **allow-list**; schema-qualified functions, `FOR UPDATE`, `@@vars` refused         |
| SSRF guard let `::ffff:0.0.0.0` through (reaches loopback on Linux); NAT64/6to4/site-local missed                                | High     | Every embedded IPv4 judged as IPv4                                                          |
| OOXML parsing quadratic: a 1.4 KB `.xlsx` cost 38 s CPU, and the answers import runs in the request                              | High     | Linear tag scanning (11.4 s → 4 ms on the reported input)                                   |
| Voice calls not bound to the workspace: another tenant could speak into, mute recording of, or hang up a call                    | Medium   | Tenant checked on every call operation                                                      |
| A member with only `api_keys:manage` could mint an `admin` key and read the inbox their role hides                               | Medium   | Key scopes must be covered by the creator's permissions                                     |
| Editing a role could strip a more powerful colleague's access (workspace and staff side)                                         | Medium   | Actor must cover the role's current permissions to edit it at all                           |
| Bot "API call" steps put visitor answers into the URL unencoded (`../../admin/users/1?x=`)                                       | Medium   | Values encoded, `.`/`..` refused, origin pinned; form bodies encoded                        |
| Limiter bucket rotation with a fake `challenge` field; IP+email keying allowed spraying                                         | Medium   | Challenge key only on 2FA routes; per-IP ceiling                                            |
| Staff lock counter raced under parallel wrong passwords                                                                          | Medium   | Counted atomically in the database                                                          |
| Step-up codes usable from another session; bot guard per-IPv6-address                                                            | Low      | Bound to session; IPv6 normalised to /64                                                    |
| API key bindable to another tenant's agent; `findUnique` + `select` skipped the isolation post-check; misc. link checks          | Low      | Ownership check; tenant column forced into `select`; `Object.hasOwn`, `SAFE_LINK`, `safeUrl` |

**Not fixed, decided or open:**

- Widget conversations are keyed by a client-chosen session id; someone who learns another
  visitor's id can continue that conversation. Accepted in Phase 25; a server-signed visitor token is
  the fix if end-user PII in widget chats becomes a concern.
- `forgot-password` for an address in several workspaces resets one of them, arbitrarily (functional).
- The answers import still parses in the request thread (now linear; moving it to the queue is cleaner).
- Rate-limit, lockout and one-time-challenge counters are per instance without Redis — production
  must set `REDIS_URL` (checklist item 7 in `security.md`).
- Cloudflare WAF/DDoS/Bot Fight Mode: still the owner's account to create (runbook `security.md` §1).
- vitest 2 → 5 (dev-only critical advisories) — not deployed; schedule the major upgrade.
- External penetration test of the deployed stack.

## Honest limits

No code can stop someone downloading a public web page's HTML/JS — a browser must receive it to show
it. What this phase does: no source maps, no secrets or business logic in the bundle, all data behind
authenticated, permission-checked APIs, and scripted clients slowed or stopped by the bot guard and
rate limits. Bulk scraping and DDoS are stopped at the edge (Cloudflare), which needs the account.

## Tests

Backend 2,096+ (new: `security-hardening.test.js` 34, `sql-guard-security-phase.test.js` 20; 2FA
suite rewritten). Frontend 680 (new `security-phase.test.js`). Both audit gates green.
