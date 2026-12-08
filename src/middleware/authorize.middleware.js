import { ForbiddenError, PasswordChangeRequiredError, UnauthorizedError } from '../lib/errors.js';
import { createLogger } from '../lib/logger.js';
import { isAdminPermission } from '../config/admin-access.js';
import { isTenantPermission } from '../config/tenant-access.js';
import { loadAdminAccess } from '../services/admin-access.service.js';
import { loadTenantAccess } from '../services/tenant-access.service.js';
import { hasScope } from '../services/api-key.service.js';

const log = createLogger('authorize');

/**
 * What an authenticated caller is allowed to do.
 *
 * `authenticate` answers "who is this?"; this module answers "may they?".
 * Keeping them apart means a route can require identity without a role check
 * (`/auth/me`) or a role without re-deriving identity.
 *
 * Role sets mirror the permissions matrix in spec §10.1.
 */

/**
 * Restrict to specific admin roles.
 * @param {...('SUPER_ADMIN'|'FINANCE_ADMIN'|'SUPPORT_AGENT'|'SALES')} roles
 */
export function requireAdminRole(...roles) {
  return (req, _res, next) => {
    if (req.auth?.kind !== 'user' || req.auth.realm !== 'ADMIN_STAFF') {
      return next(new UnauthorizedError('Authentication is required.'));
    }
    // Super Admin is the break-glass role and is never excluded by omission —
    // otherwise every new route needs remembering to list it.
    if (req.auth.role === 'SUPER_ADMIN' || roles.includes(req.auth.role)) return next();

    log.warn({ role: req.auth.role, path: req.originalUrl }, 'Admin role check failed');
    return next(new ForbiddenError('Your role does not allow this action.'));
  };
}

/**
 * The signed-in workspace member's access, loaded once per request (Phase 40.5).
 *
 * Fresh from the database rather than from the token, as on the admin side:
 * a member removed from the team, or given another role, is held to it on the
 * next request. One who is no longer active is treated as signed out (401).
 */
/**
 * @param {import('express').Request} req
 * @param {{ allowPasswordChange?: boolean }} [options]  as for `adminAccessOf`
 *   (Phase 40.8): a temporary password opens nothing but the change form.
 */
export async function tenantAccessOf(req, { allowPasswordChange = false } = {}) {
  if (req.auth?.kind !== 'user' || req.auth.realm !== 'TENANT_USER') {
    throw new UnauthorizedError('Authentication is required.');
  }
  // Memoised: several guards on one route share one lookup.
  req.tenantAccess ??= loadTenantAccess(req.auth.userId, req.auth.tenantId);
  const access = await req.tenantAccess;
  if (!access) throw new UnauthorizedError('Your account is no longer active in this workspace.');
  // Somebody viewing as them is not held to their password.
  if (access.mustChangePassword && !allowPasswordChange && !req.auth.impersonator) {
    throw new PasswordChangeRequiredError();
  }
  return access;
}

function assertKnownTenantPermissions(permissions) {
  for (const key of permissions) {
    if (!isTenantPermission(key)) throw new Error(`Unknown workspace permission "${key}"`);
  }
}

function checkTenantPermissions(req, permissions) {
  return tenantAccessOf(req).then((access) => {
    const missing = permissions.filter((key) => !access.permissions.has(key));
    if (missing.length === 0) return null;
    log.warn({ missing, role: access.role, path: req.originalUrl }, 'Workspace permission check failed');
    return new ForbiddenError('You do not have permission to do this.', { missing });
  });
}

/**
 * Allow a workspace member only if they hold **every** listed permission.
 *
 * Routes name permissions, never roles (see config/tenant-access.js). An
 * unknown key fails at start-up, not at the first request to that route.
 *
 * @param {...string} permissions `resource:action` keys
 */
export function requireTenantPermission(...permissions) {
  assertKnownTenantPermissions(permissions);
  const guard = (req, _res, next) => {
    checkTenantPermissions(req, permissions).then((error) => next(error ?? undefined), next);
  };
  // Read by tests/unit/tenant-access.test.js, which walks every route.
  guard.tenantPermissions = permissions;
  return guard;
}

