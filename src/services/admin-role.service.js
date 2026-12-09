import { ADMIN_PERMISSIONS, SYSTEM_ADMIN_ROLES, systemRolePermissions } from '../config/admin-access.js';
import { ConflictError, ForbiddenError, NotFoundError, ValidationError } from '../lib/errors.js';
import { createLogger } from '../lib/logger.js';
import { prisma } from '../lib/prisma.js';
import { runAsSystem } from '../lib/tenant-scope.js';
import { HELD_ROLES_SELECT, heldRoles, loadAdminAccess, permissionsOf } from './admin-access.service.js';
import { recordAudit } from './audit.service.js';
import { tellStaffAccessChanged } from './people-notification.service.js';

const log = createLogger('admin-roles');

/**
 * Admin roles (Phase 40.2): the built-in four, plus custom roles the Super
 * Admin builds from the permission catalogue.
 *
 * ## Nobody grants what they do not hold
 *
 * The rule that keeps delegation safe, as in AWS IAM: a person who may manage
 * roles can only put into a role permissions they hold themselves, and can
 * only hand somebody a role that is no bigger than their own. Without it,
 * "may edit roles" would quietly mean "may make themselves Super Admin".
 * A Super Admin holds everything, so the rule never limits them.
 *
 * ## Built-in roles are read-only
 *
 * They are defined in code and rewritten at every boot; editing one here would
 * be undone by the next deploy. To change one, clone it.
 */

const SYSTEM_KEYS = new Map(Object.entries(SYSTEM_ADMIN_ROLES).map(([role, entry]) => [entry.key, role]));

function presentSystem(role) {
  const entry = SYSTEM_ADMIN_ROLES[role];
  return {
    id: entry.key,
    key: entry.key,
    name: entry.name,
    description: entry.description,
    system: true,
    builtInRole: role,
    permissions: [...systemRolePermissions(role)].sort(),
  };
}

