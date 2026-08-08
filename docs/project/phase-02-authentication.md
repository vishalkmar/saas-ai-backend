# Phase 2 — Authentication & Access Control

**Goal:** two separate auth realms (Admin staff vs Tenant users) plus API-key auth for programmatic
access.
**Status:** complete. All 12 modules.
**Date:** 2026-08-02

---

## What was built

### Credentials and tokens

**Passwords: argon2id** (`@node-rs/argon2` — prebuilt Rust bindings, so no native toolchain is
needed on Windows). Parameters are ~39 MiB / t=3 / p=1, double OWASP's 2024 memory floor. The
verifier also recognises the **scrypt** hashes the Phase 1 seed wrote and transparently rehashes to
argon2 on a successful login, so no seeded account had to be invalidated. Verified live: the account
that has signed in is now `$argon2id$v=19…`, the ones that have not are still `scrypt$16384$8…`.

**Access tokens: short-lived JWTs** (15 minutes) carrying `sub`, `email`, `realm`, `role`,
`tenantId` and `sid`. Kept in a JavaScript module variable on the client, never in `localStorage`.

**Refresh tokens: opaque, stored hashed, rotated on every use.** The token is
`<sessionId>.<secret>`, and only `sha256(pepper + secret)` is stored. The session id travels in the
clear on purpose — it is what makes **reuse detection** possible. If a token resolves to a live
session whose stored hash no longer matches, the token being presented was already exchanged, which
means it was copied; the whole session is revoked rather than quietly re-issued. Without the
embedded id a stale token would hash to nothing, and a theft would look exactly like a typo.

The refresh token is delivered as an **httpOnly, path-scoped, SameSite=Lax cookie**, so script on
the page cannot read it and it is never attached to ordinary API calls.

### The two realms

`AdminStaff` and `TenantUser` stay separate tables with separate token audiences. One service
handles both, parameterised by realm — the _rules_ are identical, and two hand-written copies of an
auth flow drift, which is how one realm ends up with a fix the other never got.

A tenant user's access depends on their own status **and** their company's: suspending a tenant
locks out its whole team immediately, rather than requiring each person to be disabled by hand. That
is re-checked on every refresh, not just at login, so a suspension takes effect within 15 minutes
rather than at the end of a 30-day refresh window.

### API keys

Three types — `sk_live_`, `sk_test_`, `pk_web_` — with scopes (`chat`, `read`, `train`, `reports`,
`admin`). Only the hash is stored, so the platform genuinely cannot show a key twice; `keyPrefix`
exists so the UI can display `sk_live_a1b2…` without holding anything secret. Lookup is an indexed
prefix query followed by a constant-time hash comparison, which keeps authentication O(1) without
turning it into a timing oracle.

**Public widget keys** ship inside a `<script>` tag on the customer's own site, so they are treated
as public: forced down to `chat` scope regardless of what was requested, and refused unless the
`Origin` matches a registered domain. A missing `Origin` is refused too — a public key is only ever
used from a browser, and a browser always sends one.

### Impersonation ("view as")

Support cannot fix what it cannot see, so this exists — bounded by four controls:

- **Support roles only** (Super Admin, Support Agent). A Finance Admin has no support reason to read
  a customer's data.
- **A written reason is required** and lands in the audit log.
- **No refresh token.** The token expires with the normal 15-minute TTL and cannot be extended, so a
  forgotten tab never becomes standing access.
- **Writes are blocked.** `blockDuringImpersonation` guards anything that moves money, access or
  data. An admin cancelling a subscription while wearing the customer's identity would be
  indistinguishable, in every log, from the customer doing it.

Both the start and the end of a session are audited, attributed to the **admin**, never to the
customer.

### Rate limiting and lockout

Two layers, because they stop different things:

- **Per-credential rate limits** (`express-rate-limit`, Redis-backed when `REDIS_URL` is set). Keyed
  on API key or user id, falling back to IP only for anonymous traffic — IP alone would share one
  budget across a customer's whole office while giving an attacker a fresh allowance per address.
  IPv6 is normalised to a /64 so a routed block is not a free bucket per request.
- **Per-account lockout** after `LOGIN_MAX_ATTEMPTS` failures in a fixed window, so an attacker
  rotating IPs still cannot grind one account.

The counter store logs a warning at boot when it falls back to memory, because an in-process counter
means the limit is _per instance_ — correct on one process, quietly weaker on three.

### Email: Brevo

Switched from Google Workspace SMTP to **Brevo**, per the credentials supplied. Uses Brevo's HTTP
API rather than the SMTP relay: it returns a `messageId` synchronously (which `EmailLog` needs in
Phase 10) and holds no long-lived socket. Phase 2 uses it for password reset only; Phase 10 layers
templates, logging and the retry queue on the same module.

### Frontend

Auth provider with **single-flight silent refresh**. That detail matters: when a token expires,
several queries 401 at once, and without single-flight each would fire its own refresh — the second
presenting a token the first had already rotated away, which the backend correctly reads as theft
and responds to by killing the session. Users would be randomly signed out. One refresh in flight,
everyone waits.

