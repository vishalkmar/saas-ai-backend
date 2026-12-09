import { randomUUID } from 'node:crypto';

import { SYSTEM_TENANT_ROLES, TENANT_PERMISSIONS, tenantRolePermissions } from '../config/tenant-access.js';
import { ConflictError, ForbiddenError, NotFoundError, ValidationError } from '../lib/errors.js';
import { createLogger } from '../lib/logger.js';
import { prisma } from '../lib/prisma.js';
import { runAsSystem } from '../lib/tenant-scope.js';
import { recordAudit } from './audit.service.js';
import {
  MEMBER_ACCESS_SELECT,
  heldTenantRole,
  memberAccess,
  memberOverridesOf,
  permissionsOfMember,
} from './tenant-access.service.js';
import { revokeAllSessions } from './token.service.js';
import { tellMemberAccessChanged } from './people-notification.service.js';

const log = createLogger('tenant-roles');

/**
 * A workspace's roles (Phase 40.6): the three built-in ones, plus custom roles
 * the workspace builds for itself from the permission catalogue.
 *
 * ## Whose roles
 *
 * A custom role belongs to one workspace (`roles.tenant_id`). The `roles`
 * table is not tenant-scoped by the Prisma extension — built-in and admin rows
 * have no tenant — so every query here names the tenant itself, and a role id
 * from another workspace is simply not found.
 *
 * ## Nobody grants what they do not hold
 *
 * As on the admin side: someone who may manage the team can only put into a
 * role, or hand to a colleague, permissions they hold themselves, and can only
 * change or remove colleagues whose access is within their own. An Owner holds
 * everything, so the rule never limits an Owner; it is what stops a "team
 * admin" role from quietly being a way to become Owner.
 */

/** A workspace has a handful of roles, not hundreds. */
export const MAX_CUSTOM_ROLES = 20;

const BUILT_IN = Object.keys(SYSTEM_TENANT_ROLES);
const KNOWN = new Set(TENANT_PERMISSIONS);
const ROLE_INCLUDE = { permissions: { select: { permission: { select: { key: true, side: true } } } } };

function presentBuiltIn(role) {
  const entry = SYSTEM_TENANT_ROLES[role];
  return {
    id: role,
    name: entry.name,
    description: entry.description,
    system: true,
    permissions: [...tenantRolePermissions(role)].sort(),
  };
}