/**
 * Accept either a workspace member holding `permissions`, or an API key
 * carrying `scope`. For endpoints that serve both the dashboard and the API.
 *
 * @param {string} scope
 * @param {...string} permissions
 */
export function requireTenantAccess(scope, ...permissions) {
  assertKnownTenantPermissions(permissions);
  return (req, _res, next) => {
    if (!req.auth) return next(new UnauthorizedError('Authentication is required.'));
    if (req.auth.kind === 'api_key') {
      if (!hasScope(req.auth.apiKey, scope)) {
        return next(new ForbiddenError(`This API key does not have the "${scope}" scope.`));
      }
      return next();
    }
    return checkTenantPermissions(req, permissions).then((error) => next(error ?? undefined), next);
  };
}

/** Require a specific API-key scope. */
export function requireScope(scope) {
  return (req, _res, next) => {
    if (req.auth?.kind !== 'api_key') {
      return next(new UnauthorizedError('An API key is required for this endpoint.'));
    }
    if (!hasScope(req.auth.apiKey, scope)) {
      return next(new ForbiddenError(`This API key does not have the "${scope}" scope.`));
    }
    return next();
  };
}

/**
 * Block an action while an admin is impersonating a tenant.
 *
 * View-as exists so support can *see* what a customer sees. An admin
 * accidentally cancelling a subscription or deleting an agent while wearing the
 * customer's identity would be indistinguishable, in every log and every
 * downstream record, from the customer doing it themselves. Read freely; write
 * nothing that moves money, access or data.
 */
export function blockDuringImpersonation(req, _res, next) {
  if (req.auth?.impersonator) {
    return next(
      new ForbiddenError('This action is not available while viewing a workspace as an administrator.'),
    );
  }
  return next();
}

/**
 * The admin's access, loaded once per request (Phase 40.1).
 *
 * Fresh from the database rather than from the token, so a role change or a
 * disabled account takes effect on the very next request. A staff member who
 * is no longer active is treated as signed out (401), not as forbidden: their
 * session is over, and the console should send them to the sign-in page.
 */
/**
 * @param {import('express').Request} req
 * @param {{ allowPasswordChange?: boolean }} [options]  `true` only where a
 *   temporary password must not block the call (`/me`, so the console can
 *   tell where to send them).
 */
export async function adminAccessOf(req, { allowPasswordChange = false } = {}) {
  if (req.auth?.kind !== 'user' || req.auth.realm !== 'ADMIN_STAFF') {
    throw new UnauthorizedError('Authentication is required.');
  }
  // The promise is memoised, so several guards on one route share one lookup.
  req.adminAccess ??= loadAdminAccess(req.auth.userId);
  const access = await req.adminAccess;
  if (!access) throw new UnauthorizedError('Your account is no longer active.');
  // Phase 40.3: a password somebody else chose opens nothing but the change form.
  if (access.mustChangePassword && !allowPasswordChange) throw new PasswordChangeRequiredError();
  return access;
}

/** Whether the signed-in admin holds a permission. Throws when nobody is signed in. */
export async function adminCan(req, permission) {
  return (await adminAccessOf(req)).permissions.has(permission);
}

/**
 * Allow the request only if the admin holds **every** listed permission.
 *
 * Routes name permissions, never roles (see config/admin-access.js). An
 * unknown key is a programming error and fails at start-up, not at the first
 * request somebody makes to that route.
 *
 * @param {...string} permissions `resource:action` keys
 */
export function requireAdminPermission(...permissions) {
  for (const key of permissions) {
    if (!isAdminPermission(key)) throw new Error(`Unknown admin permission "${key}"`);
  }
  return async (req, _res, next) => {
    try {
      const access = await adminAccessOf(req);
      const missing = permissions.filter((key) => !access.permissions.has(key));
      if (missing.length === 0) return next();

      log.warn({ missing, role: access.role, path: req.originalUrl }, 'Admin permission check failed');
      return next(new ForbiddenError('You do not have permission to do this.', { missing }));
    } catch (error) {
      return next(error);
    }
  };
}