Also: both login screens (one component, two realms), forgot/reset password, route guards that wait
for the silent refresh instead of bouncing on reload, a user menu, and a loud persistent banner
while impersonating.

---

## Database

Now running on **NeonDB** (`ep-aged-sea-azs90dgj`). `DATABASE_URL` is the pooled endpoint;
`DIRECT_URL` is the unpooled one, because Prisma Migrate's DDL and advisory locks do not survive
PgBouncer. Migrated and seeded. The local Docker Postgres remains the integration-test database —
the suite creates and deletes fixtures and must never touch a shared one.

---

## Verified

```
backend   npx eslint .   → clean
backend   npx vitest run → 98 passed (6 files)
frontend  npx eslint .   → clean
frontend  npx vitest run → 10 passed
frontend  npx vite build → built in 3.2s
```

Test breakdown: 29 auth · 18 API key · 13 impersonation · 17 tenant isolation · 11 health · 10 unit.

Live against Neon: admin login, tenant login, `/auth/me`, silent refresh through the Vite proxy,
transparent argon2 upgrade, audit rows written.

**Pen-test checklist (module 2.12)** — 14/14 pass against the running server: no credential → 401,
forged signature → 401, `alg=none` → 401, admin token on a tenant route → 401, invented API key →
401, SQL-ish input → 422 (validated, never executed), unknown/short reset password → 422, malformed
refresh token → 401 rather than 500, impersonation without a reason → 422, `x-powered-by` hidden,
HSTS present, no password hash in any response, and identical messages for "unknown account" and
"wrong password".

---

## Bugs found while building

**A routing bug that looked like an auth bug.** `api-keys.routes.js` applied `requireTenantUser` at
router level while mounted at `/`, so it rejected _admin_ requests to entirely unrelated paths
before they ever reached their own router — the impersonation endpoint returned 401 for a valid
Super Admin token. Fixed by mounting every sub-router under an explicit prefix. Worth remembering:
`router.use(subRouter)` with no path leaks that router's middleware onto everything below it.

**`runAsSystem` was too easy to misuse.** Prisma promises are lazy, so
`runAsSystem('x', () => prisma.foo.findMany())` built the query inside the scope but executed it
after the scope had closed — which the isolation layer correctly rejected. Rather than asking every
call site to remember `async () =>`, `runAsSystem` now awaits its callback internally, so the
natural spelling is the correct one. One unit test asserted the old synchronous return and was
updated to match the new contract.

**A 3xx used as a data response.** Tenant login originally answered "which workspace?" with HTTP 300. Every HTTP client treats a non-2xx as a failure to throw rather than a payload to read, so the
frontend could not see it. Now a 200 with `requiresTenantSelection: true`.

---

## Deliberate trade-offs

**Revoking a session does not kill an already-issued access token.** It stays valid until it
expires. Checking session state on every request would mean a database round-trip per API call,
which defeats the point of a stateless access token. The 15-minute TTL is the mitigation — and it is
why the TTL must stay short. Anything needing instant revocation (Phase 24's database connector,
Phase 21's call sessions) should check at the point of use.

**No composition rules on passwords** — length only (12+). "One symbol, one digit" pushes people
towards `Password1!`: predictable to an attacker, irritating to everyone else. NIST 800-63B agrees.
Breach-list screening is the thing actually worth adding, and belongs in Phase 30.

---

## One capacity note

A test run crashed once with a worker exit (not an assertion failure) while both dev servers were
running alongside it; three consecutive runs afterwards were clean. The likely cause is worth
writing down rather than dismissing: **argon2id costs ~39 MiB of RAM per hash**, and the auth suite
hashes a lot of passwords. That is the intended defence — it is what makes offline cracking
expensive — but it also means concurrent logins consume real memory in production. At 39 MiB each,
50 simultaneous logins is ~2 GB. Phase 32's load testing should include a login burst, and the API
container needs sizing for it or argon2's `memoryCost` tuning down with the trade-off understood.

## Follow-ups

- **Breached-password screening** (Have I Been Pwned k-anonymity API) on set/reset — Phase 30.
- **MFA/TOTP for admin staff.** Not in the spec's module list, but a Super Admin account is the
  keys to every tenant. Recommend adding it before go-live; flagged for Phase 30.
- **Redis in production.** Rate limits are per-instance without it. Redis is already running locally
  and `REDIS_URL` is wired; it just needs a managed instance at deploy time.
- **`customRoleId` is enforced but unused.** `requirePermission` reads the `roles`/`permissions`
  tables, and the seed populates them, but no route needs a custom role yet. Phase 3 onwards will.
- **Session cleanup job.** Expired `sessions` and `password_reset_tokens` rows accumulate; a nightly
  sweep belongs with the other scheduled jobs in Phase 8.
- **Credential rotation.** The keys supplied for this phase were pasted into a chat transcript.
  They work, and nothing is blocked — but rotate the Neon password, Brevo key and NVIDIA key before
  anything real runs on them.
