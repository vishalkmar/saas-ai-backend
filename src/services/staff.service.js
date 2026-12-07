import { randomInt } from 'node:crypto';

import { SYSTEM_ADMIN_ROLES } from '../config/admin-access.js';
import { env } from '../config/env.js';
import { hashPassword, hashSecret, randomToken } from '../lib/crypto.js';
import { ConflictError, ForbiddenError, NotFoundError, ValidationError } from '../lib/errors.js';
import { createLogger } from '../lib/logger.js';
import { prisma } from '../lib/prisma.js';
import { getContext } from '../lib/request-context.js';
import { runAsSystem } from '../lib/tenant-scope.js';
import { effectiveAccess, HELD_ROLES_SELECT, heldRoles, permissionsOf } from './admin-access.service.js';
import { assertMayGrant } from './admin-role.service.js';
import { recordAudit } from './audit.service.js';
import { clearAdminLoginAttempts } from './auth.service.js';
import { sendTemplatedEmail } from './email.service.js';
import { listSessions } from './session.service.js';
import { clearTwoFactor } from './two-factor.service.js';
import { REALM, revokeAllSessions, revokeSession } from './token.service.js';

const log = createLogger('staff');

/**
 * Staff and roles for the admin console (Phase 36, the "Staff & Roles" screen).
 *
 * Super Admin only (the routes enforce it). Three rules hold regardless of
 * what the screen offers:
 *
 * - **Nobody changes their own role or disables themselves.** One wrong click
 *   would otherwise lock somebody out of the screen that could undo it.
 * - **There is always an active Super Admin.** Demoting or disabling the last
 *   one leaves a console nobody can administer — a support ticket against
 *   ourselves, with no one to answer it.
 * - **Staff are disabled, not deleted.** Their name stays on the leads,
 *   tickets and audit records they touched; disabling signs them out
 *   everywhere at once.
 */

const INVITE_DAYS = 7;

const STAFF_SELECT = {
  id: true,
  email: true,
  loginId: true,
  firstName: true,
  lastName: true,
  ...HELD_ROLES_SELECT,
  status: true,
  lastLoginAt: true,
  createdAt: true,
  mustChangePassword: true,
  passwordChangedAt: true,
  lockedUntil: true,
  totpEnabledAt: true,
};

/** What the Staff screen shows; `locked` is worked out so the client never compares clocks. */
function present(staff) {
  const { lockedUntil, roles, totpEnabledAt, ...rest } = staff;
  const locked = Boolean(lockedUntil && lockedUntil > new Date());
  return {
    ...rest,
    // Phase 40.4: every role they hold, as the Roles screen names them.
    roles: heldRoles({ role: staff.role, roles }).map(({ id, name, system }) => ({ id, name, system })),
    locked,
    lockedUntil: locked ? lockedUntil : null,
    twoFactorEnabled: Boolean(totpEnabledAt),
  };
}

const roleNames = (staff) => heldRoles(staff).map((role) => role.name);

// --- which roles (Phase 40.4) --------------------------------------------------

const KEY_OF_ROLE = Object.fromEntries(Object.entries(SYSTEM_ADMIN_ROLES).map(([role, e]) => [role, e.key]));
const ROLE_OF_KEY = new Map(Object.entries(KEY_OF_ROLE).map(([role, key]) => [key, role]));
const MAX_ROLES = 10;

/**
 * The roles a request asks for, as role ids (`sales`, a custom role's uuid):
 * `roles` (40.4), or the single `role` / `customRoleId` older clients send.
 * `null` when the request does not touch roles.
 */
function requestedRoles(patch, current) {
  if (patch.roles) return [...new Set(patch.roles)];
  if (patch.customRoleId) return [patch.customRoleId];
  if (patch.role || patch.customRoleId === null) return [KEY_OF_ROLE[patch.role ?? current.role]];
  return null;
}

/**
 * Role ids → what is stored: the built-in `role` column, and the role rows to
 * attach. One built-in role alone is stored as just the column, exactly as
 * before 40.4; Super Admin is never combined (it already holds everything).
 *
 * @returns {Promise<{ role: string, rows: Array<{ id: string, key: string, name: string, isSystem: boolean }> }>}
 */