function presentCustom(row) {
  const known = new Set(ADMIN_PERMISSIONS);
  return {
    id: row.id,
    key: row.key,
    name: row.name,
    description: row.description,
    system: false,
    builtInRole: null,
    permissions: row.permissions
      .map((link) => link.permission.key)
      .filter((key) => known.has(key))
      .sort(),
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

const CUSTOM_INCLUDE = { permissions: { include: { permission: { select: { key: true } } } } };

/** Who holds each role, for the list and the role page. */
async function members() {
  const staff = await runAsSystem('list role members', () =>
    prisma.adminStaff.findMany({
      where: { deletedAt: null },
      select: {
        id: true,
        firstName: true,
        lastName: true,
        email: true,
        status: true,
        ...HELD_ROLES_SELECT,
      },
      orderBy: { firstName: 'asc' },
    }),
  );
  const byRole = new Map();
  for (const person of staff) {
    // Several roles per person since Phase 40.4: they count under each.
    for (const role of heldRoles(person)) {
      if (!byRole.has(role.id)) byRole.set(role.id, []);
      byRole.get(role.id).push({
        id: person.id,
        name: `${person.firstName} ${person.lastName}`.trim(),
        email: person.email,
        status: person.status,
      });
    }
  }
  return byRole;
}

export async function listAdminRoles() {
  const [custom, holders] = await Promise.all([
    runAsSystem('list custom admin roles', () =>
      prisma.role.findMany({
        where: { side: 'ADMIN', isSystem: false },
        include: CUSTOM_INCLUDE,
        orderBy: { name: 'asc' },
      }),
    ),
    members(),
  ]);
  const roles = [...Object.keys(SYSTEM_ADMIN_ROLES).map(presentSystem), ...custom.map(presentCustom)];
  return roles.map((role) => ({ ...role, memberCount: holders.get(role.id)?.length ?? 0 }));
}

async function findCustom(id) {
  const row = await runAsSystem('load a custom admin role', () =>
    prisma.role.findFirst({ where: { id, side: 'ADMIN', isSystem: false }, include: CUSTOM_INCLUDE }),
  );
  if (!row) throw new NotFoundError('Role');
  return row;
}

/** A role by id; built-in roles are addressed by their key (`sales`, …). */
export async function getAdminRole(id) {
  const holders = await members();
  const role = SYSTEM_KEYS.has(id) ? presentSystem(SYSTEM_KEYS.get(id)) : presentCustom(await findCustom(id));
  return { ...role, members: holders.get(role.id) ?? [] };
}

/** The permissions a role grants, for the escalation check. */
export async function permissionsOfRole(id) {
  if (SYSTEM_KEYS.has(id)) return systemRolePermissions(SYSTEM_KEYS.get(id));
  return new Set(presentCustom(await findCustom(id)).permissions);
}

/**
 * Refuse a grant bigger than the actor's own access.
 * @param {string} actorId
 * @param {Iterable<string>} permissions
 */
export async function assertMayGrant(actorId, permissions) {
  const actor = await loadAdminAccess(actorId);
  if (!actor) throw new ForbiddenError('Your account is no longer active.');
  const beyond = [...permissions].filter((key) => !actor.permissions.has(key));
  if (beyond.length > 0) {
    throw new ForbiddenError('You can only grant permissions you hold yourself.', { beyond: beyond.sort() });
  }
}

function cleanPermissions(permissions) {
  const known = new Set(ADMIN_PERMISSIONS);
  const unknown = permissions.filter((key) => !known.has(key));
  if (unknown.length > 0) {
    throw new ValidationError([
      { path: 'permissions', message: `Unknown permission(s): ${unknown.join(', ')}` },
    ]);
  }
  return [...new Set(permissions)].sort();
}

async function assertNameFree(name, exceptId) {
  const builtIn = Object.values(SYSTEM_ADMIN_ROLES).some(
    (entry) => entry.name.toLowerCase() === name.toLowerCase(),
  );
  const clash =
    builtIn ||
    (await runAsSystem('check role name', () =>
      prisma.role.findFirst({
        where: {
          side: 'ADMIN',
          name: { equals: name, mode: 'insensitive' },
          ...(exceptId ? { id: { not: exceptId } } : {}),
        },
        select: { id: true },
      }),
    ));
  if (clash) throw new ValidationError([{ path: 'name', message: 'A role with this name already exists.' }]);
}

async function freeKey(name) {
  const base =
    name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '_')
      .replace(/^_+|_+$/g, '')
      .slice(0, 40) || 'role';
  const taken = new Set(
    (
      await runAsSystem('role keys', () =>
        prisma.role.findMany({ where: { side: 'ADMIN', key: { startsWith: base } }, select: { key: true } }),
      )
    ).map((row) => row.key),
  );
  if (!taken.has(base) && !SYSTEM_KEYS.has(base)) return base;
  for (let n = 2; ; n += 1) if (!taken.has(`${base}_${n}`)) return `${base}_${n}`;
}

async function writePermissions(roleId, keys) {
  const rows = await prisma.permission.findMany({ where: { side: 'ADMIN', key: { in: keys } }, select: { id: true } });
  await prisma.$transaction([
    prisma.rolePermission.deleteMany({ where: { roleId } }),
    prisma.rolePermission.createMany({ data: rows.map((row) => ({ roleId, permissionId: row.id })) }),
  ]);
}

export async function createAdminRole({ actorId, name, description, permissions }) {
  const keys = cleanPermissions(permissions);
  await assertMayGrant(actorId, keys);
  await assertNameFree(name);

  const role = await runAsSystem('create a custom admin role', async () => {
    const record = await prisma.role.create({
      data: {
        side: 'ADMIN',
        key: await freeKey(name),
        name,
        description: description || null,
        isSystem: false,
      },
    });
    await writePermissions(record.id, keys);
    return record;
  });

  await recordAudit({
    action: 'role.created',
    entityType: 'Role',
    entityId: role.id,
    after: { name, permissions: keys },
  });
  log.info({ roleId: role.id, permissions: keys.length }, 'Admin role created');
  return getAdminRole(role.id);
}

export async function updateAdminRole({ actorId, id, name, description, permissions }) {
  if (SYSTEM_KEYS.has(id)) {
    throw new ConflictError('Built-in roles cannot be edited. Clone it to make a role you can change.');
  }
  const before = presentCustom(await findCustom(id));
  // Security phase: editing a role at all needs the actor to cover what it
  // grants now, or staff could strip a more powerful colleague's role.
  await assertMayGrant(actorId, before.permissions);
  if (name !== undefined) await assertNameFree(name, id);

  let keys;
  if (permissions !== undefined) {
    keys = cleanPermissions(permissions);
    // Only what is being *added* needs the actor to hold it: removing a
    // permission the actor lacks is taking power away, which is always allowed.
    await assertMayGrant(
      actorId,
      keys.filter((key) => !before.permissions.includes(key)),
    );
  }

  // Phase 40.9: who holds it, and what each could do before, to tell them.
  const holders = keys ? await holdersOf(id) : [];
  const was = new Map();
  for (const person of holders) was.set(person.id, await permissionsOf(person));

  await runAsSystem('update a custom admin role', async () => {
    await prisma.role.update({
      where: { id },
      data: {
        ...(name !== undefined ? { name } : {}),
        ...(description !== undefined ? { description: description || null } : {}),
      },
    });
    if (keys) await writePermissions(id, keys);
  });

  const after = await getAdminRole(id);
  await recordAudit({
    action: 'role.updated',
    entityType: 'Role',
    entityId: id,
    before: { name: before.name, description: before.description, permissions: before.permissions },
    after: { name: after.name, description: after.description, permissions: after.permissions },
  });
  for (const person of await holdersOf(id)) {
    if (!was.has(person.id)) continue;
    await tellStaffAccessChanged(
      person.id,
      heldRoles(person)
        .map((role) => role.name)
        .join(' + '),
      was.get(person.id),
      await permissionsOf(person),
      false,
    );
  }
  return after;
}

/** Staff holding a role, with what `permissionsOf` needs. */
function holdersOf(roleId) {
  return runAsSystem('find role holders', () =>
    prisma.adminStaff.findMany({
      where: { deletedAt: null, status: 'ACTIVE', roles: { some: { roleId } } },
      select: { id: true, ...HELD_ROLES_SELECT },
    }),
  );
}

/**
 * Delete a custom role — only once nobody holds it, as AWS refuses to delete an
 * attached policy. Silently dropping people back to their built-in role would
 * change what they can do without anyone deciding it.
 */
export async function deleteAdminRole(id) {
  if (SYSTEM_KEYS.has(id)) throw new ConflictError('Built-in roles cannot be deleted.');
  const role = await findCustom(id);
  const holders = await runAsSystem('count role holders', () =>
    prisma.adminStaffRole.count({ where: { roleId: id, adminStaff: { deletedAt: null } } }),
  );
  if (holders > 0) {
    throw new ConflictError(
      `${holders} member${holders === 1 ? '' : 's'} of staff still hold${holders === 1 ? 's' : ''} this role. Give them another role first.`,
      { holders },
    );
  }

  await runAsSystem('delete a custom admin role', () =>
    prisma.$transaction([
      // Only removed (soft-deleted) staff can still be linked here.
      prisma.adminStaffRole.deleteMany({ where: { roleId: id } }),
      prisma.role.delete({ where: { id } }),
    ]),
  );
  await recordAudit({
    action: 'role.deleted',
    entityType: 'Role',
    entityId: id,
    before: { name: role.name, permissions: presentCustom(role).permissions },
  });
  return { id, deleted: true };
}
