import {
  ADMIN_PERMISSIONS,
  ADMIN_RESOURCES,
  SYSTEM_ADMIN_ROLES,
  systemRolePermissions,
} from '../config/admin-access.js';
import { prisma } from '../lib/prisma.js';
import { runAsSystem } from '../lib/tenant-scope.js';
import { syncPermissionCatalogue } from './permission-sync.service.js';

/**
 * What an admin may do, resolved fresh on every request (Phase 40.1).
 *
 * Read from the database, not from the access token. A token lives for fifteen
 * minutes; a role taken away, or an account disabled, has to stop working on
 * the next click, not a quarter of an hour later.
 *
 * Built-in roles resolve from code (`SYSTEM_ADMIN_ROLES`), so they are always
 * exactly what the code says. A custom role (Phase 40.2) resolves from its rows
 * in `role_permissions`, filtered through the catalogue so a stale row naming a
 * permission that no longer exists grants nothing.
 */

const SYSTEM_BY_KEY = new Map(Object.entries(SYSTEM_ADMIN_ROLES).map(([role, entry]) => [entry.key, role]));

/**
 * The roles a member of staff holds (Phase 40.4), as the console names them:
 * built-in roles by key (`sales`), custom roles by id.
 *
 * - A Super Admin holds Super Admin, and nothing else matters.
 * - Otherwise, the roles attached in `admin_staff_roles`, adding up.
 * - With none attached, the built-in `role` alone (every account before 40.4).
 *
 * @param {{ role: string, roles?: Array<{ role: { id: string, key: string, name: string, isSystem: boolean } }> }} staff
 */
export function heldRoles(staff) {
  if (staff.role === 'SUPER_ADMIN' || !staff.roles?.length) {
    const entry = SYSTEM_ADMIN_ROLES[staff.role];
    return [{ id: entry.key, rowId: null, name: entry.name, system: true, builtInRole: staff.role }];
  }
  return staff.roles.map(({ role }) => ({
    id: role.isSystem ? role.key : role.id,
    rowId: role.id,
    name: role.name,
    system: role.isSystem,
    builtInRole: role.isSystem ? (SYSTEM_BY_KEY.get(role.key) ?? null) : null,
  }));
}

/** The select that gives `heldRoles`, and the per-person exceptions (40.7), what they need. */
export const HELD_ROLES_SELECT = {
  role: true,
  roles: {
    select: { role: { select: { id: true, key: true, name: true, isSystem: true } } },
    orderBy: { createdAt: 'asc' },
  },
  permissionOverrides: {
    where: { permission: { side: 'ADMIN' } },
    select: { effect: true, permission: { select: { key: true } } },
  },
};

/**
 * One person's exceptions to their roles (Phase 40.7): permissions added for
 * them alone (`allow`) and permissions taken from them although a role grants
 * them (`deny`). Filtered through the catalogue; a Super Admin has none.
 *
 * @returns {{ allow: Set<string>, deny: Set<string> }}
 */
export function overridesOf(staff) {
  const allow = new Set();
  const deny = new Set();
  if (staff.role === 'SUPER_ADMIN') return { allow, deny };
  const known = new Set(ADMIN_PERMISSIONS);
  for (const row of staff.permissionOverrides ?? []) {
    const key = row.permission.key;
    if (known.has(key)) (row.effect === 'DENY' ? deny : allow).add(key);
  }
  return { allow, deny };
}

/**
 * What each held role grants. Built-in roles resolve from code, so they are
 * always exactly what the code says; custom roles from their rows, filtered
 * through the catalogue so a stale row grants nothing.
 *
 * @returns {Promise<Array<{ role: ReturnType<typeof heldRoles>[number], permissions: Set<string> }>>}
 */
export async function grantsOf(staff) {
  const held = heldRoles(staff);
  const customIds = held.filter((role) => !role.system).map((role) => role.rowId);
  const rows = customIds.length
    ? await runAsSystem('resolve custom admin roles', () =>
        prisma.rolePermission.findMany({
          where: { roleId: { in: customIds }, role: { side: 'ADMIN' }, permission: { side: 'ADMIN' } },
          select: { roleId: true, permission: { select: { key: true } } },
        }),
      )
    : [];
  const known = new Set(ADMIN_PERMISSIONS);
  return held.map((role) => ({
    role,
    permissions: role.system
      ? systemRolePermissions(role.builtInRole)
      : new Set(
          rows
            .filter((row) => row.roleId === role.rowId && known.has(row.permission.key))
            .map((row) => row.permission.key),
        ),
  }));
}