async function resolveRoles(ids, current) {
  if (ids.length === 0) throw new ValidationError([{ path: 'roles', message: 'Give them at least one role.' }]);
  if (ids.length > MAX_ROLES) {
    throw new ValidationError([{ path: 'roles', message: `At most ${MAX_ROLES} roles per person.` }]);
  }
  if (ids.includes('super_admin')) {
    if (ids.length > 1) {
      throw new ValidationError([
        { path: 'roles', message: 'Super Admin already holds every permission; it is not combined with other roles.' },
      ]);
    }
    return { role: 'SUPER_ADMIN', rows: [] };
  }
  if (ids.length === 1 && ROLE_OF_KEY.has(ids[0])) return { role: ROLE_OF_KEY.get(ids[0]), rows: [] };

  const systemKeys = ids.filter((id) => ROLE_OF_KEY.has(id));
  const customIds = ids.filter((id) => !ROLE_OF_KEY.has(id));
  const found = await runAsSystem('find roles to assign', () =>
    prisma.role.findMany({
      where: {
        side: 'ADMIN',
        OR: [
          { isSystem: true, key: { in: systemKeys } },
          { isSystem: false, id: { in: customIds } },
        ],
      },
      select: { id: true, key: true, name: true, isSystem: true },
    }),
  );
  const byId = new Map(found.map((row) => [row.isSystem ? row.key : row.id, row]));
  if (ids.some((id) => !byId.has(id))) throw new NotFoundError('Role');

  // The column keeps a sensible built-in role for anything still reading it;
  // with roles attached it grants nothing on its own.
  let role = current && current.role !== 'SUPER_ADMIN' ? current.role : 'SUPPORT_AGENT';
  if (systemKeys.length) role = ROLE_OF_KEY.get(systemKeys[0]);
  return { role, rows: ids.map((id) => byId.get(id)) };
}

/** The resolved roles in the shape `heldRoles` / `permissionsOf` read. */
const asHeld = (next) => ({ role: next.role, roles: next.rows.map((row) => ({ role: row })) });

const sameRoles = (staff, next) =>
  staff.role === next.role &&
  (staff.roles ?? []).map(({ role }) => role.id).join() === next.rows.map((row) => row.id).join();

/**
 * A temporary password a person can read out or type from a screen:
 * four groups of four, no 0/O or 1/l/I. 16 symbols from 55 ≈ 92 bits.
 */
export function generateTemporaryPassword() {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789';
  const groups = Array.from({ length: 4 }, () =>
    Array.from({ length: 4 }, () => alphabet[randomInt(alphabet.length)]).join(''),
  );
  return groups.join('-');
}

async function assertLoginIdFree(loginId, exceptId) {
  const taken = await runAsSystem('check a login id', () =>
    prisma.adminStaff.findFirst({
      where: { loginId, ...(exceptId ? { id: { not: exceptId } } : {}) },
      select: { id: true },
    }),
  );
  if (taken) throw new ConflictError('That Login ID is already taken. Choose another.');
}

export const ROLE_LABELS = {
  SUPER_ADMIN: 'Super admin',
  FINANCE_ADMIN: 'Finance admin',
  SUPPORT_AGENT: 'Support agent',
  SALES: 'Sales',
};

export async function listStaff() {
  const staff = await runAsSystem('list staff', () =>
    prisma.adminStaff.findMany({
      where: { deletedAt: null },
      select: STAFF_SELECT,
      orderBy: [{ status: 'asc' }, { firstName: 'asc' }],
    }),
  );
  return staff.map(present);
}

async function issueInvite(staff) {
  const token = randomToken(32);
  await runAsSystem('issue a staff invite', async () => {
    // One live link per person: re-sending kills the old one.
    await prisma.passwordResetToken.updateMany({
      where: { adminStaffId: staff.id, usedAt: null },
      data: { usedAt: new Date() },
    });
    await prisma.passwordResetToken.create({
      data: {
        subjectType: REALM.ADMIN,
        adminStaffId: staff.id,
        tokenHash: hashSecret(token),
        expiresAt: new Date(Date.now() + INVITE_DAYS * 86_400_000),
      },
    });
  });

  await sendTemplatedEmail({
    templateKey: 'staff.invited',
    to: staff.email,
    tenantId: null,
    idempotencyKey: `staff-invite:${staff.id}:${hashSecret(token).slice(0, 12)}`,
    data: {
      firstName: staff.firstName,
      roleLabel: roleNames(staff).join(' + '),
      inviteUrl: `${env.APP_PUBLIC_URL}/admin/reset-password?token=${encodeURIComponent(token)}`,
      expiryHours: INVITE_DAYS * 24,
    },
  }).catch((error) => log.error({ err: error, staffId: staff.id }, 'Staff invite email failed'));
}

