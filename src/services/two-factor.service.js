import { createHmac, randomInt } from 'node:crypto';

import jwt from 'jsonwebtoken';
import QRCode from 'qrcode';

import { env } from '../config/env.js';
import { hashSecret, safeEqual, verifyPassword } from '../lib/crypto.js';
import { ConflictError, NotFoundError, UnauthorizedError, ValidationError } from '../lib/errors.js';
import { decryptSecret, encryptSecret } from '../lib/field-crypto.js';
import { createLogger } from '../lib/logger.js';
import { prisma } from '../lib/prisma.js';
import { runAsSystem } from '../lib/tenant-scope.js';
import { currentStep, generateTotpSecret, otpauthUrl, verifyTotp } from '../lib/totp.js';
import { recordAudit } from './audit.service.js';

const log = createLogger('two-factor');

/**
 * Authenticator-app two-factor sign-in for staff (Phase 40.4). Optional per
 * person; a Super Admin can turn it off for somebody who lost their phone.
 *
 * - **Setting up** proves the password, stores a pending secret, and only
 *   switches on once a code from the app matches — so nobody ends up locked
 *   out by a QR code they never scanned.
 * - **Signing in** with 2FA on answers the password with a short-lived
 *   challenge instead of a session; the session comes when the code does.
 * - **Recovery codes**: ten, shown once, each usable once, stored as hashes.
 * - The secret is encrypted at rest. A code is accepted once: the step it
 *   belongs to is remembered and earlier steps are refused.
 */

const ISSUER = 'Agent Platform';
const CHALLENGE_TTL = '5m';
const RECOVERY_CODES = 10;

/**
 * The challenge is a JWT, but signed with a key derived for this one purpose:
 * the access-token verifier does not pin an audience, so a challenge signed
 * with the access key could otherwise pass for an access token.
 */
const challengeKey = () => createHmac('sha256', env.JWT_ACCESS_SECRET).update('admin-2fa-challenge').digest();

export function issueChallenge(staffId) {
  return jwt.sign({ sub: staffId, purpose: 'admin-2fa' }, challengeKey(), {
    expiresIn: CHALLENGE_TTL,
    algorithm: 'HS256',
  });
}

/** @returns {string} the staff id */
export function readChallenge(token) {
  try {
    const claims = jwt.verify(token, challengeKey(), { algorithms: ['HS256'] });
    if (claims.purpose !== 'admin-2fa') throw new Error('wrong purpose');
    return claims.sub;
  } catch {
    throw new UnauthorizedError('That sign-in has expired. Enter your password again.');
  }
}

const normaliseRecovery = (code) => String(code ?? '').replace(/[\s-]/g, '').toLowerCase();

// No 0/o, 1/l/i: codes get written on paper and typed back.
const RECOVERY_ALPHABET = 'abcdefghjkmnpqrstuvwxyz23456789';

/** Ten codes like `k7m2p-x9q4r`: 10 symbols from 31 ≈ 50 bits each, behind the sign-in lockout. */
function newRecoveryCodes() {
  const codes = Array.from({ length: RECOVERY_CODES }, () => {
    const raw = Array.from({ length: 10 }, () => RECOVERY_ALPHABET[randomInt(RECOVERY_ALPHABET.length)]).join('');
    return `${raw.slice(0, 5)}-${raw.slice(5)}`;
  });
  return { codes, hashes: codes.map((code) => hashSecret(normaliseRecovery(code))) };
}

async function loadStaff(id) {
  const staff = await runAsSystem('load staff for 2fa', () =>
    prisma.adminStaff.findFirst({ where: { id, deletedAt: null } }),
  );
  if (!staff) throw new NotFoundError('Account');
  return staff;
}

const save = (id, data) =>
  runAsSystem('update staff 2fa', () => prisma.adminStaff.update({ where: { id }, data }));

export function twoFactorStatus(staff) {
  return {
    enabled: Boolean(staff.totpEnabledAt),
    enabledAt: staff.totpEnabledAt,
    recoveryCodesLeft: staff.totpEnabledAt ? staff.totpRecoveryCodes.length : 0,
  };
}

export async function getTwoFactor(staffId) {
  return twoFactorStatus(await loadStaff(staffId));
}

async function assertPassword(staff, password) {
  if (!(await verifyPassword(staff.passwordHash, password ?? '')).valid) {
    throw new ValidationError([{ path: 'password', message: 'Your password is not right.' }]);
  }
}