/**
 * Everything a member of staff may do: the union of their roles, plus what
 * was added for them, minus what was taken from them (40.7). A denial wins.
 *
 * @param {{ id?: string, role: string, roles?: Array<object> }} staff  with `roles`
 *   loaded (HELD_ROLES_SELECT); without it they are read here by `id`.
 * @returns {Promise<Set<string>>}
 */
export async function permissionsOf(staff) {
  if (staff.role === 'SUPER_ADMIN') return systemRolePermissions('SUPER_ADMIN');
  let subject = staff;
  if (!staff.roles && staff.id) {
    subject = await runAsSystem('load held roles', () =>
      prisma.adminStaff.findUnique({ where: { id: staff.id }, select: HELD_ROLES_SELECT }),
    );
  }
  const union = new Set();
  for (const grant of await grantsOf(subject ?? staff)) for (const key of grant.permissions) union.add(key);
  const { allow, deny } = overridesOf(subject ?? staff);
  for (const key of allow) union.add(key);
  for (const key of deny) union.delete(key);
  return union;
}

/**
 * The signed-in admin, with their permissions. `null` when the account is gone
 * or no longer active — the caller treats that as signed out.
 *
 * @param {string} staffId
 */
export async function loadAdminAccess(staffId) {
  const staff = await runAsSystem('load an admin for an access check', () =>
    prisma.adminStaff.findFirst({
      where: { id: staffId, deletedAt: null },
      select: { id: true, status: true, mustChangePassword: true, ...HELD_ROLES_SELECT },
    }),
  );
  if (!staff || staff.status !== 'ACTIVE') return null;
  return { ...staff, permissions: await permissionsOf(staff) };
}

/**
 * "What can this person do, and why" (Phase 40.4): every permission they
 * hold, with the roles that grant it.
 */
export async function effectiveAccess(staff) {
  const grants = await grantsOf(staff);
  const { allow, deny } = overridesOf(staff);
  // `via`: the roles that grant it. 40.7 adds the person's own exceptions.
  const via = new Map();
  for (const { role, permissions } of grants) {
    for (const key of permissions) {
      if (!via.has(key)) via.set(key, []);
      via.get(key).push(role.name);
    }
  }
  const granted = (key) => !deny.has(key) && (allow.has(key) || via.has(key));
  const overrideOf = (key) => {
    if (deny.has(key)) return 'DENY';
    return allow.has(key) ? 'ALLOW' : null;
  };
  const effective = new Set([...via.keys(), ...allow].filter(granted));
  return {
    roles: grants.map(({ role, permissions }) => ({
      id: role.id,
      name: role.name,
      system: role.system,
      permissionCount: permissions.size,
    })),
    permissions: [...effective].sort().map((permission) => ({
      permission,
      via: [...(via.get(permission) ?? []), ...(allow.has(permission) ? [ADDED_FOR_THEM] : [])],
    })),
    overrides: { allow: [...allow].sort(), deny: [...deny].sort() },
    // The whole catalogue by screen, each action marked: the "what can they
    // do" matrix, readable without access to the roles editor.
    resources: adminCatalogue().resources.map((resource) => ({
      key: resource.key,
      label: resource.label,
      actions: resource.actions.map((action) => ({
        permission: action.permission,
        label: action.label,
        level: action.level,
        via: via.get(action.permission) ?? [],
        granted: granted(action.permission),
        override: overrideOf(action.permission),
      })),
    })),
  };
}

/** How the access view names a permission added for one person. */
export const ADDED_FOR_THEM = 'Added for this person';

/** Sorted, for responses: the UI shows and hides by these. */
export async function permissionListOf(staff) {
  return [...(await permissionsOf(staff))].sort();
}

/** The catalogue, for the roles editor and the "who can do what" view. */
export function adminCatalogue() {
  return {
    resources: ADMIN_RESOURCES.map((resource) => ({
      ...resource,
      actions: resource.actions.map((action) => ({
        ...action,
        permission: `${resource.key}:${action.key}`,
      })),
    })),
    systemRoles: Object.entries(SYSTEM_ADMIN_ROLES).map(([role, entry]) => ({
      role,
      key: entry.key,
      name: entry.name,
      description: entry.description,
      permissions: [...systemRolePermissions(role)].sort(),
    })),
  };
}

/** Bring the admin `permissions` and system `roles` rows in line with the catalogue. Run at boot. */
export function syncAdminCatalogue() {
  return syncPermissionCatalogue({
    side: 'ADMIN',
    resources: ADMIN_RESOURCES,
    permissions: ADMIN_PERMISSIONS,
    systemRoles: SYSTEM_ADMIN_ROLES,
    permissionsOfRole: systemRolePermissions,
  });
}
