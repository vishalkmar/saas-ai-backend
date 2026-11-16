import { env } from '../config/env.js';
import { hashPassword, hashSecret, randomToken } from '../lib/crypto.js';
import { ConflictError, ForbiddenError, NotFoundError } from '../lib/errors.js';
import { createLogger } from '../lib/logger.js';
import { prisma } from '../lib/prisma.js';
import { getContext } from '../lib/request-context.js';
import { runAsSystem } from '../lib/tenant-scope.js';
import { recordAudit } from './audit.service.js';
import { sendTemplatedEmail } from './email.service.js';
import { REALM, revokeAllSessions } from './token.service.js';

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
  firstName: true,
  lastName: true,
  role: true,
  status: true,
  lastLoginAt: true,
  createdAt: true,
};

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
  return staff;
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
      roleLabel: ROLE_LABELS[staff.role] ?? staff.role,
      inviteUrl: `${env.APP_PUBLIC_URL}/admin/reset-password?token=${encodeURIComponent(token)}`,
      expiryHours: INVITE_DAYS * 24,
    },
  }).catch((error) => log.error({ err: error, staffId: staff.id }, 'Staff invite email failed'));
}

/** @param {{email: string, firstName: string, lastName: string, role: string}} payload */
export async function inviteStaff(payload) {
  const existing = await runAsSystem('check for existing staff', () =>
    prisma.adminStaff.findUnique({ where: { email: payload.email } }),
  );
  if (existing && !existing.deletedAt) {
    throw new ConflictError('Somebody with that email is already on the staff.');
  }

  // The column is NOT NULL. A random hash nobody knows means the account
  // cannot be signed into until the invite is accepted — INVITED is refused at
  // login as well, so this is belt and braces.
  const passwordHash = await hashPassword(randomToken(32));

  const staff = await runAsSystem('create a member of staff', () =>
    prisma.adminStaff.create({
      data: { ...payload, passwordHash, status: 'INVITED' },
      select: STAFF_SELECT,
    }),
  );

  await recordAudit({
    action: 'staff.invited',
    entityType: 'AdminStaff',
    entityId: staff.id,
    after: { email: staff.email, role: staff.role },
  });
  await issueInvite(staff);

  log.info({ staffId: staff.id, role: staff.role }, 'Staff invited');
  return staff;
}

export async function resendStaffInvite(id) {
  const staff = await requireStaff(id);
  if (staff.status !== 'INVITED') {
    throw new ConflictError('They have already accepted. Ask them to reset their password instead.');
  }
  await issueInvite(staff);
  await recordAudit({ action: 'staff.invite_resent', entityType: 'AdminStaff', entityId: staff.id });
  return staff;
}

async function requireStaff(id) {
  const staff = await runAsSystem('load a member of staff', () =>
    prisma.adminStaff.findFirst({ where: { id, deletedAt: null }, select: STAFF_SELECT }),
  );
  if (!staff) throw new NotFoundError('Member of staff');
  return staff;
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

  const losesSuperAdmin =
    staff.role === 'SUPER_ADMIN' &&
    staff.status === 'ACTIVE' &&
    ((patch.role && patch.role !== 'SUPER_ADMIN') || patch.status === 'DISABLED');
  if (losesSuperAdmin && (await activeSuperAdmins(id)) === 0) {
    throw new ConflictError('This is the last active Super Admin. Make somebody else a Super Admin first.');
  }

  if (patch.status === 'ACTIVE' && staff.status === 'INVITED') {
    throw new ConflictError('They have not accepted their invitation yet. Resend it instead.');
  }

  const data = {
    ...(patch.role ? { role: patch.role } : {}),
    ...(patch.status ? { status: patch.status } : {}),
  };
  const updated = await runAsSystem('update a member of staff', () =>
    prisma.adminStaff.update({ where: { id }, data, select: STAFF_SELECT }),
  );

  // Disabling or changing a role takes effect now, not at the next token
  // refresh: their sessions are revoked and they sign in again (or cannot).
  const revoked =
    patch.status === 'DISABLED' || (patch.role && patch.role !== staff.role)
      ? await revokeAllSessions(REALM.ADMIN, id)
      : 0;

  const action =
    { DISABLED: 'staff.disabled', ACTIVE: 'staff.enabled' }[patch.status] ?? 'staff.role_changed';
  await recordAudit({
    action,
    entityType: 'AdminStaff',
    entityId: id,
    before: { role: staff.role, status: staff.status },
    after: { role: updated.role, status: updated.status, revokedSessions: revoked },
  });

  return updated;
}