function presentCustom(row) {
  return {
    id: row.id,
    name: row.name,
    description: row.description,
    system: false,
    permissions: row.permissions
      .map((link) => link.permission)
      .filter((permission) => permission.side === 'TENANT' && KNOWN.has(permission.key))
      .map((permission) => permission.key)
      .sort(),
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

/** Everyone in the workspace, by the role they hold. */
async function membersByRole(tenantId) {
  const people = await runAsSystem('list role holders', () =>
    prisma.tenantUser.findMany({
      where: { tenantId, deletedAt: null },
      select: { ...MEMBER_ACCESS_SELECT, firstName: true, lastName: true, email: true },
      orderBy: { firstName: 'asc' },
    }),
  );
  const byRole = new Map();
  for (const person of people) {
    const { id } = heldTenantRole(person);
    if (!byRole.has(id)) byRole.set(id, []);
    byRole.get(id).push({
      id: person.id,
      name: `${person.firstName} ${person.lastName}`.trim(),
      email: person.email,
      status: person.status,
    });
  }
  return byRole;
}

async function findCustom(tenantId, id) {
  const row = await runAsSystem('load a workspace role', () =>
    prisma.role.findFirst({
      where: { id, tenantId, side: 'TENANT', isSystem: false },
      include: ROLE_INCLUDE,
    }),
  );
  if (!row) throw new NotFoundError('Role');
  return row;
}

const isUuid = (value) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);

/** The roles of a workspace, with who holds each. */
export async function listTenantRoles(tenantId) {
  const [custom, holders] = await Promise.all([
    runAsSystem('list workspace roles', () =>
      prisma.role.findMany({
        where: { tenantId, side: 'TENANT', isSystem: false },
        include: ROLE_INCLUDE,
        orderBy: { name: 'asc' },
      }),
    ),
    membersByRole(tenantId),
  ]);
  return [...BUILT_IN.map(presentBuiltIn), ...custom.map(presentCustom)].map((role) => ({
    ...role,
    members: holders.get(role.id) ?? [],
  }));
}

/** One role: a built-in one by its name (`EDITOR`), a custom one by id. */
export async function getTenantRole(tenantId, id) {
  const holders = await membersByRole(tenantId);
  let role;
  if (BUILT_IN.includes(id)) role = presentBuiltIn(id);
  else if (isUuid(id)) role = presentCustom(await findCustom(tenantId, id));
  else throw new NotFoundError('Role');
  return { ...role, members: holders.get(role.id) ?? [] };
}

/** What a role grants: for the escalation check. */
async function permissionsOfRole(tenantId, id) {
  if (BUILT_IN.includes(id)) return tenantRolePermissions(id);
  if (!isUuid(id)) throw new NotFoundError('Role');
  return new Set(presentCustom(await findCustom(tenantId, id)).permissions);
}

/**
 * Refuse a grant bigger than the actor's own access.
 * @param {{ permissions: Set<string> }} actor  from `tenantAccessOf`
 * @param {Iterable<string>} permissions
 */
function assertMayGrant(actor, permissions) {
  const beyond = [...permissions].filter((key) => !actor.permissions.has(key)).sort();
  if (beyond.length > 0) {
    throw new ForbiddenError('You can only grant permissions you hold yourself.', { beyond });
  }
}

/** Refuse acting on a colleague whose access is bigger than the actor's. */
export async function assertMayManageMember(actor, tenantId, memberId) {
  const member = await loadMember(tenantId, memberId);
  const beyond = [...permissionsOfMember(member)].filter((key) => !actor.permissions.has(key)).sort();
  if (beyond.length > 0) {
    throw new ForbiddenError('This person can do things you cannot, so you cannot change their access.', {
      beyond,
    });
  }
  return member;
}

async function loadMember(tenantId, memberId) {
  const member = await runAsSystem('load a member', () =>
    prisma.tenantUser.findFirst({
      where: { id: memberId, tenantId, deletedAt: null },
      select: { ...MEMBER_ACCESS_SELECT, firstName: true, lastName: true, email: true, phone: true },
    }),
  );
  if (!member) throw new NotFoundError('Team member');
  return member;
}

function cleanPermissions(permissions) {
  const unknown = permissions.filter((key) => !KNOWN.has(key));
  if (unknown.length > 0) {
    throw new ValidationError([
      { path: 'permissions', message: `Unknown permission(s): ${unknown.join(', ')}` },
    ]);
  }
  return [...new Set(permissions)].sort();
}

async function assertNameFree(tenantId, name, exceptId) {
  const builtIn = Object.values(SYSTEM_TENANT_ROLES).some(
    (entry) => entry.name.toLowerCase() === name.toLowerCase(),
  );
  const clash =
    builtIn ||
    (await runAsSystem('check role name', () =>
      prisma.role.findFirst({
        where: {
          tenantId,
          side: 'TENANT',
          name: { equals: name, mode: 'insensitive' },
          ...(exceptId ? { id: { not: exceptId } } : {}),
        },
        select: { id: true },
      }),
    ));
  if (clash) throw new ValidationError([{ path: 'name', message: 'A role with this name already exists.' }]);
}

async function writePermissions(tx, roleId, keys) {
  const rows = await tx.permission.findMany({
    where: { side: 'TENANT', key: { in: keys } },
    select: { id: true },
  });
  await tx.rolePermission.deleteMany({ where: { roleId } });
  await tx.rolePermission.createMany({ data: rows.map((row) => ({ roleId, permissionId: row.id })) });
}

export async function createTenantRole(tenantId, actor, { name, description, permissions }) {
  const keys = cleanPermissions(permissions);
  assertMayGrant(actor, keys);
  await assertNameFree(tenantId, name);
  const count = await runAsSystem('count workspace roles', () =>
    prisma.role.count({ where: { tenantId, side: 'TENANT', isSystem: false } }),
  );
  if (count >= MAX_CUSTOM_ROLES) {
    throw new ConflictError(`A workspace can have up to ${MAX_CUSTOM_ROLES} custom roles.`);
  }

  const role = await runAsSystem('create a workspace role', () =>
    prisma.$transaction(async (tx) => {
      const record = await tx.role.create({
        data: {
          side: 'TENANT',
          tenantId,
          // Keys are unique per side across every workspace; nobody reads this one.
          key: `custom_${randomUUID()}`,
          name,
          description: description || null,
          isSystem: false,
        },
      });
      await writePermissions(tx, record.id, keys);
      return record;
    }),
  );

  await recordAudit({
    action: 'tenant.role_created',
    entityType: 'Role',
    entityId: role.id,
    tenantId,
    after: { name, permissions: keys },
  });
  log.info({ tenantId, roleId: role.id, permissions: keys.length }, 'Workspace role created');
  return getTenantRole(tenantId, role.id);
}

export async function updateTenantRole(tenantId, actor, id, { name, description, permissions }) {
  if (BUILT_IN.includes(id)) {
    throw new ConflictError('Built-in roles cannot be edited. Copy it to make a role you can change.');
  }
  const before = presentCustom(await findCustom(tenantId, id));
  // Security phase: editing a role at all — renaming it, or taking permissions
  // away from everybody who holds it — needs the actor to cover what it grants
  // now. Otherwise a team manager could strip a more powerful colleague's role.
  assertMayGrant(actor, before.permissions);
  if (name !== undefined) await assertNameFree(tenantId, name, id);

  let keys;
  if (permissions !== undefined) {
    keys = cleanPermissions(permissions);
    // Only what is being added needs the actor to hold it: taking a
    // permission away is always allowed.
    assertMayGrant(
      actor,
      keys.filter((key) => !before.permissions.includes(key)),
    );
  }

  // Phase 40.9: who holds it, and what each could do before, to tell them.
  const holders = keys ? await memberHoldersOf(tenantId, id) : [];
  const was = new Map(holders.map((member) => [member.id, permissionsOfMember(member)]));

  await runAsSystem('update a workspace role', () =>
    prisma.$transaction(async (tx) => {
      await tx.role.update({
        where: { id },
        data: {
          ...(name !== undefined ? { name } : {}),
          ...(description !== undefined ? { description: description || null } : {}),
        },
      });
      if (keys) await writePermissions(tx, id, keys);
    }),
  );

  const after = await getTenantRole(tenantId, id);
  await recordAudit({
    action: 'tenant.role_updated',
    entityType: 'Role',
    entityId: id,
    tenantId,
    before: { name: before.name, description: before.description, permissions: before.permissions },
    after: { name: after.name, description: after.description, permissions: after.permissions },
  });
  for (const member of await memberHoldersOf(tenantId, id)) {
    if (!was.has(member.id)) continue;
    await tellMemberAccessChanged(member.id, after.name, was.get(member.id), permissionsOfMember(member), false);
  }
  return after;
}

function memberHoldersOf(tenantId, roleId) {
  return runAsSystem('find workspace role holders', () =>
    prisma.tenantUser.findMany({
      where: { tenantId, customRoleId: roleId, deletedAt: null, status: 'ACTIVE' },
      select: MEMBER_ACCESS_SELECT,
    }),
  );
}

/**
 * Delete a custom role — only once nobody holds it. Silently moving people to
 * another role would change what they can do without anybody deciding it.
 */
export async function deleteTenantRole(tenantId, id) {
  if (BUILT_IN.includes(id)) throw new ConflictError('Built-in roles cannot be deleted.');
  const role = await findCustom(tenantId, id);
  const holders = await runAsSystem('count role holders', () =>
    prisma.tenantUser.count({ where: { tenantId, customRoleId: id, deletedAt: null } }),
  );
  if (holders > 0) {
    throw new ConflictError(
      `${holders} ${holders === 1 ? 'person still holds' : 'people still hold'} this role. Give them another role first.`,
      { holders },
    );
  }
  await runAsSystem('delete a workspace role', () =>
    prisma.$transaction([
      // Only removed members can still point here.
      prisma.tenantUser.updateMany({ where: { tenantId, customRoleId: id }, data: { customRoleId: null } }),
      prisma.role.delete({ where: { id } }),
    ]),
  );
  await recordAudit({
    action: 'tenant.role_deleted',
    entityType: 'Role',
    entityId: id,
    tenantId,
    before: { name: role.name, permissions: presentCustom(role).permissions },
  });
  return { id, deleted: true };
}

/**
 * What storing a role means: a built-in role is the enum alone; a custom role
 * is `customRoleId`, with the enum kept at a non-Owner value so nothing that
 * still counts Owners by the enum (the last-Owner guard) is misled.
 *
 * @returns {Promise<{ role: string, customRoleId: string|null, permissions: Set<string>, name: string }>}
 */
export async function resolveRoleChoice(tenantId, choice, current) {
  if (BUILT_IN.includes(choice)) {
    return {
      role: choice,
      customRoleId: null,
      permissions: tenantRolePermissions(choice),
      name: SYSTEM_TENANT_ROLES[choice].name,
    };
  }
  if (!isUuid(choice)) throw new ValidationError([{ path: 'role', message: 'Choose a role.' }]);
  const row = await findCustom(tenantId, choice);
  return {
    role: current && current !== 'OWNER' ? current : 'EDITOR',
    customRoleId: row.id,
    permissions: await permissionsOfRole(tenantId, choice),
    name: row.name,
  };
}

/** Check a role may be handed out by this actor. */
export function assertMayAssign(actor, choice) {
  assertMayGrant(actor, choice.permissions);
}

/** "What can this person do, and why", for the team screen. */
export async function getMemberAccess(tenantId, memberId) {
  const member = await loadMember(tenantId, memberId);
  return {
    id: member.id,
    name: `${member.firstName} ${member.lastName}`.trim(),
    email: member.email,
    phone: member.phone,
    status: member.status,
    ...memberAccess(member),
  };
}

/**
 * One member's exceptions to their role (Phase 40.8): permissions added for
 * them alone (`allow`), and permissions taken from them although their role
 * grants them (`deny`). The whole set is replaced each time; the role itself,
 * and everybody else holding it, is untouched.
 *
 * The 40.6 rules hold: not your own access, not someone who can do more than
 * you, and nothing added that you do not hold. An Owner has no exceptions.
 * Losing a permission signs them out everywhere.
 *
 * @param {string} tenantId
 * @param {string} memberId
 * @param {{ userId?: string, id?: string, permissions: Set<string> }} actor  from `tenantAccessOf`
 * @param {{ allow: string[], deny: string[] }} body
 */
export async function setMemberPermissions(tenantId, memberId, actor, { allow, deny }) {
  if (memberId === actor.id) {
    throw new ForbiddenError('You cannot change your own permissions. Ask another Owner.');
  }
  const wanted = { allow: cleanPermissions(allow), deny: cleanPermissions(deny) };
  const both = wanted.allow.filter((key) => wanted.deny.includes(key));
  if (both.length) {
    throw new ValidationError([{ path: 'deny', message: `Both added and taken away: ${both.join(', ')}` }]);
  }

  const member = await assertMayManageMember(actor, tenantId, memberId);
  assertMayGrant(actor, wanted.allow);
  if (member.role === 'OWNER' && !member.customRoleId) {
    throw new ConflictError('An Owner can do everything. Give them another role first.');
  }

  const before = permissionsOfMember(member);
  const previous = memberOverridesOf(member);

  await runAsSystem('set member permission exceptions', async () => {
    const rows = await prisma.permission.findMany({
      where: { side: 'TENANT', key: { in: [...wanted.allow, ...wanted.deny] } },
      select: { id: true, key: true },
    });
    const idOf = new Map(rows.map((row) => [row.key, row.id]));
    await prisma.$transaction([
      prisma.tenantUserPermission.deleteMany({ where: { tenantUserId: memberId } }),
      prisma.tenantUserPermission.createMany({
        data: [
          ...wanted.allow.map((key) => ({ tenantUserId: memberId, permissionId: idOf.get(key), effect: 'ALLOW' })),
          ...wanted.deny.map((key) => ({ tenantUserId: memberId, permissionId: idOf.get(key), effect: 'DENY' })),
        ],
      }),
    ]);
  });

  const after = permissionsOfMember(await loadMember(tenantId, memberId));
  const lost = [...before].filter((key) => !after.has(key)).sort();
  const gained = [...after].filter((key) => !before.has(key)).sort();
  const revoked = lost.length ? await revokeAllSessions('TENANT_USER', memberId) : 0;

  await recordAudit({
    action: 'tenant.member_permissions_changed',
    entityType: 'TenantUser',
    entityId: memberId,
    tenantId,
    before: { allow: [...previous.allow].sort(), deny: [...previous.deny].sort() },
    after: { ...wanted, gained, lost, revokedSessions: revoked },
  });
  log.info({ tenantId, memberId, gained: gained.length, lost: lost.length }, 'Member permissions changed');
  await tellMemberAccessChanged(memberId, heldTenantRole(member).name, before, after, revoked > 0);

  return { ...(await getMemberAccess(tenantId, memberId)), revokedSessions: revoked };
}
