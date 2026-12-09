import { randomInt, randomUUID } from 'node:crypto';

import jwt from 'jsonwebtoken';
import QRCode from 'qrcode';

import { env, isTest } from '../config/env.js';
import * as counters from '../lib/counter-store.js';
import { hashSecret, safeEqual, verifyPassword } from '../lib/crypto.js';
import { ConflictError, NotFoundError, UnauthorizedError, ValidationError } from '../lib/errors.js';
import { decryptSecret, encryptSecret } from '../lib/field-crypto.js';
import { createLogger } from '../lib/logger.js';
import { prisma } from '../lib/prisma.js';
import { runAsSystem } from '../lib/tenant-scope.js';
import { currentStep, generateTotpSecret, otpauthUrl, verifyTotp } from '../lib/totp.js';
import { recordAudit } from './audit.service.js';
import { OTP_PURPOSE, consumeCode, issueCode, maskEmail } from './one-time-code.service.js';
import { REALM, purposeKey } from './token.service.js';

const log = createLogger('two-factor');

/**
 * Two-step sign-in for both portals (Phase 40.4, widened in the security phase).
 *
 * **Staff** always need a second step (ADMIN_MFA_REQUIRED, refused off in
 * production): a code emailed to their work address by default, or — once they
 * turn it on — their authenticator app, which then replaces the email (an
 * attacker holding the mailbox is not enough). **Workspace people** choose:
 * nothing, an emailed code, or an authenticator app.
 *
 * Changing any of it needs the password **and** a code sent to the account's
 * own address at that moment, so a stolen session (or a colleague at an
 * unlocked laptop) cannot quietly turn protection off or enrol their own
 * phone. Turning the app off needs a current app code as well.
 *
 * - **Setting up** stores a pending secret; it switches on only when a code
 *   from the app matches, so nobody is locked out by a QR code never scanned.
 * - **Challenges** are short-lived, single-use, and die after a few wrong codes.
 * - **Recovery codes**: ten, shown once, each usable once, stored as hashes.
 * - The app secret is encrypted at rest; a TOTP step is accepted once.
 */

const ISSUER = 'Agent Platform';
const RECOVERY_CODES = 10;
const CHALLENGE_ATTEMPTS = 5;

const isAdminRealm = (realm) => realm === REALM.ADMIN;
const entityOf = (realm) => (isAdminRealm(realm) ? 'AdminStaff' : 'TenantUser');
const table = (realm) => (isAdminRealm(realm) ? prisma.adminStaff : prisma.tenantUser);

// The suite signs staff in with a password alone unless a test says otherwise.
let adminMfaOverride = null;
/** Test seam only. */
export function __setAdminMfaRequiredForTests(value) {
  if (!isTest) throw new Error('__setAdminMfaRequiredForTests is a test seam.');
  adminMfaOverride = value === null ? null : Boolean(value);
}
export const adminMfaRequired = () => adminMfaOverride ?? env.ADMIN_MFA_REQUIRED;

/**
 * Which second step this person signs in with, or null for none.
 * @returns {'app'|'email'|null}
 */
export function secondFactorMethod(realm, subject) {
  if (subject.totpEnabledAt) return 'app';
  if (isAdminRealm(realm)) return adminMfaRequired() ? 'email' : null;
  return subject.mfaEmailEnabledAt ? 'email' : null;
}

// -----------------------------------------------------------------------------
// Sign-in challenges
// -----------------------------------------------------------------------------

/*
 * The challenge is a JWT signed with a key derived for this one purpose, so it
 * can never pass for an access token, and carrying its own id (`jti`) so it can
 * be spent once and counted per attempt.
 */
const challengeKey = () => purposeKey('mfa-login-challenge');
const challengeTtlSeconds = () => Math.max(300, env.OTP_TTL_MIN * 60);

/**
 * The password was right: send the code (email) and hand back a challenge.
 * @returns {Promise<{requiresTwoFactor: true, challenge: string, method: 'app'|'email', sentTo?: string, retryAfterSeconds?: number}>}
 */
export async function issueChallenge(realm, subject) {
  const method = secondFactorMethod(realm, subject);
  if (!method) throw new Error('issueChallenge called for an account without a second step');
  const jti = randomUUID();
  const challenge = jwt.sign({ sub: subject.id, realm, method, purpose: 'mfa-login' }, challengeKey(), {
    algorithm: 'HS256',
    expiresIn: challengeTtlSeconds(),
    jwtid: jti,
  });
  if (method === 'app') return { requiresTwoFactor: true, challenge, method };

  const sent = await issueCode({
    realm,
    subjectId: subject.id,
    purpose: OTP_PURPOSE.LOGIN,
    bindingId: jti,
    recipient: subject,
  });
  return { requiresTwoFactor: true, challenge, method, sentTo: sent.sentTo, retryAfterSeconds: sent.retryAfterSeconds };
}