/**
 * Add a member of staff (Phase 36; Login ID set-up since 40.3).
 *
 * - `invite`: an email with a link to choose a password; they are INVITED
 *   until they do.
 * - `password`: the account is ACTIVE now, with a Login ID and a temporary
 *   password returned **once**, in this response, for the Super Admin to hand
 *   over. Until they change it, sign-in opens only the change-password form.
 *
 * @param {{email: string, firstName: string, lastName: string, role: string,
 *   customRoleId?: string|null, setup?: 'invite'|'password', loginId?: string,
 *   temporaryPassword?: string}} payload
 */
export async function inviteStaff(payload) {
  const { setup = 'invite', temporaryPassword: chosen, ...person } = payload;
  const existing = await runAsSystem('check for existing staff', () =>
    prisma.adminStaff.findUnique({ where: { email: person.email } }),
  );
  if (existing && !existing.deletedAt) {
    throw new ConflictError('Somebody with that email is already on the staff.');
  }
  if (person.loginId) await assertLoginIdFree(person.loginId);

  const { role: _role, roles: _roles, customRoleId: _custom, ...identity } = person;
  const next = await resolveRoles(requestedRoles(person, { role: 'SUPPORT_AGENT' }) ?? [], null);
  await assertMayAssign(null, next);

  const withPassword = setup === 'password';
  const temporaryPassword = withPassword ? (chosen ?? generateTemporaryPassword()) : null;
  // The column is NOT NULL. For an invite, a random hash nobody knows means
  // the account cannot be signed into until the invite is accepted — INVITED
  // is refused at login as well, so this is belt and braces.
  const passwordHash = await hashPassword(temporaryPassword ?? randomToken(32));

  const staff = await runAsSystem('create a member of staff', () =>
    prisma.adminStaff.create({
      data: {
        ...identity,
        role: next.role,
        roles: { create: next.rows.map((row) => ({ roleId: row.id })) },
        passwordHash,
        status: withPassword ? 'ACTIVE' : 'INVITED',
        mustChangePassword: withPassword,
      },
      select: STAFF_SELECT,
    }),
  );

  await recordAudit({
    action: withPassword ? 'staff.created' : 'staff.invited',
    entityType: 'AdminStaff',
    entityId: staff.id,
    after: { email: staff.email, loginId: staff.loginId, roles: roleNames(staff), setup },
  });
  if (!withPassword) await issueInvite(staff);

  log.info({ staffId: staff.id, role: staff.role, setup }, 'Staff added');
  return withPassword ? { ...present(staff), temporaryPassword } : present(staff);
}

export async function resendStaffInvite(id) {
  const staff = await requireStaff(id);
  if (staff.status !== 'INVITED') {
    throw new ConflictError('They have already accepted. Ask them to reset their password instead.');
  }
  await issueInvite(staff);
  await recordAudit({ action: 'staff.invite_resent', entityType: 'AdminStaff', entityId: staff.id });
  return present(staff);
}

async function requireStaff(id) {
  const staff = await runAsSystem('load a member of staff', () =>
    prisma.adminStaff.findFirst({ where: { id, deletedAt: null }, select: STAFF_SELECT }),
  );
  if (!staff) throw new NotFoundError('Member of staff');
  return staff;
}

/**
 * The escalation rules (Phase 40.2): the actor may only touch somebody whose
 * access is within their own, and may only hand out access they hold — all of
 * the roles together, since they add up.
 *
 * @param {object} target  the staff row as it is now (null when inviting)
 * @param {{ role: string, rows: Array<object> }} next  from `resolveRoles`
 */
