import { AsyncLocalStorage } from 'node:async_hooks';

/**
 * Per-request context, propagated without threading a `ctx` argument through
 * every service signature.
 *
 * It carries the identity of the caller, which is what tenant isolation
 * (src/lib/tenant-scope.js) and audit logging both read. Nothing outside the
 * auth middleware may ever *set* the tenantId — see `runWithContext`.
 *
 * @typedef {object} RequestContext
 * @property {string} requestId
 * @property {string|null} tenantId       resolved tenant for this request
 * @property {string|null} actorId
 * @property {string|null} actorEmail
 * @property {'ADMIN_STAFF'|'TENANT_USER'|'API_KEY'|'SYSTEM'|'END_USER'|null} actorType
 * @property {string|null} role
 * @property {boolean} impersonating      true when an admin is viewing-as a tenant
 * @property {string|null} ip
 * @property {string|null} userAgent
 * @property {Map<string, unknown>} [planMemo] per-request cache of resolved plan
 *   entitlements (see services/plan.service.js). Deliberately request-scoped:
 *   caching authorisation data across requests means a downgrade keeps granting
 *   access until the cache expires.
 */

const storage = new AsyncLocalStorage();

/** @returns {RequestContext|undefined} */
export function getContext() {
  return storage.getStore();
}

/**
 * @param {Partial<RequestContext>} context
 * @param {() => any} fn
 */
export function runWithContext(context, fn) {
  /** @type {RequestContext} */
  const full = {
    requestId: context.requestId ?? 'unknown',
    tenantId: context.tenantId ?? null,
    actorId: context.actorId ?? null,
    actorEmail: context.actorEmail ?? null,
    actorType: context.actorType ?? null,
    role: context.role ?? null,
    impersonating: context.impersonating ?? false,
    ip: context.ip ?? null,
    userAgent: context.userAgent ?? null,
  };
  return storage.run(full, fn);
}

/**
 * Mutate the *current* context in place. Only the auth middleware should call
 * this, and only once per request, when it has verified who the caller is.
 * @param {Partial<RequestContext>} patch
 */
export function setContext(patch) {
  const store = storage.getStore();
  if (!store) return;
  Object.assign(store, patch);
}

export function getRequestId() {
  return storage.getStore()?.requestId ?? null;
}

/** The tenant the current request is allowed to touch, or null for admin/public. */
export function getTenantId() {
  return storage.getStore()?.tenantId ?? null;
}