/** Step 1: a new secret to scan. Not in force until confirmed with a code. */
export async function beginSetup(staffId, { password }) {
  const staff = await loadStaff(staffId);
  if (staff.totpEnabledAt) throw new ConflictError('Two-step sign-in is already on. Turn it off first.');
  await assertPassword(staff, password);

  const secret = generateTotpSecret();
  await save(staffId, { totpPendingSecret: encryptSecret(secret) });
  const url = otpauthUrl({ issuer: ISSUER, account: staff.loginId ?? staff.email, secret });
  return {
    secret,
    otpauthUrl: url,
    // Drawn here so the console needs no QR library; an SVG, no network.
    qrSvg: await QRCode.toString(url, { type: 'svg', margin: 1, errorCorrectionLevel: 'M' }),
  };
}

/** Step 2: a code from the app proves it was scanned; 2FA is on. Recovery codes, once. */
export async function confirmSetup(staffId, { code }) {
  const staff = await loadStaff(staffId);
  if (staff.totpEnabledAt) throw new ConflictError('Two-step sign-in is already on.');
  if (!staff.totpPendingSecret) throw new ConflictError('Start the set-up again.');

  const secret = decryptSecret(staff.totpPendingSecret);
  const step = verifyTotp(secret, code);
  if (step === null) {
    throw new ValidationError([
      { path: 'code', message: 'That code is not right. Check the time on your phone and try the newest one.' },
    ]);
  }

  const { codes, hashes } = newRecoveryCodes();
  await save(staffId, {
    totpSecret: encryptSecret(secret),
    totpPendingSecret: null,
    totpEnabledAt: new Date(),
    totpLastStep: step,
    totpRecoveryCodes: hashes,
  });
  await recordAudit({ action: 'auth.2fa.enabled', entityType: 'AdminStaff', entityId: staffId });
  log.info({ staffId }, 'Two-step sign-in turned on');
  return { enabled: true, recoveryCodes: codes };
}

/**
 * A code from the app or one recovery code. Spends what it uses: the TOTP
 * step is remembered, the recovery code is removed.
 *
 * @returns {Promise<'app'|'recovery'|null>}
 */
export async function spendSecondFactor(staff, code) {
  const secret = decryptSecret(staff.totpSecret);
  const step = verifyTotp(secret, code, { lastStep: staff.totpLastStep });
  if (step !== null) {
    // Conditional write: two requests racing with the same code cannot both win.
    const won = await runAsSystem('spend a totp step', () =>
      prisma.adminStaff.updateMany({
        where: {
          id: staff.id,
          OR: [{ totpLastStep: null }, { totpLastStep: { lt: step } }],
        },
        data: { totpLastStep: step },
      }),
    );
    return won.count === 1 ? 'app' : null;
  }

  const hash = hashSecret(normaliseRecovery(code));
  const match = staff.totpRecoveryCodes.find((stored) => safeEqual(stored, hash));
  if (!match) return null;
  await save(staff.id, { totpRecoveryCodes: staff.totpRecoveryCodes.filter((stored) => stored !== match) });
  await recordAudit({
    action: 'auth.2fa.recovery_code_used',
    entityType: 'AdminStaff',
    entityId: staff.id,
    after: { left: staff.totpRecoveryCodes.length - 1 },
  });
  return 'recovery';
}

async function assertSecondFactor(staff, code) {
  if (!(await spendSecondFactor(staff, code))) {
    throw new ValidationError([{ path: 'code', message: 'That code is not right.' }]);
  }
}

/** Turn it off yourself: password and a current code (or a recovery code). */
export async function disableOwn(staffId, { password, code }) {
  const staff = await loadStaff(staffId);
  if (!staff.totpEnabledAt) throw new ConflictError('Two-step sign-in is not on.');
  await assertPassword(staff, password);
  await assertSecondFactor(staff, code);
  await clearTwoFactor(staffId);
  await recordAudit({ action: 'auth.2fa.disabled', entityType: 'AdminStaff', entityId: staffId });
  return { enabled: false };
}

/** Ten fresh recovery codes; the old ones stop working. */
export async function regenerateRecoveryCodes(staffId, { code }) {
  const staff = await loadStaff(staffId);
  if (!staff.totpEnabledAt) throw new ConflictError('Two-step sign-in is not on.');
  await assertSecondFactor(staff, code);
  const { codes, hashes } = newRecoveryCodes();
  await save(staffId, { totpRecoveryCodes: hashes });
  await recordAudit({ action: 'auth.2fa.recovery_codes_renewed', entityType: 'AdminStaff', entityId: staffId });
  return { recoveryCodes: codes };
}

export function clearTwoFactor(staffId) {
  return save(staffId, {
    totpSecret: null,
    totpPendingSecret: null,
    totpEnabledAt: null,
    totpLastStep: null,
    totpRecoveryCodes: [],
  });
}

/** For tests and the clock-skew note on the set-up screen. */
export const serverStep = () => currentStep();
