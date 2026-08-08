# Authentication & Access Control

> Phase 2 reference. Implementation: `src/services/{auth,token,api-key,impersonation,session,password-reset}.service.js`
> and `src/middleware/{authenticate,authorize,rate-limit}.middleware.js`.

---

## 1. Three ways to authenticate

| Credential     | Header                            | Who uses it                                |
| -------------- | --------------------------------- | ------------------------------------------ |
| Access JWT     | `Authorization: Bearer eyJ…`      | A signed-in human, admin or tenant         |
| Server API key | `Authorization: Bearer sk_live_…` | A customer's backend calling the API       |
| Widget key     | `X-API-Key: pk_web_…`             | The embeddable chat widget, from a browser |

`identify` inspects the _value_, not the header name — an API key never has the two dots of a JWT —
so all three arrive through one middleware and land in `req.auth`.

**`identify` is the only place `context.tenantId` is ever set.** Everything downstream — tenant
isolation, audit logging, rate limiting — trusts that value, so nothing else may write it.

---

## 2. Token model

```
POST /v1/auth/login
   ├── access token  → JSON body   → held in a JS variable, 15 min
   └── refresh token → httpOnly cookie, path=/v1/auth, SameSite=Lax, 30 days
```

**Why the split.** `localStorage` is readable by any script that gets injected into the page. A
15-minute token in memory is a far smaller prize than a 30-day one on disk, and the long-lived
credential is in a cookie the JavaScript cannot read at all.

**Refresh token format:** `<sessionId>.<secret>`. Only `sha256(pepper + secret)` is stored.

**Rotation and reuse detection.** Every refresh issues a new secret. If a presented token resolves
to a live session whose stored hash no longer matches, that token was already exchanged — only a
copy could produce it — so the session is revoked and everyone holding it is signed out. The session
id has to travel in the clear for this to work: without it, a stolen token would simply hash to
nothing and a theft would be indistinguishable from a typo.

**The trade-off:** revoking a session invalidates _refresh_. An access token already issued stays
valid until it expires. Checking session state per request would mean a database round-trip on every
API call. The short TTL is the mitigation, and it is why the TTL must stay short.

### Client-side rule

Refresh must be **single-flight**. When a token expires several requests 401 at once; without
serialising them, the second refresh presents a token the first already rotated away, which the
backend correctly reads as theft. `frontend/src/lib/api-client.js` handles this.

---

## 3. Realms and roles

Two realms, never interchangeable. A token minted for one is rejected by the other with **401**, not
403 — telling an API key that a route is "staff only" confirms the route exists and what it does.

| Realm         | Roles                                            | Guard                    |
| ------------- | ------------------------------------------------ | ------------------------ |
| `ADMIN_STAFF` | Super Admin, Finance Admin, Support Agent, Sales | `requireAdminRole(...)`  |
| `TENANT_USER` | Owner, Editor, Developer                         | `requireTenantRole(...)` |

Super Admin and Owner are break-glass roles and are never excluded by omission — otherwise every new
route needs remembering to list them.

`requireTenantAccess(scope, ...roles)` accepts _either_ a tenant user with one of those roles or an
API key carrying that scope, for endpoints serving both the dashboard and the public API.

`requirePermission(key)` checks the fine-grained `roles`/`permissions` tables for custom roles
layered on top of the built-in enums.

---

## 4. API keys

| Type            | Prefix     | Scopes           | Notes                           |
| --------------- | ---------- | ---------------- | ------------------------------- |
| `LIVE`          | `sk_live_` | any              | Server-side only                |
| `TEST`          | `sk_test_` | any              | Same endpoints, never billed    |
| `PUBLIC_WIDGET` | `pk_web_`  | forced to `chat` | Public by nature; domain-locked |

Scopes: `chat`, `read`, `train`, `reports`, `admin` (`admin` implies all).

Only the hash is stored — the plaintext is returned once, at creation, and cannot be recovered.
`keyPrefix` (first 16 chars) is stored separately so the UI can show `sk_live_a1b2…` without holding
a secret. Authentication is an indexed prefix lookup followed by a **constant-time** hash comparison.

**Domain lock.** A `pk_web_` key is visible to anyone who views the customer's page source, so it is
useless without a matching `Origin`. A registered `example.com` covers `www.example.com` and
`app.example.com`, but never `notexample.com`. A **missing** `Origin` is refused: a public key is
only ever used from a browser, and a browser always sends one.

**Tenant status is re-checked on every request.** Suspending a customer stops their keys working
immediately, rather than whenever somebody remembers to revoke each one.

---

## 5. Impersonation ("view as")

Support cannot fix what it cannot see. Four controls make it defensible:

