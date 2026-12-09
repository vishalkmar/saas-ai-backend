/* eslint-disable require-atomic-updates -- fixtures are built once, in order, in beforeAll. */
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { env } from '../../src/config/env.js';
import { hashPassword } from '../../src/lib/crypto.js';
import { sentMailbox } from '../../src/lib/mailer.js';
import { prisma } from '../../src/lib/prisma.js';
import { runAsSystem } from '../../src/lib/tenant-scope.js';
import { currentStep, totpAt } from '../../src/lib/totp.js';

/**
 * Phase 40.4 — two-step sign-in with an authenticator app.
 *
 * 1. Turning it on needs the password, then a code proving the app has it;
 *    recovery codes come once.
 * 2. With it on, the password earns a challenge, not a session — and the
 *    challenge is no access token.
 * 3. A code works once; a recovery code works once; wrong codes lock the
 *    account like wrong passwords.
 * 4. Turning it off needs password and code; a Super Admin can reset it for
 *    somebody else (who lost their phone), and nobody else can.
 * 5. Security phase: every change also needs a code emailed to the account's
 *    own address at that moment (the acting admin's, for a reset), and the
 *    code never appears in an API response.
 */

const { createApp } = await import('../../src/app.js');
const { syncAdminCatalogue } = await import('../../src/services/admin-access.service.js');

const app = createApp();
const suffix = String(Date.now()).slice(-9);
const PASSWORD = 'correct-horse-battery-staple';
const staff = {};
const tokens = {};
let secret;
let recoveryCodes;

const email = (who) => `tfa-${who}-${suffix}@test.dev`;
const as = (token) => ({
  get: (path) => request(app).get(path).set('Authorization', `Bearer ${token}`),
  post: (path) => request(app).post(path).set('Authorization', `Bearer ${token}`),
});
const passwordStep = (who) =>
  request(app)
    .post('/v1/auth/admin/login')
    .send({ login: email(who), password: PASSWORD });
const codeStep = (challenge, code) => request(app).post('/v1/auth/admin/login/2fa').send({ challenge, code });

/** The newest security code emailed to this person — read from the email, as they would. */
export function lastEmailedCode(address) {
  const mail = [...sentMailbox].reverse().find((m) => m.to === address && /security code/i.test(m.subject));
  return />(\d{6})</.exec(mail?.html ?? '')?.[1] ?? null;
}

/** Ask for a step-up code by email and return it (never from the response). */
async function stepUp(token, who, purpose) {
  const res = await as(token).post('/v1/auth/2fa/email-code').send({ purpose });
  expect(res.status).toBe(200);
  expect(JSON.stringify(res.body)).not.toMatch(/\b\d{6}\b/);
  expect(res.body.data.sentTo).toMatch(/•••@/);
  const code = lastEmailedCode(email(who));
  expect(code).toMatch(/^\d{6}$/);
  return code;
}

/** Step-up codes are throttled per purpose; tests move the clock back instead of waiting. */
const forgetRecentCodes = () =>
  runAsSystem('age codes', () =>
    prisma.oneTimeCode.updateMany({ data: { createdAt: new Date(Date.now() - 3_600_000) } }),
  );

/** The next code nobody has used: one step ahead is inside the drift window. */
let stepOffset = 0;
const freshCode = () => {
  stepOffset += 1;
  return totpAt(secret, currentStep() + Math.min(stepOffset, 1));
};

beforeAll(async () => {
  await syncAdminCatalogue();
  const passwordHash = await hashPassword(PASSWORD);
  await runAsSystem('2fa fixtures', async () => {
    for (const [who, role] of [
      ['root', 'SUPER_ADMIN'],
      ['user', 'SALES'],
      ['other', 'SALES'],
    ]) {
      staff[who] = await prisma.adminStaff.create({
        data: { email: email(who), passwordHash, firstName: who, lastName: 'Test', role, status: 'ACTIVE' },
      });
    }
  });
  for (const who of Object.keys(staff)) tokens[who] = (await passwordStep(who)).body.accessToken;
}, 60_000);

afterAll(async () => {
  await runAsSystem('2fa teardown', async () => {
    const ids = Object.values(staff).map((s) => s.id);
    await prisma.session.deleteMany({ where: { adminStaffId: { in: ids } } });
    await prisma.auditLog.deleteMany({
      where: { OR: [{ actorId: { in: ids } }, { entityId: { in: ids } }] },
    });
    await prisma.oneTimeCode.deleteMany({ where: { subjectId: { in: ids } } });
    await prisma.adminStaff.deleteMany({ where: { id: { in: ids } } });
  });
});

