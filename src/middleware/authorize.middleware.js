import { ForbiddenError, UnauthorizedError } from '../lib/errors.js';
import { createLogger } from '../lib/logger.js';
import { prisma } from '../lib/prisma.js';
import { runAsSystem } from '../lib/tenant-scope.js';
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
 * Restrict to specific tenant roles.
 * @param {...('OWNER'|'EDITOR'|'DEVELOPER')} roles
 */
export function requireTenantRole(...roles) {
  return (req, _res, next) => {
    if (req.auth?.kind !== 'user' || req.auth.realm !== 'TENANT_USER') {
      return next(new UnauthorizedError('Authentication is required.'));
    }
    if (req.auth.role === 'OWNER' || roles.includes(req.auth.role)) return next();

    log.warn({ role: req.auth.role, path: req.originalUrl }, 'Tenant role check failed');
    return next(new ForbiddenError('Your role does not allow this action.'));
  };
}

/**
 * Accept either a tenant user with one of `roles`, or an API key carrying
 * `scope`. Used by endpoints that serve both the dashboard and the public API.
 *
 * @param {string} scope
 * @param {...('OWNER'|'EDITOR'|'DEVELOPER')} roles
 */
export function requireTenantAccess(scope, ...roles) {
  return (req, _res, next) => {
    if (!req.auth) return next(new UnauthorizedError('Authentication is required.'));

    if (req.auth.kind === 'api_key') {
      if (!hasScope(req.auth.apiKey, scope)) {
        return next(new ForbiddenError(`This API key does not have the "${scope}" scope.`));
      }
      return next();
    }

    if (req.auth.realm !== 'TENANT_USER') {
      return next(new UnauthorizedError('Authentication is required.'));
    }
    if (req.auth.role === 'OWNER' || roles.includes(req.auth.role)) return next();

    return next(new ForbiddenError('Your role does not allow this action.'));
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
 * Fine-grained permission check against the `roles`/`permissions` tables, for
 * the custom roles layered on top of the built-in enum ones.
 *
 * The built-in role short-circuits it: a Super Admin never needs a row in a
 * join table to do their job, and requiring one would make bootstrapping the
 * platform depend on seed data being exactly right.
 *
 * @param {string} permissionKey
 */
export function requirePermission(permissionKey) {
  return async (req, _res, next) => {
    try {
      if (req.auth?.kind !== 'user') {
        return next(new UnauthorizedError('Authentication is required.'));
      }
      if (req.auth.role === 'SUPER_ADMIN' || req.auth.role === 'OWNER') return next();

      const customRoleId = await runAsSystem('resolve custom role for permission check', async () => {
        const user =
          req.auth.realm === 'ADMIN_STAFF'
            ? await prisma.adminStaff.findUnique({ where: { id: req.auth.userId } })
            : await prisma.tenantUser.findUnique({ where: { id: req.auth.userId } });
        return user?.customRoleId ?? null;
      });

      if (!customRoleId) {
        return next(new ForbiddenError('Your role does not allow this action.'));
      }

      const granted = await runAsSystem('check permission grant', () =>
        prisma.rolePermission.findFirst({
          where: { roleId: customRoleId, permission: { key: permissionKey } },
        }),
      );

      if (!granted) {
        log.warn({ permissionKey, role: req.auth.role }, 'Permission check failed');
        return next(new ForbiddenError('Your role does not allow this action.'));
      }

      return next();
    } catch (error) {
      return next(error);
    }
  };
}