| Control                                         | Why                                                                                                       |
| ----------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| Super Admin and Support Agent only              | Finance has no support reason to read customer data                                                       |
| A written reason is required                    | It lands in the audit log and is read in review                                                           |
| No refresh token is issued                      | A forgotten tab cannot become standing access                                                             |
| All writes blocked (`blockDuringImpersonation`) | An admin write under a customer's identity is indistinguishable, in every log, from the customer doing it |

Both the start and the end are audited, attributed to the **admin**. The `imp` claim rides in the
token so the UI can show its banner and the backend can refuse writes.

---

## 6. Rate limiting and lockout

Two layers, stopping different things:

| Layer               | Key                  | Limit                                        |
| ------------------- | -------------------- | -------------------------------------------- |
| Auth endpoints      | IP + submitted email | 20 / 15 min                                  |
| Password reset      | credential or IP     | 5 / hour                                     |
| Global `/v1`        | credential or IP     | `RATE_LIMIT_MAX` / window                    |
| API-key traffic     | the key              | the key's own `rateLimitPerMin`              |
| **Account lockout** | email + realm        | `LOGIN_MAX_ATTEMPTS` per `LOGIN_LOCKOUT_MIN` |

IP alone is the wrong key: one office NAT would share a budget across a whole team, while an
attacker with a few addresses gets a fresh allowance from each. IPv6 is normalised to a /64 so a
routed block is not a free bucket per request. Account lockout catches the attacker who rotates IPs.

**Redis-backed when `REDIS_URL` is set, in-process otherwise** — and in-process means the limit is
_per instance_, so it is a development convenience only. The store logs a warning at boot rather
than being silently weaker in production.

---

## 7. Passwords

**argon2id**, ~39 MiB / t=3 / p=1 — double OWASP's 2024 memory floor.

The verifier also accepts the `scrypt$…` hashes written by the Phase 1 seed and **rehashes to
argon2 on successful login**, so the old format drains away without invalidating any account.

**Minimum length 12, no composition rules.** "One symbol, one digit" pushes people towards
`Password1!` — predictable to an attacker, irritating to everyone else. NIST 800-63B says the same:
require length, screen against breach lists, stop there. (Breach screening is a Phase 30 follow-up.)

**Reset flow.** Same response whether or not the address exists; only the token hash is stored;
requesting a new link invalidates outstanding ones; the token is burned in the same transaction as
the password change; and a completed reset **signs the user out everywhere** — otherwise a reset
prompted by a compromise leaves the attacker's sessions alive.

---

## 8. Endpoints

| Method   | Path                                    | Auth                  |
| -------- | --------------------------------------- | --------------------- |
| POST     | `/v1/auth/admin/login`                  | —                     |
| POST     | `/v1/auth/login`                        | —                     |
| POST     | `/v1/auth/refresh`                      | refresh cookie        |
| POST     | `/v1/auth/logout`                       | any (never fails)     |
| POST     | `/v1/auth/logout-all`                   | user                  |
| POST     | `/v1/auth/forgot-password`              | —                     |
| POST     | `/v1/auth/admin/forgot-password`        | —                     |
| POST     | `/v1/auth/reset-password`               | reset token           |
| GET      | `/v1/auth/me`                           | any credential        |
| GET      | `/v1/auth/sessions`                     | user                  |
| DELETE   | `/v1/auth/sessions/:id`                 | user (own only)       |
| GET/POST | `/v1/api-keys`                          | Owner or Developer    |
| DELETE   | `/v1/api-keys/:id`                      | Owner or Developer    |
| POST     | `/v1/admin/tenants/:id/impersonate`     | Super Admin / Support |
| POST     | `/v1/admin/tenants/:id/impersonate/end` | admin                 |

Tenant login may answer `200 { requiresTenantSelection: true, tenants: [...] }` when one address
belongs to several workspaces. It is a 200, not a 3xx: every HTTP client treats a non-2xx as a
failure to throw rather than a payload to read.

---

## 9. Known gaps

| Gap                                                       | Plan                                                                                            |
| --------------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| No MFA for admin staff                                    | A Super Admin account is the keys to every tenant. Recommended before go-live — Phase 30.       |
| No breached-password screening                            | HIBP k-anonymity API — Phase 30.                                                                |
| Access tokens survive session revocation for up to 15 min | Inherent to stateless JWTs. Anything needing instant revocation must check at the point of use. |
| Rate limits are per-instance without Redis                | Provision managed Redis at deploy.                                                              |
| Expired sessions/reset tokens are never pruned            | Nightly sweep, with the other scheduled jobs in Phase 8.                                        |