const resetLastStep = () =>
  runAsSystem('reset step', () =>
    prisma.adminStaff.update({ where: { id: staff.user.id }, data: { totpLastStep: currentStep() - 2 } }),
  );

describe('turning it on', () => {
  it('starts off', async () => {
    const res = await as(tokens.user).get('/v1/auth/2fa');
    expect(res.body.data).toMatchObject({ enabled: false, enabledAt: null, recoveryCodesLeft: 0 });
    expect(res.body.data.app).toEqual({ enabled: false, enabledAt: null, recoveryCodesLeft: 0 });
  });

  it('needs the password and the emailed code to begin', async () => {
    const code = await stepUp(tokens.user, 'user', 'mfa.enable');
    const wrongPassword = await as(tokens.user).post('/v1/auth/2fa/setup').send({ password: 'not-it', emailCode: code });
    expect(wrongPassword.status).toBe(422);
    const noCode = await as(tokens.user).post('/v1/auth/2fa/setup').send({ password: PASSWORD });
    expect(noCode.status).toBe(422);
    const wrongCode = await as(tokens.user)
      .post('/v1/auth/2fa/setup')
      .send({ password: PASSWORD, emailCode: code === '000000' ? '111111' : '000000' });
    expect(wrongCode.status).toBe(422);
    expect(wrongCode.body.error.details[0].path).toBe('emailCode');
  });

  it('gives a secret to scan, stored encrypted', async () => {
    await forgetRecentCodes();
    const emailCode = await stepUp(tokens.user, 'user', 'mfa.enable');
    const res = await as(tokens.user).post('/v1/auth/2fa/setup').send({ password: PASSWORD, emailCode });
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    secret = res.body.data.secret;
    expect(secret).toMatch(/^[A-Z2-7]{32}$/);
    expect(res.body.data.otpauthUrl).toContain(`secret=${secret}`);
    expect(res.body.data.qrSvg).toMatch(/^<svg[\s\S]*<\/svg>\s*$/);

    const row = await runAsSystem('read', () =>
      prisma.adminStaff.findUnique({ where: { id: staff.user.id } }),
    );
    expect(row.totpPendingSecret).toMatch(/^v1\./);
    expect(row.totpPendingSecret).not.toContain(secret);
    expect(row.totpEnabledAt).toBeNull();
  });

  it('switches on only with a code from the app, and hands out recovery codes once', async () => {
    expect((await as(tokens.user).post('/v1/auth/2fa/enable').send({ code: '000000' })).status).toBe(422);
    const res = await as(tokens.user)
      .post('/v1/auth/2fa/enable')
      .send({ code: totpAt(secret, currentStep()) });
    expect(res.status).toBe(200);
    recoveryCodes = res.body.data.recoveryCodes;
    expect(recoveryCodes).toHaveLength(10);
    expect(recoveryCodes[0]).toMatch(/^[a-z2-9]{5}-[a-z2-9]{5}$/);
    expect((await as(tokens.user).get('/v1/auth/2fa')).body.data).toMatchObject({
      enabled: true,
      recoveryCodesLeft: 10,
    });
  });
});

describe('signing in with it on', () => {
  it('answers the password with a challenge, not a session', async () => {
    const res = await passwordStep('user');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ requiresTwoFactor: true, challenge: expect.any(String), method: 'app' });
    expect(res.headers['set-cookie']).toBeUndefined();
    // The challenge is not an access token.
    expect((await as(res.body.challenge).get('/v1/auth/me')).status).toBe(401);
  });

  it('refuses a code already used', async () => {
    const { challenge } = (await passwordStep('user')).body;
    // The step used to switch it on, as stored — not "now", which may have moved on.
    const { totpLastStep } = await runAsSystem('read', () =>
      prisma.adminStaff.findUnique({ where: { id: staff.user.id }, select: { totpLastStep: true } }),
    );
    expect((await codeStep(challenge, totpAt(secret, totpLastStep))).status).toBe(401);
  });

  it('signs in with a fresh code, once', async () => {
    await resetLastStep();
    const { challenge } = (await passwordStep('user')).body;
    const code = totpAt(secret, currentStep());
    const res = await codeStep(challenge, code);
    expect(res.status).toBe(200);
    expect(res.body.accessToken).toBeTruthy();
    expect(res.body.user.twoFactorEnabled).toBe(true);
    expect((await codeStep(challenge, code)).status).toBe(401);
  });

  it('signs in with a recovery code, once', async () => {
    const { challenge } = (await passwordStep('user')).body;
    expect((await codeStep(challenge, recoveryCodes[0].toUpperCase())).status).toBe(200);
    expect((await codeStep(challenge, recoveryCodes[0])).status).toBe(401);
    const status = await as(tokens.user).get('/v1/auth/2fa');
    expect(status.body.data.recoveryCodesLeft).toBe(9);
  });

  it('refuses a forged or expired challenge', async () => {
    expect((await codeStep('x'.repeat(40), '123456')).status).toBe(401);
  });

  it('kills a challenge after five wrong codes, even before the account locks', async () => {
    const { challenge } = (await passwordStep('user')).body;
    for (let i = 0; i < 5; i += 1) await codeStep(challenge, '000000');
    await resetLastStep();
    const res = await codeStep(challenge, totpAt(secret, currentStep()));
    expect(res.status).toBe(401);
    expect(res.body.error.message).toMatch(/expired/);
    await runAsSystem('unlock', () =>
      prisma.adminStaff.update({ where: { id: staff.user.id }, data: { lockedUntil: null, failedLoginCount: 0 } }),
    );
  });

  it('locks the account after too many wrong codes across challenges', async () => {
    let challenge;
    for (let i = 0; i < env.LOGIN_MAX_ATTEMPTS; i += 1) {
      if (i % 4 === 0) challenge = (await passwordStep('user')).body.challenge;
      await codeStep(challenge, '000000');
    }
    const res = await passwordStep('user');
    expect(res.status).toBe(401);
    expect(res.body.error.message).toMatch(/Too many failed sign-in attempts/);
    await runAsSystem('unlock', () =>
      prisma.adminStaff.update({
        where: { id: staff.user.id },
        data: { lockedUntil: null, failedLoginCount: 0 },
      }),
    );
  });
});