async function assertMayAssign(target, next) {
  const actorId = getContext()?.actorId;
  if (!actorId) return; // system jobs and the seed
  if (target) await assertMayGrant(actorId, await permissionsOf(target));
  if (next) await assertMayGrant(actorId, await permissionsOf(asHeld(next)));
}

const activeSuperAdmins = (exceptId) =>
  runAsSystem('count active super admins', () =>
    prisma.adminStaff.count({
      where: { role: 'SUPER_ADMIN', status: 'ACTIVE', deletedAt: null, id: { not: exceptId } },
    }),
  );

/**
 * @param {string} id
 * @param {{role?: string, status?: 'ACTIVE'|'DISABLED'}} patch
 */
export async function updateStaff(id, patch) {
  const actorId = getContext()?.actorId;
  const staff = await requireStaff(id);

  if (id === actorId) {
    throw new ForbiddenError('You cannot change your own role or disable yourself. Ask another Super Admin.');
  }

  // Permission first: somebody who may not touch this account learns nothing
  // about it — not even that it is the last Super Admin.
  const asked = requestedRoles(patch, staff);
  const next = asked ? await resolveRoles(asked, staff) : null;
  await assertMayAssign(staff, next);
  const rolesChange = Boolean(next) && !sameRoles(staff, next);

  const losesSuperAdmin =
    staff.role === 'SUPER_ADMIN' &&
    staff.status === 'ACTIVE' &&
    ((next && next.role !== 'SUPER_ADMIN') || patch.status === 'DISABLED');
  if (losesSuperAdmin && (await activeSuperAdmins(id)) === 0) {
    throw new ConflictError('This is the last active Super Admin. Make somebody else a Super Admin first.');
  }

  if (patch.loginId) await assertLoginIdFree(patch.loginId, id);

  if (patch.status === 'ACTIVE' && staff.status === 'INVITED') {
    throw new ConflictError('They have not accepted their invitation yet. Resend it instead.');
  }

  const data = {
    ...(rolesChange ? { role: next.role } : {}),
    ...(patch.status ? { status: patch.status } : {}),
    ...(patch.loginId !== undefined ? { loginId: patch.loginId } : {}),
  };
  const updated = await runAsSystem('update a member of staff', async () => {
    if (rolesChange) {
      await prisma.$transaction([
        prisma.adminStaffRole.deleteMany({ where: { adminStaffId: id } }),
        prisma.adminStaffRole.createMany({
          data: next.rows.map((row) => ({ adminStaffId: id, roleId: row.id })),
        }),
      ]);
    }
    return prisma.adminStaff.update({ where: { id }, data, select: STAFF_SELECT });
  });

  // Disabling or changing a role takes effect now, not at the next token
  // refresh: their sessions are revoked and they sign in again (or cannot).
  const revoked =
    patch.status === 'DISABLED' || rolesChange ? await revokeAllSessions(REALM.ADMIN, id) : 0;

  const action =
    { DISABLED: 'staff.disabled', ACTIVE: 'staff.enabled' }[patch.status] ??
    (next || patch.loginId === undefined ? 'staff.role_changed' : 'staff.login_id_changed');
  await recordAudit({
    action,
    entityType: 'AdminStaff',
    entityId: id,
    before: {
      role: staff.role,
      roles: roleNames(staff),
      status: staff.status,
      loginId: staff.loginId,
    },
    after: {
      role: updated.role,
      roles: roleNames(updated),
      status: updated.status,
      loginId: updated.loginId,
      revokedSessions: revoked,
    },
  });

  return present(updated);
}

// -----------------------------------------------------------------------------
// Credentials and sessions (Phase 40.3)
// -----------------------------------------------------------------------------

/**
 * Somebody else's account, for a credential or session action: never your
 * own (use the change-password form and your own sessions list), and only
 * someone whose access is within yours — otherwise "may reset passwords"
 * would be a way into a Super Admin's account.
 */
async function requireManageable(id, what) {
  const staff = await requireStaff(id);
  const actorId = getContext()?.actorId;
  if (id === actorId) {
    throw new ForbiddenError(`You cannot ${what} on your own account here. Use your account settings.`);
  }
  if (actorId) await assertMayGrant(actorId, await permissionsOf(staff));
  return staff;
}

