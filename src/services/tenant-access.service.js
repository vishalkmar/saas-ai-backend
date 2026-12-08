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
 * A member holds one role: a built-in one (`TenantRole`), or since Phase 40.6
 * a custom role the workspace made for itself (`customRoleId`).
 */

const KNOWN = new Set(TENANT_PERMISSIONS);

/** What `permissionsOfMember` needs to know about a member. */
export const MEMBER_ACCESS_SELECT = {
  id: true,
  tenantId: true,
  role: true,
  status: true,
  customRoleId: true,
  customRole: {
    select: {
      id: true,
      name: true,
      tenantId: true,
      side: true,
      permissions: { select: { permission: { select: { key: true, side: true } } } },
    },
  },
};

/** Whether the member's custom role (Phase 40.6) is one of this workspace's own. */
const ownCustomRole = (member) =>
  member.customRole && member.customRole.side === 'TENANT' && member.customRole.tenantId === member.tenantId
    ? member.customRole
    : null;

/**
 * The role a member holds, as the dashboard names it: a built-in role by its
 * enum value (`EDITOR`), a custom role by id.
 */
export function heldTenantRole(member) {
  const custom = ownCustomRole(member);
  if (custom) return { id: custom.id, name: custom.name, system: false };
  const entry = SYSTEM_TENANT_ROLES[member.role];
  return { id: member.role, name: entry?.name ?? member.role, system: true };
}

/**
 * The permissions of a workspace member, with `customRole` loaded
 * (MEMBER_ACCESS_SELECT).
 *
 * A custom role, when one is given, is the whole of their access: its rows,
 * filtered through the catalogue so a stale row grants nothing. The `role`
 * enum then only records the built-in role they last had, and is never Owner.
 */
export function permissionsOfMember(member) {
  const custom = ownCustomRole(member);
  if (custom) {
    return new Set(
      custom.permissions
        .map((link) => link.permission)
        .filter((permission) => permission.side === 'TENANT' && KNOWN.has(permission.key))
        .map((permission) => permission.key),
    );
  }
  return tenantRolePermissions(member.role);
}

async function withAccessFields(member) {
  if (member.customRoleId === undefined || (member.customRoleId && !member.customRole)) {
    return runAsSystem('load a member’s role', () =>
      prisma.tenantUser.findUnique({ where: { id: member.id }, select: MEMBER_ACCESS_SELECT }),
    );
  }
  return member;
}

/**
 * For responses about the signed-in member: their permissions (sorted, the
 * dashboard shows and hides by these) and their role's name.
 */
export async function memberFacts(member) {
  const full = (await withAccessFields(member)) ?? member;
  return { permissions: [...permissionsOfMember(full)].sort(), roleName: heldTenantRole(full).name };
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
      select: MEMBER_ACCESS_SELECT,
    }),
  );
  if (!member || member.status !== 'ACTIVE') return null;
  return { ...member, permissions: permissionsOfMember(member) };
}

/**
 * "What can this person do, and why" (Phase 40.6): the whole catalogue by
 * screen, each action marked with the role that grants it, or not.
 */
export function memberAccess(member) {
  const role = heldTenantRole(member);
  const held = permissionsOfMember(member);
  return {
    role,
    permissions: [...held].sort(),
    resources: tenantCatalogue().resources.map((resource) => ({
      key: resource.key,
      label: resource.label,
      actions: resource.actions.map((action) => ({
        permission: action.permission,
        label: action.label,
        level: action.level,
        via: held.has(action.permission) ? [role.name] : [],
      })),
    })),
  };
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