const expired = () => new UnauthorizedError('That sign-in has expired. Enter your password again.');

/** @returns {Promise<{sub: string, realm: string, method: 'app'|'email', jti: string}>} */
export async function readChallenge(token, expectedRealm) {
  let claims;
  try {
    claims = jwt.verify(token, challengeKey(), { algorithms: ['HS256'] });
  } catch {
    throw expired();
  }
  if (claims.purpose !== 'mfa-login' || !claims.jti || (expectedRealm && claims.realm !== expectedRealm)) {
    throw expired();
  }
  if ((await counters.peek(`mfa:spent:${claims.jti}`)) > 0) throw expired();
  return { sub: claims.sub, realm: claims.realm, method: claims.method, jti: claims.jti };
}

/** One more wrong code against this challenge; past the cap the challenge is dead. */
export async function countChallengeAttempt(jti) {
  const tries = await counters.increment(`mfa:tries:${jti}`, challengeTtlSeconds() * 1000);
  if (tries >= CHALLENGE_ATTEMPTS) await spendChallenge(jti);
  return tries;
}

/** A challenge is good for one session, never two. */
export async function spendChallenge(jti) {
  await counters.increment(`mfa:spent:${jti}`, challengeTtlSeconds() * 1000);
}

/** Another emailed code for a challenge in progress; quiet about throttling. */
export async function resendChallengeCode(token, expectedRealm) {
  const challenge = await readChallenge(token, expectedRealm);
  if (challenge.method !== 'email') {
    throw new ValidationError([{ path: 'challenge', message: 'This sign-in uses your authenticator app.' }]);
  }
  const subject = await runAsSystem('load the subject of a challenge', () =>
    table(challenge.realm).findFirst({ where: { id: challenge.sub, deletedAt: null } }),
  );
  if (!subject) throw expired();
  const sent = await issueCode({
    realm: challenge.realm,
    subjectId: subject.id,
    purpose: OTP_PURPOSE.LOGIN,
    bindingId: challenge.jti,
    recipient: subject,
    quiet: true,
  });
  return { sent: sent.sent, sentTo: sent.sentTo, retryAfterSeconds: sent.retryAfterSeconds };
}

/**
 * Check the code for a challenge. Spends what it uses.
 * @returns {Promise<'app'|'recovery'|'email'|null>}
 */
export async function verifyChallengeCode(realm, subject, challenge, code) {
  if (challenge.method === 'email') {
    const ok = await consumeCode({
      realm,
      subjectId: subject.id,
      purpose: OTP_PURPOSE.LOGIN,
      bindingId: challenge.jti,
      code,
    });
    return ok ? 'email' : null;
  }
  if (!subject.totpEnabledAt) return null;
  return spendSecondFactor(realm, subject, code);
}

// -----------------------------------------------------------------------------
// Account page: status, step-up codes, app set-up, email method
// -----------------------------------------------------------------------------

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

async function loadSubject(realm, id) {
  const subject = await runAsSystem('load account for 2fa', () =>
    table(realm).findFirst({ where: { id, deletedAt: null } }),
  );
  if (!subject) throw new NotFoundError('Account');
  return subject;
}

const save = (realm, id, data) =>
  runAsSystem('update account 2fa', () => table(realm).update({ where: { id }, data }));

export function twoFactorStatus(realm, subject) {
  const method = secondFactorMethod(realm, subject);
  return {
    // Kept for the console's existing screens.
    enabled: Boolean(subject.totpEnabledAt),
    enabledAt: subject.totpEnabledAt,
    recoveryCodesLeft: subject.totpEnabledAt ? subject.totpRecoveryCodes.length : 0,
    method,
    app: {
      enabled: Boolean(subject.totpEnabledAt),
      enabledAt: subject.totpEnabledAt,
      recoveryCodesLeft: subject.totpEnabledAt ? subject.totpRecoveryCodes.length : 0,
    },
    email: {
      enabled: method === 'email' || (isAdminRealm(realm) && adminMfaRequired()),
      required: isAdminRealm(realm) && adminMfaRequired(),
      address: maskEmail(subject.email),
    },
  };
}

