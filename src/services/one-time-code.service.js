import { createHmac, randomInt } from 'node:crypto';

import { env } from '../config/env.js';
import * as counters from '../lib/counter-store.js';
import { safeEqual } from '../lib/crypto.js';
import { RateLimitError } from '../lib/errors.js';
import { createLogger } from '../lib/logger.js';
import { prisma } from '../lib/prisma.js';
import { runAsSystem } from '../lib/tenant-scope.js';
import { sendTemplatedEmail } from './email.service.js';
import { purposeKey } from './token.service.js';
import { maskEmail } from '../lib/pii.js';

const log = createLogger('one-time-code');

/**
 * Emailed one-time codes (security phase): the second step of a sign-in, and
 * the step-up before turning two-step sign-in on or off.
 *
 * The rules, each of which is a real attack when missing:
 *
 * - **Never in an API response, a log line or the email log.** The code goes
 *   to the inbox only. The email subject (which *is* stored) never carries it.
 * - **Stored as an HMAC**, keyed by a server secret and salted by the row id,
 *   so a database copy does not hold usable codes.
 * - **Expires** after OTP_TTL_MIN, **spent once** (a conditional update, so
 *   two racing requests cannot both win), and **dies after OTP_MAX_ATTEMPTS**
 *   wrong guesses: 6 digits cannot be brute-forced through 5 tries.
 * - **One purpose each.** A code sent to turn 2FA off does not sign anybody
 *   in, and a sign-in code is bound to the challenge it was sent for.
 * - **Issuing a new code burns the old ones**, and issuing is throttled: one per
 *   OTP_RESEND_SECONDS and at most HOURLY_CAP an hour per person and purpose,
 *   so the endpoint cannot be used to flood somebody's inbox.
 */

export const OTP_PURPOSE = /** @type {const} */ ({
  LOGIN: 'login',
  MFA_ENABLE: 'mfa.enable',
  MFA_DISABLE: 'mfa.disable',
  MFA_RECOVERY: 'mfa.recovery',
  STAFF_MFA_RESET: 'staff.mfa_reset',
  // Phase 48.7: proving a website sign-up's email before its workspace exists.
  SIGNUP: 'signup',
});

const PURPOSE_COPY = {
  [OTP_PURPOSE.LOGIN]: 'finish signing in',
  [OTP_PURPOSE.MFA_ENABLE]: 'turn on two-step sign-in',
  [OTP_PURPOSE.MFA_DISABLE]: 'turn off two-step sign-in',
  [OTP_PURPOSE.MFA_RECOVERY]: 'make new recovery codes',
  [OTP_PURPOSE.STAFF_MFA_RESET]: "turn off a colleague's two-step sign-in",
  [OTP_PURPOSE.SIGNUP]: 'create your workspace',
};

const HOURLY_CAP = 6;

const hashCode = (rowId, code) =>
  createHmac('sha256', purposeKey('one-time-code')).update(`${rowId}:${code}`).digest('hex');

export { maskEmail };

const subjectWhere = ({ realm, subjectId, purpose, bindingId }) => ({
  subjectType: realm,
  subjectId,
  purpose,
  ...(bindingId !== undefined ? { bindingId } : {}),
});

/**
 * Send a fresh code. Returns when the next one may be asked for; never the code.
 *
 * @param {object} params
 * @param {'ADMIN_STAFF'|'TENANT_USER'} params.realm
 * @param {string} params.subjectId
 * @param {string} params.purpose      one of OTP_PURPOSE
 * @param {string} [params.bindingId]  ties a sign-in code to its challenge
 * @param {{email: string, firstName?: string, tenantId?: string|null}} params.recipient
 * @param {boolean} [params.quiet]     on a throttle, report the wait instead of throwing
 * @returns {Promise<{sent: boolean, retryAfterSeconds: number, expiresInSeconds: number, sentTo: string}>}
 */
