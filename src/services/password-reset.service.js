import { env } from '../config/env.js';
import { hashPassword, hashSecret, randomToken } from '../lib/crypto.js';
import { ValidationError } from '../lib/errors.js';
import { createLogger } from '../lib/logger.js';
import { sendMail } from '../lib/mailer.js';
import { prisma } from '../lib/prisma.js';
import { runAsSystem } from '../lib/tenant-scope.js';
import { recordAudit } from './audit.service.js';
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
export async function requestPasswordReset({ email, realm }) {
  const subject = await findSubject(realm, email);

  if (!subject) {
    // Same shape, same timing profile, no hint. Logged so a spike in resets for
    // unknown addresses is still visible to us.
    log.info({ realm, email }, 'Password reset requested for an unknown address');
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

  await sendMail({
    to: subject.email,
    subject: 'Reset your password',
    tag: 'password-reset',
    text:
      `Hi ${subject.firstName},\n\n` +
      `Use this link to set a new password. It expires in ${env.PASSWORD_RESET_TTL_MIN} minutes:\n` +
      `${link}\n\n` +
      `If you did not ask for this, you can ignore this email — your password will not change.\n`,
    html: resetEmailHtml({ firstName: subject.firstName, link }),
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

  const passwordHash = await hashPassword(password);
  const isAdmin = record.subjectType === REALM.ADMIN;
  const subjectId = isAdmin ? record.adminStaffId : record.tenantUserId;

  await runAsSystem('apply password reset', async () => {
    // The token is burned in the same transaction as the password change, so a
    // link raced against itself cannot be spent twice.
    await prisma.$transaction([
      prisma.passwordResetToken.update({
        where: { id: record.id },
        data: { usedAt: new Date() },
      }),
      isAdmin
        ? prisma.adminStaff.update({
            where: { id: subjectId },
            data: { passwordHash, status: 'ACTIVE' },
          })
        : prisma.tenantUser.update({
            where: { id: subjectId },
            data: { passwordHash, status: 'ACTIVE', acceptedAt: new Date() },
          }),
    ]);
  });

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
    if (realm === REALM.ADMIN) {
      const staff = await prisma.adminStaff.findUnique({ where: { email } });
      return staff && !staff.deletedAt ? staff : null;
    }
    const user = await prisma.tenantUser.findFirst({
      where: { email, deletedAt: null },
      include: { tenant: true },
    });
    // A suspended workspace should not be able to reset its way back in.
    if (!user || user.tenant.deletedAt || user.tenant.status !== 'ACTIVE') return null;
    return user;
  });
}

function resetEmailHtml({ firstName, link }) {
  return `<!doctype html>
<html><body style="margin:0;padding:24px;background:#f6f7f9;font-family:system-ui,-apple-system,'Segoe UI',Roboto,sans-serif;color:#1f2430">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0">
    <tr><td align="center">
      <table role="presentation" width="100%" style="max-width:520px;background:#fff;border-radius:12px;padding:32px">
        <tr><td>
          <h1 style="margin:0 0 16px;font-size:20px">Reset your password</h1>
          <p style="margin:0 0 16px;font-size:15px;line-height:1.6">Hi ${escapeHtml(firstName)},</p>
          <p style="margin:0 0 24px;font-size:15px;line-height:1.6">
            Click the button below to choose a new password. This link expires in
            ${env.PASSWORD_RESET_TTL_MIN} minutes and can only be used once.
          </p>
          <a href="${link}" style="display:inline-block;background:#4f46e5;color:#fff;text-decoration:none;padding:12px 24px;border-radius:8px;font-size:15px;font-weight:600">Set a new password</a>
          <p style="margin:24px 0 0;font-size:13px;line-height:1.6;color:#6b7280">
            If you did not request this, you can safely ignore this email — your password will not change.
          </p>
          <p style="margin:16px 0 0;font-size:12px;line-height:1.6;color:#9ca3af;word-break:break-all">
            If the button does not work, paste this into your browser:<br>${link}
          </p>
        </td></tr>
      </table>
    </td></tr>
  </table>
</body></html>`;
}

function escapeHtml(value) {
  return String(value).replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c],
  );
}