export async function getTwoFactor(realm, id) {
  return twoFactorStatus(realm, await loadSubject(realm, id));
}

async function assertPassword(subject, password) {
  if (!(await verifyPassword(subject.passwordHash ?? '', password ?? '')).valid) {
    throw new ValidationError([{ path: 'password', message: 'Your password is not right.' }]);
  }
}

const STEP_UP = new Set([
  OTP_PURPOSE.MFA_ENABLE,
  OTP_PURPOSE.MFA_DISABLE,
  OTP_PURPOSE.MFA_RECOVERY,
  OTP_PURPOSE.STAFF_MFA_RESET,
]);

/** Email a step-up code to the account's own address. Never returns the code. */
export async function sendStepUpCode(realm, id, purpose, sessionId) {
  if (!STEP_UP.has(purpose)) throw new ValidationError([{ path: 'purpose', message: 'Unknown purpose.' }]);
  if (purpose === OTP_PURPOSE.STAFF_MFA_RESET && !isAdminRealm(realm)) {
    throw new ValidationError([{ path: 'purpose', message: 'Unknown purpose.' }]);
  }
  const subject = await loadSubject(realm, id);
  // Bound to the session that asked: a code cannot be spent from another device.
  const sent = await issueCode({ realm, subjectId: id, purpose, bindingId: sessionId ?? null, recipient: subject });
  return { sent: true, sentTo: sent.sentTo, expiresInSeconds: sent.expiresInSeconds, retryAfterSeconds: sent.retryAfterSeconds };
}

/** A step-up code must be right, or nothing changes. */
export async function assertStepUp(realm, id, purpose, emailCode, sessionId) {
  const ok = await consumeCode({ realm, subjectId: id, purpose, bindingId: sessionId ?? null, code: emailCode });
  if (!ok) {
    await recordAudit({ action: 'auth.2fa.step_up_failed', entityType: entityOf(realm), entityId: id, reason: purpose });
    throw new ValidationError([
      { path: 'emailCode', message: 'That emailed code is not right or has expired. Ask for a new one.' },
    ]);
  }
}

/** Step 1: password + emailed code, then a new secret to scan. Not in force until confirmed. */
export async function beginSetup(realm, id, { password, emailCode, sessionId }) {
  const subject = await loadSubject(realm, id);
  if (subject.totpEnabledAt) throw new ConflictError('Two-step sign-in is already on. Turn it off first.');
  await assertPassword(subject, password);
  await assertStepUp(realm, id, OTP_PURPOSE.MFA_ENABLE, emailCode, sessionId);

  const secret = generateTotpSecret();
  await save(realm, id, { totpPendingSecret: encryptSecret(secret) });
  const url = otpauthUrl({ issuer: ISSUER, account: subject.loginId ?? subject.email, secret });
  return {
    secret,
    otpauthUrl: url,
    // Drawn here so the console needs no QR library; an SVG, no network.
    qrSvg: await QRCode.toString(url, { type: 'svg', margin: 1, errorCorrectionLevel: 'M' }),
  };
}

/** Step 2: a code from the app proves it was scanned; 2FA is on. Recovery codes, once. */
export async function confirmSetup(realm, id, { code }) {
  const subject = await loadSubject(realm, id);
  if (subject.totpEnabledAt) throw new ConflictError('Two-step sign-in is already on.');
  if (!subject.totpPendingSecret) throw new ConflictError('Start the set-up again.');

  const secret = decryptSecret(subject.totpPendingSecret);
  const step = verifyTotp(secret, code);
  if (step === null) {
    throw new ValidationError([
      { path: 'code', message: 'That code is not right. Check the time on your phone and try the newest one.' },
    ]);
  }

  const { codes, hashes } = newRecoveryCodes();
  await save(realm, id, {
    totpSecret: encryptSecret(secret),
    totpPendingSecret: null,
    totpEnabledAt: new Date(),
    totpLastStep: step,
    totpRecoveryCodes: hashes,
  });
  await recordAudit({ action: 'auth.2fa.enabled', entityType: entityOf(realm), entityId: id, after: { method: 'app' } });
  log.info({ realm, subjectId: id }, 'Authenticator two-step sign-in turned on');
  return { enabled: true, recoveryCodes: codes };
}

/**
 * A code from the app or one recovery code. Spends what it uses: the TOTP
 * step is remembered, the recovery code is removed.
 *
 * @returns {Promise<'app'|'recovery'|null>}
 */