export async function issueCode({ realm, subjectId, purpose, bindingId, recipient, quiet = false }) {
  if (!PURPOSE_COPY[purpose]) throw new Error(`Unknown one-time code purpose: ${purpose}`);
  const where = subjectWhere({ realm, subjectId, purpose, bindingId });
  const expiresInSeconds = env.OTP_TTL_MIN * 60;
  const sentTo = maskEmail(recipient.email);

  const latest = await runAsSystem('look for a recent one-time code', () =>
    prisma.oneTimeCode.findFirst({ where: { ...where, usedAt: null }, orderBy: { createdAt: 'desc' } }),
  );
  const sinceLast = latest ? (Date.now() - latest.createdAt.getTime()) / 1000 : Infinity;
  if (sinceLast < env.OTP_RESEND_SECONDS) {
    const retryAfterSeconds = Math.ceil(env.OTP_RESEND_SECONDS - sinceLast);
    if (quiet) return { sent: false, retryAfterSeconds, expiresInSeconds, sentTo };
    throw new RateLimitError(
      retryAfterSeconds,
      `A code was sent a moment ago. You can ask for another in ${retryAfterSeconds} seconds.`,
    );
  }

  const hourly = await counters.increment(`otp:hourly:${realm}:${subjectId}:${purpose}`, 3_600_000);
  if (hourly > HOURLY_CAP) {
    if (quiet) return { sent: false, retryAfterSeconds: 3600, expiresInSeconds, sentTo };
    throw new RateLimitError(3600, 'Too many codes were asked for. Try again in an hour.');
  }

  const code = String(randomInt(0, 1_000_000)).padStart(6, '0');
  await runAsSystem('issue a one-time code', async () => {
    // An older code for the same thing stops working the moment a new one is sent.
    await prisma.oneTimeCode.updateMany({ where: { ...where, usedAt: null }, data: { usedAt: new Date() } });
    const row = await prisma.oneTimeCode.create({
      data: {
        subjectType: realm,
        subjectId,
        purpose,
        bindingId: bindingId ?? null,
        codeHash: 'pending',
        expiresAt: new Date(Date.now() + expiresInSeconds * 1000),
      },
    });
    await prisma.oneTimeCode.update({ where: { id: row.id }, data: { codeHash: hashCode(row.id, code) } });
  });

  await sendTemplatedEmail({
    templateKey: 'account.security_code',
    to: recipient.email,
    tenantId: recipient.tenantId ?? null,
    data: {
      firstName: recipient.firstName ?? '',
      code,
      action: PURPOSE_COPY[purpose],
      minutes: env.OTP_TTL_MIN,
    },
    force: true,
  }).catch((error) => {
    // Logged without the code; the person can ask for another.
    log.error({ err: error, realm, purpose }, 'One-time code email failed to send');
  });

  return { sent: true, retryAfterSeconds: env.OTP_RESEND_SECONDS, expiresInSeconds, sentTo };
}

/**
 * Spend a code. True exactly once for the right code, before it expires and
 * before too many wrong guesses; false otherwise, with no hint which.
 *
 * @param {object} params
 * @param {'ADMIN_STAFF'|'TENANT_USER'} params.realm
 * @param {string} params.subjectId
 * @param {string} params.purpose
 * @param {string} [params.bindingId]
 * @param {string} params.code
 */
export async function consumeCode({ realm, subjectId, purpose, bindingId, code }) {
  const given = String(code ?? '').replace(/\s/g, '');
  if (!/^\d{6}$/.test(given)) return false;

  const where = subjectWhere({ realm, subjectId, purpose, bindingId });
  const row = await runAsSystem('find the live one-time code', () =>
    prisma.oneTimeCode.findFirst({
      where: { ...where, usedAt: null, expiresAt: { gt: new Date() }, attempts: { lt: env.OTP_MAX_ATTEMPTS } },
      orderBy: { createdAt: 'desc' },
    }),
  );
  if (!row) return false;

  if (!safeEqual(hashCode(row.id, given), row.codeHash)) {
    // Counted with a condition, so parallel wrong guesses cannot exceed the cap.
    await runAsSystem('count a wrong one-time code', () =>
      prisma.oneTimeCode.updateMany({
        where: { id: row.id, attempts: { lt: env.OTP_MAX_ATTEMPTS } },
        data: { attempts: { increment: 1 } },
      }),
    );
    return false;
  }

  const spent = await runAsSystem('spend a one-time code', () =>
    prisma.oneTimeCode.updateMany({
      where: { id: row.id, usedAt: null, attempts: { lt: env.OTP_MAX_ATTEMPTS } },
      data: { usedAt: new Date() },
    }),
  );
  return spent.count === 1;
}

/** Housekeeping for the retention sweep: codes are worthless a day later. */
export async function purgeExpiredCodes() {
  const { count } = await runAsSystem('purge old one-time codes', () =>
    prisma.oneTimeCode.deleteMany({ where: { expiresAt: { lt: new Date(Date.now() - 86_400_000) } } }),
  );
  return count;
}
