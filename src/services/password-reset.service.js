import { env } from '../config/env.js';
import { hashPassword, hashSecret, randomToken } from '../lib/crypto.js';
import { ValidationError } from '../lib/errors.js';
import { createLogger } from '../lib/logger.js';
import { prisma } from '../lib/prisma.js';
import { runAsSystem } from '../lib/tenant-scope.js';
import { recordAudit } from './audit.service.js';
import { sendTemplatedEmail } from './email.service.js';
import { maskEmail } from '../lib/pii.js';
import { REALM, revokeAllSessions } from './token.service.js';

const log = createLogger('password-reset');

/**
 * Forgot-password flow for both realms.
 *
 * Three properties this has to hold:
 *
 * 1. **No account enumeration.** `request()` returns the same response whether
 *    or not the address exists. Otherwise the endpoint becomes a way to test
 *    which companies use the platform.
 * 2. **The token is never stored.** Only `sha256(pepper + token)` is written, so
 *    a database leak does not hand over live reset links.
 * 3. **Resetting signs you out everywhere.** If a reset was triggered because an
 *    account was compromised, leaving the attacker's existing sessions alive
 *    would defeat the entire exercise.
 */

/**
 * @param {object} params
 * @param {string} params.email
 * @param {'ADMIN_STAFF'|'TENANT_USER'} params.realm
 */
/** Account states a password reset must never undo. */
const SHUT_OFF = new Set(['DISABLED', 'SUSPENDED']);

export async function requestPasswordReset({ email, realm }) {
  const subject = await findSubject(realm, email);

  if (!subject) {
    // Same shape, same timing profile, no hint. Logged so a spike in resets for
    // unknown addresses is still visible to us.
    log.info({ realm, email: maskEmail(email) }, 'Password reset requested for an unknown address');
    return { sent: true };
  }

  const token = randomToken(32);
  const expiresAt = new Date(Date.now() + env.PASSWORD_RESET_TTL_MIN * 60_000);

  await runAsSystem('password reset precedes any tenant scope', async () => {
    // Invalidate outstanding tokens: two live reset links for one account means
    // an older, possibly intercepted one still works.
    await prisma.passwordResetToken.updateMany({
      where: {
        ...(realm === REALM.ADMIN ? { adminStaffId: subject.id } : { tenantUserId: subject.id }),
        usedAt: null,
      },
      data: { usedAt: new Date() },
    });

    await prisma.passwordResetToken.create({
      data: {
        subjectType: realm,
        adminStaffId: realm === REALM.ADMIN ? subject.id : null,
        tenantUserId: realm === REALM.TENANT ? subject.id : null,
        tokenHash: hashSecret(token),
        expiresAt,
      },
    });
  });

  const path = realm === REALM.ADMIN ? '/admin/reset-password' : '/reset-password';
  const link = `${env.APP_PUBLIC_URL}${path}?token=${encodeURIComponent(token)}`;

  await sendTemplatedEmail({
    templateKey: 'account.password_reset',
    to: subject.email,
    tenantId: subject.tenantId ?? null,
    data: {
      firstName: subject.firstName,
      resetUrl: link,
      expiryMinutes: env.PASSWORD_RESET_TTL_MIN,
    },
    /*
     * `force` because this is the one message that must arrive no matter what.
     * It is transactional, so suppression does not apply anyway — but somebody
     * locking themselves out of their own account by clicking unsubscribe is
     * not an outcome to leave to a category lookup being right.
     */
    force: true,
  }).catch((error) => {
    // The token is already valid. Failing the request now would tell the caller
    // the address exists — exactly the leak this flow is built to avoid.
    log.error({ err: error, realm }, 'Password reset email failed to send');
  });

  await recordAudit({
    action: 'auth.password_reset.requested',
    entityType: realm === REALM.ADMIN ? 'AdminStaff' : 'TenantUser',
    entityId: subject.id,
    tenantId: subject.tenantId ?? null,
    actor: { type: realm, id: subject.id, email: subject.email },
  });

  return { sent: true };
}

/**
 * @param {object} params
 * @param {string} params.token
 * @param {string} params.password
 */