describe('turning it off', () => {
  it('needs password, the emailed code and an app code', async () => {
    await resetLastStep();
    const noEmail = await as(tokens.user)
      .post('/v1/auth/2fa/disable')
      .send({ password: PASSWORD, code: freshCode() });
    expect(noEmail.status).toBe(422);
    await resetLastStep();
    const emailCode = await stepUp(tokens.user, 'user', 'mfa.disable');
    const wrong = await as(tokens.user)
      .post('/v1/auth/2fa/disable')
      .send({ password: PASSWORD, code: '000000', emailCode });
    expect(wrong.status).toBe(422);
    // The emailed code was spent by that attempt; a new one is needed.
    await forgetRecentCodes();
    const emailCode2 = await stepUp(tokens.user, 'user', 'mfa.disable');
    const res = await as(tokens.user)
      .post('/v1/auth/2fa/disable')
      .send({ password: PASSWORD, code: freshCode(), emailCode: emailCode2 });
    expect(res.status).toBe(200);
    expect((await passwordStep('user')).body.accessToken).toBeTruthy();
  });

  it('can be done by a Super Admin for somebody who lost their phone, and by nobody else', async () => {
    // Turn it on again.
    await forgetRecentCodes();
    const emailCode = await stepUp(tokens.user, 'user', 'mfa.enable');
    const setup = await as(tokens.user).post('/v1/auth/2fa/setup').send({ password: PASSWORD, emailCode });
    secret = setup.body.data.secret;
    await as(tokens.user)
      .post('/v1/auth/2fa/enable')
      .send({ code: totpAt(secret, currentStep()) });
    expect((await passwordStep('user')).body.requiresTwoFactor).toBe(true);

    const refused = await as(tokens.other)
      .post(`/v1/admin/console/staff/${staff.user.id}/2fa/reset`)
      .send({ emailCode: '123456' });
    expect(refused.status).toBe(403);

    const listed = await as(tokens.root).get('/v1/admin/console/staff');
    expect(listed.body.data.find((s) => s.id === staff.user.id).twoFactorEnabled).toBe(true);

    // Even a Super Admin needs a code sent to their own address.
    const noCode = await as(tokens.root).post(`/v1/admin/console/staff/${staff.user.id}/2fa/reset`).send({});
    expect(noCode.status).toBe(422);
    const rootCode = await stepUp(tokens.root, 'root', 'staff.mfa_reset');
    const res = await as(tokens.root)
      .post(`/v1/admin/console/staff/${staff.user.id}/2fa/reset`)
      .send({ emailCode: rootCode });
    expect(res.status).toBe(200);
    expect((await passwordStep('user')).body.accessToken).toBeTruthy();

    const audit = await runAsSystem('audit', () =>
      prisma.auditLog.findMany({ where: { entityId: staff.user.id }, select: { action: true } }),
    );
    const actions = new Set(audit.map((a) => a.action));
    for (const action of [
      'auth.2fa.enabled',
      'auth.2fa.recovery_code_used',
      'auth.2fa.failed',
      'auth.2fa.disabled',
      'staff.2fa_reset',
    ]) {
      expect(actions, action).toContain(action);
    }
  });
});