export async function spendSecondFactor(realm, subject, code) {
  if (!subject.totpSecret) return null;
  const secret = decryptSecret(subject.totpSecret);
  const step = verifyTotp(secret, code, { lastStep: subject.totpLastStep });
  if (step !== null) {
    // Conditional write: two requests racing with the same code cannot both win.
    const won = await runAsSystem('spend a totp step', () =>
      table(realm).updateMany({
        where: { id: subject.id, OR: [{ totpLastStep: null }, { totpLastStep: { lt: step } }] },
        data: { totpLastStep: step },
      }),
    );
    return won.count === 1 ? 'app' : null;
  }

  const hash = hashSecret(normaliseRecovery(code));
  const match = subject.totpRecoveryCodes.find((stored) => safeEqual(stored, hash));
  if (!match) return null;
  // Conditional too: a recovery code raced against itself is spent once.
  const won = await runAsSystem('spend a recovery code', () =>
    table(realm).updateMany({
      where: { id: subject.id, totpRecoveryCodes: { has: match } },
      data: { totpRecoveryCodes: subject.totpRecoveryCodes.filter((stored) => stored !== match) },
    }),
  );
  if (won.count !== 1) return null;
  await recordAudit({
    action: 'auth.2fa.recovery_code_used',
    entityType: entityOf(realm),
    entityId: subject.id,
    after: { left: subject.totpRecoveryCodes.length - 1 },
  });
  return 'recovery';
}

async function assertSecondFactor(realm, subject, code) {
  if (!(await spendSecondFactor(realm, subject, code))) {
    throw new ValidationError([{ path: 'code', message: 'That code is not right.' }]);
  }
}

/** Turn the app off yourself: password, the emailed code, and a current app (or recovery) code. */
export async function disableOwn(realm, id, { password, code, emailCode, sessionId }) {
  const subject = await loadSubject(realm, id);
  if (!subject.totpEnabledAt) throw new ConflictError('Two-step sign-in is not on.');
  await assertPassword(subject, password);
  await assertStepUp(realm, id, OTP_PURPOSE.MFA_DISABLE, emailCode, sessionId);
  await assertSecondFactor(realm, subject, code);
  await clearTwoFactor(id, realm);
  await recordAudit({ action: 'auth.2fa.disabled', entityType: entityOf(realm), entityId: id, after: { method: 'app' } });
  return twoFactorStatus(realm, await loadSubject(realm, id));
}

/** Ten fresh recovery codes; the old ones stop working. App code + emailed code. */
export async function regenerateRecoveryCodes(realm, id, { code, emailCode, sessionId }) {
  const subject = await loadSubject(realm, id);
  if (!subject.totpEnabledAt) throw new ConflictError('Two-step sign-in is not on.');
  await assertStepUp(realm, id, OTP_PURPOSE.MFA_RECOVERY, emailCode, sessionId);
  await assertSecondFactor(realm, subject, code);
  const { codes, hashes } = newRecoveryCodes();
  await save(realm, id, { totpRecoveryCodes: hashes });
  await recordAudit({ action: 'auth.2fa.recovery_codes_renewed', entityType: entityOf(realm), entityId: id });
  return { recoveryCodes: codes };
}

/** Workspace people only: emailed codes at sign-in, switched on with password + emailed code. */
export async function setEmailMethod(realm, id, { enabled, password, emailCode, sessionId }) {
  if (isAdminRealm(realm)) {
    throw new ConflictError('Staff always confirm sign-in by email or authenticator app.');
  }
  const subject = await loadSubject(realm, id);
  await assertPassword(subject, password);
  await assertStepUp(realm, id, enabled ? OTP_PURPOSE.MFA_ENABLE : OTP_PURPOSE.MFA_DISABLE, emailCode, sessionId);
  await save(realm, id, { mfaEmailEnabledAt: enabled ? new Date() : null });
  await recordAudit({
    action: enabled ? 'auth.2fa.enabled' : 'auth.2fa.disabled',
    entityType: entityOf(realm),
    entityId: id,
    after: { method: 'email' },
  });
  return twoFactorStatus(realm, await loadSubject(realm, id));
}

export function clearTwoFactor(id, realm = REALM.ADMIN) {
  return save(realm, id, {
    totpSecret: null,
    totpPendingSecret: null,
    totpEnabledAt: null,
    totpLastStep: null,
    totpRecoveryCodes: [],
  });
}

/** For tests and the clock-skew note on the set-up screen. */
export const serverStep = () => currentStep();