export async function confirmPasswordReset({ token, password }) {
  const record = await runAsSystem('password reset precedes any tenant scope', () =>
    prisma.passwordResetToken.findUnique({ where: { tokenHash: hashSecret(token) } }),
  );

  if (!record || record.usedAt || record.expiresAt.getTime() < Date.now()) {
    throw new ValidationError(null, 'This reset link is invalid or has expired. Request a new one.');
  }

  const isAdmin = record.subjectType === REALM.ADMIN;
  const subjectId = isAdmin ? record.adminStaffId : record.tenantUserId;

  /*
   * A reset is not a way back in (Phase 36). This used to set the account
   * ACTIVE whatever it was, so somebody who had been disabled or suspended
   * could request a reset and re-enable themselves. Now: an account that is
   * shut off cannot spend a link — even one issued before it was shut off —
   * and the only status a reset changes is INVITED → ACTIVE, which is what
   * accepting an invitation is.
   */
  const subject = await runAsSystem('check the account a reset is for', () =>
    isAdmin
      ? prisma.adminStaff.findUnique({ where: { id: subjectId }, select: { status: true, deletedAt: true } })
      : prisma.tenantUser.findUnique({ where: { id: subjectId }, select: { status: true, deletedAt: true } }),
  );
  if (!subject || subject.deletedAt || SHUT_OFF.has(subject.status)) {
    throw new ValidationError(null, 'This reset link is invalid or has expired. Request a new one.');
  }

  const passwordHash = await hashPassword(password);
  const accepting = subject.status === 'INVITED';

  /*
   * Security phase: the link is spent with a **conditional** update — only if
   * it is still unused and unexpired — inside the same transaction as the
   * password change. The old version checked `usedAt` first and wrote it
   * afterwards, so two submissions of one link racing each other could both
   * pass the check and both set a password. Now the second finds nothing to
   * update and the whole transaction is thrown away.
   */
  const spent = await runAsSystem('apply password reset', () =>
    prisma.$transaction(async (tx) => {
      const claim = await tx.passwordResetToken.updateMany({
        where: { id: record.id, usedAt: null, expiresAt: { gt: new Date() } },
        data: { usedAt: new Date() },
      });
      if (claim.count !== 1) return false;
      // Every other outstanding link for this account dies with this one.
      await tx.passwordResetToken.updateMany({
        where: {
          ...(isAdmin ? { adminStaffId: subjectId } : { tenantUserId: subjectId }),
          usedAt: null,
        },
        data: { usedAt: new Date() },
      });
      if (isAdmin) {
        await tx.adminStaff.update({
          where: { id: subjectId },
          // A reset link proves the inbox, so the password they chose is
          // theirs: no forced change, and any lockout ends (Phase 40.3).
          data: {
            passwordHash,
            mustChangePassword: false,
            passwordChangedAt: new Date(),
            failedLoginCount: 0,
            lockedUntil: null,
            ...(accepting ? { status: 'ACTIVE' } : {}),
          },
        });
      } else {
        await tx.tenantUser.update({
          where: { id: subjectId },
          data: {
            passwordHash,
            mustChangePassword: false,
            ...(accepting ? { status: 'ACTIVE', acceptedAt: new Date() } : {}),
          },
        });
      }
      return true;
    }),
  );
  if (!spent) {
    throw new ValidationError(null, 'This reset link is invalid or has expired. Request a new one.');
  }

  const revoked = await revokeAllSessions(record.subjectType, subjectId);

  await recordAudit({
    action: 'auth.password_reset.completed',
    entityType: isAdmin ? 'AdminStaff' : 'TenantUser',
    entityId: subjectId,
    after: { revokedSessions: revoked },
    actor: { type: record.subjectType, id: subjectId },
  });

  log.info({ subjectType: record.subjectType, subjectId, revoked }, 'Password reset completed');
  return { reset: true };
}

async function findSubject(realm, email) {
  return runAsSystem('look up a subject by email before any tenant scope', async () => {
    // A disabled or suspended account gets the same answer as an unknown
    // address, and no link (Phase 36).
    if (realm === REALM.ADMIN) {
      const staff = await prisma.adminStaff.findUnique({ where: { email } });
      return staff && !staff.deletedAt && !SHUT_OFF.has(staff.status) ? staff : null;
    }
    const user = await prisma.tenantUser.findFirst({
      where: { email, deletedAt: null },
      include: { tenant: true },
    });
    // A suspended workspace should not be able to reset its way back in.
    if (!user || user.tenant.deletedAt || user.tenant.status !== 'ACTIVE') return null;
    if (SHUT_OFF.has(user.status)) return null;
    return user;
  });
}