/**
 * A new temporary password, returned once. Signs them out everywhere, lifts
 * any lockout, and makes them choose their own at the next sign-in.
 */
export async function resetStaffPassword(id, { temporaryPassword: chosen } = {}) {
  const staff = await requireManageable(id, 'reset the password');
  if (staff.status === 'INVITED') {
    throw new ConflictError('They have not accepted their invitation yet. Resend it instead.');
  }
  if (staff.status !== 'ACTIVE') {
    throw new ConflictError('Re-enable this account before resetting its password.');
  }

  const temporaryPassword = chosen ?? generateTemporaryPassword();
  const passwordHash = await hashPassword(temporaryPassword);
  await runAsSystem('reset a staff password', () =>
    prisma.adminStaff.update({
      where: { id },
      data: { passwordHash, mustChangePassword: true, failedLoginCount: 0, lockedUntil: null },
    }),
  );
  await clearAdminLoginAttempts(staff);
  const revoked = await revokeAllSessions(REALM.ADMIN, id);

  await recordAudit({
    action: 'staff.password_reset',
    entityType: 'AdminStaff',
    entityId: id,
    after: { revokedSessions: revoked, unlocked: Boolean(staff.lockedUntil) },
  });
  log.info({ staffId: id }, 'Staff password reset by an admin');
  return { id, temporaryPassword, revokedSessions: revoked };
}

/**
 * Turn two-step sign-in off for somebody who lost their phone (Phase 40.4).
 * They sign in with their password alone and can set it up again; every
 * session ends, in case the phone is in somebody else's hands.
 */
export async function resetStaffTwoFactor(id) {
  const staff = await requireManageable(id, 'reset two-step sign-in');
  const revoked = await revokeAllSessions(REALM.ADMIN, id);
  await clearTwoFactor(id);
  await recordAudit({
    action: 'staff.2fa_reset',
    entityType: 'AdminStaff',
    entityId: id,
    before: { enabled: Boolean(staff.totpEnabledAt) },
    after: { revokedSessions: revoked },
  });
  return { id, twoFactorEnabled: false, revokedSessions: revoked };
}

/** Lift a lockout early, keeping their password. */
export async function unlockStaff(id) {
  const staff = await requireManageable(id, 'unlock sign-in');
  await runAsSystem('unlock a member of staff', () =>
    prisma.adminStaff.update({ where: { id }, data: { failedLoginCount: 0, lockedUntil: null } }),
  );
  await clearAdminLoginAttempts(staff);
  await recordAudit({
    action: 'staff.unlocked',
    entityType: 'AdminStaff',
    entityId: id,
    before: { lockedUntil: staff.lockedUntil },
  });
  return present({ ...staff, lockedUntil: null });
}

/** Where they are signed in. */
export async function listStaffSessions(id) {
  await requireManageable(id, 'list sessions');
  return listSessions(REALM.ADMIN, id, null);
}

/** Sign them out of one session, or of all of them when `sessionId` is left out. */
export async function revokeStaffSessions(id, sessionId) {
  await requireManageable(id, 'end sessions');
  if (!sessionId) {
    const revoked = await revokeAllSessions(REALM.ADMIN, id);
    await recordAudit({
      action: 'staff.signed_out_everywhere',
      entityType: 'AdminStaff',
      entityId: id,
      after: { revokedSessions: revoked },
    });
    return { revokedSessions: revoked };
  }

  const session = await runAsSystem('find a staff session', () =>
    prisma.session.findFirst({ where: { id: sessionId, adminStaffId: id, revokedAt: null } }),
  );
  if (!session) throw new NotFoundError('Session');
  await revokeSession(sessionId, 'revoked by an admin');
  await recordAudit({
    action: 'staff.session_revoked',
    entityType: 'AdminStaff',
    entityId: id,
    after: { sessionId, ipAddress: session.ipAddress, userAgent: session.userAgent },
  });
  return { revokedSessions: 1 };
}

// -----------------------------------------------------------------------------
// One person, and what they can do (Phase 40.4)
// -----------------------------------------------------------------------------

/** A member of staff with their effective access: every permission and the roles granting it. */
export async function getStaffMember(id) {
  const staff = await requireStaff(id);
  return { ...present(staff), access: await effectiveAccess(staff) };
}
