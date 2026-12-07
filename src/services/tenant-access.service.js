import {
  SYSTEM_TENANT_ROLES,
  TENANT_PERMISSIONS,
  TENANT_RESOURCES,
  tenantRolePermissions,
} from '../config/tenant-access.js';
import { prisma } from '../lib/prisma.js';
import { runAsSystem } from '../lib/tenant-scope.js';
import { syncPermissionCatalogue } from './permission-sync.service.js';

/**
 * What a member of a workspace may do, resolved fresh on every request
 * (Phase 40.5) — the customer-side twin of admin-access.service.js.
 *
 * Read from the database, not from the access token: a member removed from
 * the team, or moved to another role, is held to it on the next click, not a
 * quarter of an hour later when their token runs out.
 *
 * Today a member's access is their built-in role (`TenantRole`). Custom roles
 * made by the workspace Owner come in Phase 40.6 and resolve here too.
 */

/** The permissions of a workspace member. */
export function permissionsOfMember(member) {
  return tenantRolePermissions(member.role);
}

/** Sorted, for responses: the dashboard shows and hides by these. */
export function memberPermissionList(member) {
  return [...permissionsOfMember(member)].sort();
}

/**
 * The signed-in member, with their permissions. `null` when the account is
 * gone, not active, or no longer in this workspace — treated as signed out.
 *
 * @param {string} userId
 * @param {string} tenantId  from the token; must still match
 */
export async function loadTenantAccess(userId, tenantId) {
  const member = await runAsSystem('load a member for an access check', () =>
    prisma.tenantUser.findFirst({
      where: { id: userId, tenantId, deletedAt: null },
      select: { id: true, tenantId: true, role: true, status: true },
    }),
  );
  if (!member || member.status !== 'ACTIVE') return null;
  return { ...member, permissions: permissionsOfMember(member) };
}

/** The catalogue, for the team screens and (40.6) the roles editor. */
export function tenantCatalogue() {
  return {
    resources: TENANT_RESOURCES.map((resource) => ({
      ...resource,
      actions: resource.actions.map((action) => ({
        ...action,
        permission: `${resource.key}:${action.key}`,
      })),
    })),
    systemRoles: Object.entries(SYSTEM_TENANT_ROLES).map(([role, entry]) => ({
      role,
      key: entry.key,
      name: entry.name,
      description: entry.description,
      permissions: [...tenantRolePermissions(role)].sort(),
    })),
  };
}

/** Bring the workspace `permissions` and built-in role rows in line with the catalogue. Run at boot. */
export function syncTenantCatalogue() {
  return syncPermissionCatalogue({
    side: 'TENANT',
    resources: TENANT_RESOURCES,
    permissions: TENANT_PERMISSIONS,
    systemRoles: SYSTEM_TENANT_ROLES,
    permissionsOfRole: tenantRolePermissions,
  });
}
