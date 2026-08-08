# Coding Standards

> Phase 0 deliverable (module 0.13). These are the conventions every phase is
> held to. Where a rule can be enforced by a tool it is, because a convention
> nobody checks is a preference.

---

## 1. Language and tooling

- **JavaScript, ESM, `"type": "module"`.** No TypeScript — the spec's stated
  stack is "React 18 + Vite, JavaScript". Type safety comes from the generated
  Prisma client plus Zod schemas at every boundary.
- **JSDoc for anything non-obvious.** Types on exported service functions and
  shared components; editors get the same autocomplete without a build step.
- **ESLint + Prettier**, configured per repository in `eslint.config.js` and
  `.prettierrc.json`. The shared rule block is deliberately **duplicated** in the
  API and web repos rather than published as a package: the two deploy
  independently, and a config that reaches outside its own directory cannot be
  cloned or built on its own. Formatting is never a review comment.

---

## 2. Naming

| Thing                   | Convention                  | Example                         |
| ----------------------- | --------------------------- | ------------------------------- |
| Database tables/columns | `snake_case`                | `plan_versions.setup_fee_minor` |
| Prisma models           | `PascalCase`                | `PlanVersion`                   |
| JS variables/functions  | `camelCase`                 | `hasFeature`                    |
| React components        | `PascalCase.jsx`            | `ConsoleLayout.jsx`             |
| Other files             | `kebab-case.js`             | `tenant-scope.js`               |
| Constants               | `SCREAMING_SNAKE`           | `TENANT_SCOPED_MODELS`          |
| Error codes             | `SCREAMING_SNAKE`           | `QUOTA_EXCEEDED`                |
| Feature flags           | `snake_case`                | `custom_database`               |
| Money fields            | `*Minor`                    | `monthlyPriceMinor`             |
| Booleans                | `is` / `has` / `can` prefix | `isPublished`                   |
| Timestamps              | `*At`                       | `activatedAt`                   |

Database identifiers are snake_case because raw SQL — which Phase 17 needs for
pgvector — has to quote every camelCase identifier otherwise.

---

## 3. Backend layering

```
routes/       HTTP only: Zod validation, auth middleware, status codes
services/     business logic — no req, no res, no HTTP status codes
lib/          infrastructure — prisma, mail, queue, storage, errors
workers/      queue consumers, calling the same services
```

Rules:

- A service never imports `express` and never receives `req`. If a service needs
  the caller's identity it reads `getContext()`.
- A route handler is thin: validate, call one service, shape the response.
- Cross-service calls go through the service, never through another route.
- Anything touching the database imports `prisma` from `src/lib/prisma.js` —
  never `PrismaClient` directly. The direct client has no isolation layer.
  The only exception is `prisma/seed.js`, which is documented in place.

---

## 4. Errors

Throw a typed error from `src/lib/errors.js`; never `res.status(400).json(...)`
in a handler. One error middleware turns them into the frozen envelope:

```json
{ "error": { "code": "...", "message": "...", "details": null, "requestId": "..." } }
```

- `code` is part of the public API contract (Phase 26). Changing one is a
  breaking change.
- `message` is safe to show a user. Anything a user must not see goes in `cause`,
  which is logged and never serialised.
- Pick the specific error: `FeatureNotInPlanError` rather than `ForbiddenError`
  when a plan is the reason, so the UI can offer an upgrade instead of a wall.

---

## 5. Validation

Zod on every route, for `params`, `query` and `body`, via the `validate`
middleware. The parsed result **replaces** the raw input, so unknown fields are
stripped and can never reach a Prisma `data` object.

Frontend validation exists for immediacy only. It is never the security
boundary, and no endpoint may assume it ran.

---

## 6. Tenant isolation

- Never write `where: { tenantId }` by hand in a service — the extension does it,
  and a hand-written one can be forgotten.
- Cross-tenant access is always `runAsSystem('why', fn)`. The reason string is
  there to be read in review.
- Adding a model with a `tenant_id` column means adding it to
  `TENANT_SCOPED_MODELS`. A unit test fails the build if you forget.

---

## 7. Frontend

- **No mock data in a shipped screen.** Either wire it to a real endpoint or
  render `<PhasePlaceholder>` naming the phase that will. A screen full of
  invented figures is indistinguishable from a broken one.
- **Every data screen handles four states**: loading, empty, error, loaded. Use
  the shared `LoadingState` / `EmptyState` / `ErrorState` components.
- **All server state goes through React Query.** No `useEffect` + `fetch`.
- **All colour comes from design tokens** (`bg-surface`, `text-ink-muted`), never
  raw palette classes like `bg-slate-900`.
- Components take data as props. Data fetching lives in the route component.

---

## 8. Tests

| Layer       | Tool                | What it proves                                              |
| ----------- | ------------------- | ----------------------------------------------------------- |
| Unit        | Vitest              | A service's logic in isolation                              |
| Integration | Vitest + Supertest  | A route against a real database: status, shape, role checks |
| Component   | Testing Library     | A component renders and responds to interaction             |
| E2E         | Playwright (Ph. 32) | A critical journey end to end                               |
| Load        | k6 (Phase 32)       | Chat, ingestion and webhook endpoints under concurrency     |

Test names read as behaviour, not as method names: `'rejects a tenant-scoped
read with no tenant in context'`, not `'test findMany'`.

When a test fails, fix the code. The one time to change the test is when the
test itself encodes the wrong expectation — and then say so in the commit.

---

## 9. Security defaults

- Secrets come from the environment and are validated on boot. Nothing is read
  with a bare `process.env.X` outside `src/config/env.js`.
- Never log a token, password hash, API key or integration credential. The
  logger redacts these by path, but do not rely on it as the only defence.
- Sensitive actions write an `AuditLog` row in the same transaction as the
  change, not after it.
- New third-party dependencies need a reason in the PR description.

---

## 10. Commits and branches

Conventional Commits:

```
feat(billing): add proration to plan changes
fix(auth): rotate refresh token on reuse detection
chore(deps): bump prisma to 6.19
docs(schema): explain plan versioning
test(tenant): cover cross-tenant deleteMany
```

Scopes match the module area (`auth`, `billing`, `training`, `rag`, `admin`,
`tenant`, `widget`, `sdk`, `infra`).

Branches: `phase-NN/short-description`.

Every PR states which module numbers from `modules.md` it closes, and updates
those checkboxes in the same PR.

---

## 11. Definition of Done

A module is done when all of this is true — the same list as spec §12:

- [ ] Backend wired to Postgres through Prisma; no stubs
- [ ] REST endpoints match the API Route Reference
- [ ] Zod validation on every input
- [ ] Role/permission checks enforced and tested
- [ ] Unit + integration tests, plus one E2E happy path
- [ ] Security pass: rate limiting, sanitisation, auth middleware, audit logging
- [ ] Frontend on real endpoints, no mock data
- [ ] Loading, empty and error states on every screen
- [ ] Notification/email hooks fired on lifecycle events
- [ ] `phase-N.md` updated; `modules.md` checkbox ticked
