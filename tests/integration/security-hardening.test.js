/* eslint-disable require-atomic-updates -- fixtures are built once, in order, in beforeAll. */
import { createHash } from 'node:crypto';

import jwt from 'jsonwebtoken';
import request from 'supertest';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';

import { env, productionProblems, weakSecret } from '../../src/config/env.js';
import { hashPassword } from '../../src/lib/crypto.js';
import { contentMatchesType } from '../../src/lib/file-signature.js';
import { sentMailbox } from '../../src/lib/mailer.js';
import { prisma } from '../../src/lib/prisma.js';
import { runAsSystem } from '../../src/lib/tenant-scope.js';
import { assertPublicHost, classifyAddress, publicDispatcher } from '../../src/lib/url-guard.js';
import { __setBotGuardForTests, leadingZeroBits } from '../../src/middleware/bot-guard.middleware.js';
import { mayReadKey } from '../../src/routes/files.routes.js';
import { publicLeadSchema } from '../../src/schemas/lead.schemas.js';
import { accessKeyFor } from '../../src/services/token.service.js';
import { __setAdminMfaRequiredForTests } from '../../src/services/two-factor.service.js';
import { assertDeliverableUrl } from '../../src/services/webhook.service.js';

/**
 * Security phase: each protection added, attacked the way an attacker would.
 * Every `it` here is an attack that used to work, or a rule that must hold.
 */

const { createApp } = await import('../../src/app.js');
const app = createApp();
const suffix = String(Date.now()).slice(-9);
const PASSWORD = 'correct-horse-battery-staple';
const OTHER_PASSWORD = 'another-long-password-entirely';
const f = {};

const staffEmail = `sec-admin-${suffix}@test.dev`;
const memberEmail = `sec-member-${suffix}@test.dev`;
// One workspace only, so a reset link is unambiguous.
const soloEmail = `sec-solo-${suffix}@test.dev`;
const bearer = (token) => ({ Authorization: `Bearer ${token}` });

function lastEmailedCode(address) {
  const mail = [...sentMailbox].reverse().find((m) => m.to === address && /security code/i.test(m.subject));
  return />(\d{6})</.exec(mail?.html ?? '')?.[1] ?? null;
}

const adminLogin = () => request(app).post('/v1/auth/admin/login').send({ login: staffEmail, password: PASSWORD });
const memberLogin = (body = {}) =>
  request(app)
    .post('/v1/auth/login')
    .send({ email: memberEmail, password: PASSWORD, ...body });

beforeAll(async () => {
  const passwordHash = await hashPassword(PASSWORD);
  const otherHash = await hashPassword(OTHER_PASSWORD);
  await runAsSystem('security fixtures', async () => {
    f.staff = await prisma.adminStaff.create({
      data: { email: staffEmail, passwordHash, firstName: 'Sec', lastName: 'Admin', role: 'SUPER_ADMIN', status: 'ACTIVE' },
    });
    f.tenantA = await prisma.tenant.create({
      data: { slug: `sec-a-${suffix}`, name: 'Sec A', status: 'ACTIVE', contactEmail: `a-${suffix}@test.dev`, activatedAt: new Date() },
    });
    f.tenantB = await prisma.tenant.create({
      data: { slug: `sec-b-${suffix}`, name: 'Sec B Secret Corp', status: 'ACTIVE', contactEmail: `b-${suffix}@test.dev`, activatedAt: new Date() },
    });
    f.memberA = await prisma.tenantUser.create({
      data: { tenantId: f.tenantA.id, email: memberEmail, passwordHash, firstName: 'Mem', lastName: 'A', role: 'OWNER', status: 'ACTIVE' },
    });
    f.solo = await prisma.tenantUser.create({
      data: { tenantId: f.tenantA.id, email: soloEmail, passwordHash, firstName: 'Solo', lastName: 'A', role: 'EDITOR', status: 'ACTIVE' },
    });
    // Same address in a second workspace, with a different password.
    f.memberB = await prisma.tenantUser.create({
      data: { tenantId: f.tenantB.id, email: memberEmail, passwordHash: otherHash, firstName: 'Mem', lastName: 'B', role: 'OWNER', status: 'ACTIVE' },
    });
  });
}, 60_000);

afterAll(async () => {
  __setAdminMfaRequiredForTests(null);
  __setBotGuardForTests(null);
  await runAsSystem('security teardown', async () => {
    const ids = [f.staff?.id, f.memberA?.id, f.memberB?.id, f.solo?.id].filter(Boolean);
    await prisma.oneTimeCode.deleteMany({ where: { subjectId: { in: ids } } });
    await prisma.session.deleteMany({ where: { OR: [{ adminStaffId: f.staff?.id }, { tenantUserId: { in: ids } }] } });
    await prisma.passwordResetToken.deleteMany({ where: { OR: [{ adminStaffId: f.staff?.id }, { tenantUserId: { in: ids } }] } });
    await prisma.tenant.deleteMany({ where: { id: { in: [f.tenantA?.id, f.tenantB?.id].filter(Boolean) } } });
    await prisma.auditLog.deleteMany({ where: { entityId: f.staff?.id } });
    await prisma.adminStaff.deleteMany({ where: { id: f.staff?.id } });
  });
});

// -----------------------------------------------------------------------------

describe('account enumeration at workspace sign-in', () => {
  it('does not list workspaces for a wrong password', async () => {
    const res = await request(app).post('/v1/auth/login').send({ email: memberEmail, password: 'x'.repeat(12) });
    expect(res.status).toBe(401);
    expect(JSON.stringify(res.body)).not.toContain('Secret Corp');
    expect(res.body.error.message).toBe('Email or password is incorrect.');
  });

  it('answers an unknown address exactly like a wrong password', async () => {
    const res = await request(app).post('/v1/auth/login').send({ email: `nobody-${suffix}@test.dev`, password: 'x'.repeat(12) });
    expect(res.status).toBe(401);
    expect(res.body.error.message).toBe('Email or password is incorrect.');
  });

  it('opens only the workspace the password belongs to', async () => {
    const res = await memberLogin();
    expect(res.status).toBe(200);
    expect(res.body.requiresTenantSelection).toBeUndefined();
    expect(res.body.tenant.id).toBe(f.tenantA.id);
  });
});

describe('access tokens die with their session', () => {
  it('stops working right after sign-out', async () => {
    const { accessToken } = (await memberLogin()).body;
    expect((await request(app).get('/v1/auth/me').set(bearer(accessToken))).status).toBe(200);
    expect((await request(app).post('/v1/auth/logout').set(bearer(accessToken))).status).toBe(204);
    const after = await request(app).get('/v1/auth/me').set(bearer(accessToken));
    expect(after.status).toBe(401);
  });

  it('stops working right after a password reset', async () => {
    const { accessToken } = (await request(app).post('/v1/auth/login').send({ email: soloEmail, password: PASSWORD })).body;
    expect((await request(app).get('/v1/auth/me').set(bearer(accessToken))).status).toBe(200);
    sentMailbox.length = 0;
    await request(app).post('/v1/auth/forgot-password').send({ email: soloEmail });
    const token = /token=([^"&\s]+)/.exec(sentMailbox.at(-1)?.html ?? '')?.[1];
    expect(token).toBeTruthy();
    const reset = await request(app).post('/v1/auth/reset-password').send({ token: decodeURIComponent(token), password: PASSWORD });
    expect(reset.status).toBe(200);
    expect((await request(app).get('/v1/auth/me').set(bearer(accessToken))).status).toBe(401);
  });

  it('signs the server-side session out even when the access token has expired', async () => {
    const login = await memberLogin();
    const cookie = login.headers['set-cookie'].find((c) => c.startsWith('refresh_token='));
    const out = await request(app).post('/v1/auth/logout').set('Cookie', cookie).set('Origin', env.CORS_ORIGINS[0]);
    expect(out.status).toBe(204);
    const refresh = await request(app).post('/v1/auth/refresh').set('Cookie', cookie).set('Origin', env.CORS_ORIGINS[0]);
    expect(refresh.status).toBe(401);
  });

  it('does not end a session for somebody who only knows its id', async () => {
    const login = await memberLogin();
    const cookie = login.headers['set-cookie'].find((c) => c.startsWith('refresh_token='));
    const sessionId = /refresh_token=([0-9a-f-]{36})\./.exec(cookie)[1];
    await request(app)
      .post('/v1/auth/logout')
      .set('Cookie', `refresh_token=${sessionId}.forged-secret-value`)
      .set('Origin', env.CORS_ORIGINS[0]);
    expect((await request(app).get('/v1/auth/me').set(bearer(login.body.accessToken))).status).toBe(200);
  });
});

describe('one key per realm', () => {
  it('uses different keys for staff and workspace tokens', () => {
    expect(accessKeyFor('ADMIN_STAFF').equals(accessKeyFor('TENANT_USER'))).toBe(false);
  });

  it('refuses a workspace token re-labelled as staff', async () => {
    const { accessToken } = (await memberLogin()).body;
    const claims = jwt.decode(accessToken);
    const forged = jwt.sign({ ...claims, realm: 'ADMIN_STAFF', aud: 'ADMIN_STAFF' }, accessKeyFor('TENANT_USER'), {
      algorithm: 'HS256',
      keyid: 'adm-v1',
      noTimestamp: true,
    });
    expect((await request(app).get('/v1/admin/console/staff').set(bearer(forged))).status).toBe(401);
  });

  it('refuses alg:none, the old shared secret, and a token signed for another purpose', async () => {
    const { accessToken } = (await memberLogin()).body;
    const claims = jwt.decode(accessToken);
    const header = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT', kid: 'ten-v1' })).toString('base64url');
    const payload = Buffer.from(JSON.stringify(claims)).toString('base64url');
    expect((await request(app).get('/v1/auth/me').set(bearer(`${header}.${payload}.`))).status).toBe(401);

    const oldStyle = jwt.sign({ ...claims }, env.JWT_ACCESS_SECRET, { algorithm: 'HS256', keyid: 'ten-v1', noTimestamp: true });
    expect((await request(app).get('/v1/auth/me').set(bearer(oldStyle))).status).toBe(401);
  });
});

describe('staff sign-in with the emailed code (default second step)', () => {
  it('answers the password with a challenge and never the code', async () => {
    __setAdminMfaRequiredForTests(true);
    sentMailbox.length = 0;
    const res = await adminLogin();
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ requiresTwoFactor: true, method: 'email', sentTo: 's•••@test.dev' });
    expect(res.body.accessToken).toBeUndefined();
    expect(res.headers['set-cookie']).toBeUndefined();
    const code = lastEmailedCode(staffEmail);
    expect(code).toMatch(/^\d{6}$/);
    expect(JSON.stringify(res.body)).not.toContain(code);
    // The subject (which the email log stores) does not carry it either.
    const logged = await runAsSystem('email log', () =>
      prisma.emailLog.findFirst({ where: { toEmail: staffEmail, templateKey: 'account.security_code' }, orderBy: { createdAt: 'desc' } }),
    );
    expect(logged.subject).not.toContain(code);
    // Stored as an HMAC, not the code.
    const row = await runAsSystem('otp row', () =>
      prisma.oneTimeCode.findFirst({ where: { subjectId: f.staff.id, purpose: 'login' }, orderBy: { createdAt: 'desc' } }),
    );
    expect(row.codeHash).not.toContain(code);
    expect(row.codeHash).toMatch(/^[0-9a-f]{64}$/);

    const done = await request(app).post('/v1/auth/admin/login/2fa').send({ challenge: res.body.challenge, code });
    expect(done.status).toBe(200);
    expect(done.body.accessToken).toBeTruthy();
    // Spent: the same challenge and code do not open a second session.
    expect((await request(app).post('/v1/auth/admin/login/2fa').send({ challenge: res.body.challenge, code })).status).toBe(401);
  });

  it('kills the code after five wrong guesses', async () => {
    await runAsSystem('age codes', () =>
      prisma.oneTimeCode.updateMany({ where: { subjectId: f.staff.id }, data: { createdAt: new Date(Date.now() - 3_600_000) } }),
    );
    sentMailbox.length = 0;
    const { challenge } = (await adminLogin()).body;
    const code = lastEmailedCode(staffEmail);
    const wrong = code === '000000' ? '111111' : '000000';
    for (let i = 0; i < 5; i += 1) await request(app).post('/v1/auth/admin/login/2fa').send({ challenge, code: wrong });
    expect((await request(app).post('/v1/auth/admin/login/2fa').send({ challenge, code })).status).toBe(401);
    await runAsSystem('unlock', () =>
      prisma.adminStaff.update({ where: { id: f.staff.id }, data: { lockedUntil: null, failedLoginCount: 0 } }),
    );
  });

  it('throttles resends and never reveals the code when resending', async () => {
    await runAsSystem('age codes', () =>
      prisma.oneTimeCode.updateMany({ where: { subjectId: f.staff.id }, data: { createdAt: new Date(Date.now() - 3_600_000) } }),
    );
    const { challenge } = (await adminLogin()).body;
    const again = await request(app).post('/v1/auth/login/2fa/resend').send({ challenge });
    expect(again.status).toBe(200);
    expect(again.body.data.sent).toBe(false);
    expect(again.body.data.retryAfterSeconds).toBeGreaterThan(0);
    expect(JSON.stringify(again.body)).not.toMatch(/"\d{6}"/);
  });

  it('does not accept a staff challenge at the workspace endpoint', async () => {
    await runAsSystem('age codes', () =>
      prisma.oneTimeCode.updateMany({ where: { subjectId: f.staff.id }, data: { createdAt: new Date(Date.now() - 3_600_000) } }),
    );
    sentMailbox.length = 0;
    const { challenge } = (await adminLogin()).body;
    const code = lastEmailedCode(staffEmail);
    expect((await request(app).post('/v1/auth/login/2fa').send({ challenge, code })).status).toBe(401);
    __setAdminMfaRequiredForTests(null);
  });
});

describe('two-step sign-in for workspace people', () => {
  let token;
  afterEach(() =>
    runAsSystem('age codes', () =>
      prisma.oneTimeCode.updateMany({ where: { subjectId: f.memberA.id }, data: { createdAt: new Date(Date.now() - 3_600_000) } }),
    ),
  );

  it('cannot be switched on without the password and an emailed code', async () => {
    token = (await memberLogin()).body.accessToken;
    const noCode = await request(app).post('/v1/auth/2fa/email').set(bearer(token)).send({ enabled: true, password: PASSWORD, emailCode: '123456' });
    expect(noCode.status).toBe(422);
  });

  it('switches emailed codes on, then asks for one at sign-in', async () => {
    sentMailbox.length = 0;
    const ask = await request(app).post('/v1/auth/2fa/email-code').set(bearer(token)).send({ purpose: 'mfa.enable' });
    expect(ask.status).toBe(200);
    const emailCode = lastEmailedCode(memberEmail);
    const on = await request(app).post('/v1/auth/2fa/email').set(bearer(token)).send({ enabled: true, password: PASSWORD, emailCode });
    expect(on.status).toBe(200);
    expect(on.body.data.method).toBe('email');

    sentMailbox.length = 0;
    const first = await memberLogin();
    expect(first.body).toMatchObject({ requiresTwoFactor: true, method: 'email' });
    const code = lastEmailedCode(memberEmail);
    const done = await request(app).post('/v1/auth/login/2fa').send({ challenge: first.body.challenge, code });
    expect(done.status).toBe(200);
    expect(done.body.tenant.id).toBe(f.tenantA.id);
    token = done.body.accessToken;
  });

  it('cannot be switched off with only a stolen session', async () => {
    const off = await request(app).post('/v1/auth/2fa/email').set(bearer(token)).send({ enabled: false, password: 'wrong-password-x', emailCode: '123456' });
    expect(off.status).toBe(422);
    const row = await runAsSystem('read', () => prisma.tenantUser.findUnique({ where: { id: f.memberA.id } }));
    expect(row.mfaEmailEnabledAt).not.toBeNull();
    await runAsSystem('reset', () => prisma.tenantUser.update({ where: { id: f.memberA.id }, data: { mfaEmailEnabledAt: null } }));
  });

  it('a code sent for one purpose does not work for another', async () => {
    sentMailbox.length = 0;
    await request(app).post('/v1/auth/2fa/email-code').set(bearer(token)).send({ purpose: 'mfa.disable' });
    const disableCode = lastEmailedCode(memberEmail);
    const on = await request(app).post('/v1/auth/2fa/email').set(bearer(token)).send({ enabled: true, password: PASSWORD, emailCode: disableCode });
    expect(on.status).toBe(422);
  });
});

describe('step-up codes belong to the session that asked', () => {
  it('refuses a code requested from another signed-in device', async () => {
    const deviceA = (await request(app).post('/v1/auth/login').send({ email: soloEmail, password: PASSWORD })).body.accessToken;
    const deviceB = (await request(app).post('/v1/auth/login').send({ email: soloEmail, password: PASSWORD })).body.accessToken;
    sentMailbox.length = 0;
    await request(app).post('/v1/auth/2fa/email-code').set(bearer(deviceA)).send({ purpose: 'mfa.enable' });
    const code = lastEmailedCode(soloEmail);
    const fromB = await request(app).post('/v1/auth/2fa/email').set(bearer(deviceB)).send({ enabled: true, password: PASSWORD, emailCode: code });
    expect(fromB.status).toBe(422);
    await runAsSystem('age codes', () =>
      prisma.oneTimeCode.updateMany({ where: { subjectId: f.solo.id }, data: { createdAt: new Date(Date.now() - 3_600_000) } }),
    );
  });
});

describe('viewing a workspace as its owner is read-only', () => {
  it('refuses every write, including signing the owner out, but allows reads', async () => {
    const admin = (await adminLogin()).body.accessToken;
    const view = await request(app)
      .post(`/v1/admin/tenants/${f.tenantA.id}/impersonate`)
      .set(bearer(admin))
      .send({ reason: 'Security regression test' });
    expect(view.status).toBe(200);
    const token = view.body.accessToken;
    expect((await request(app).get('/v1/auth/me').set(bearer(token))).status).toBe(200);
    for (const [path, body] of [
      ['/v1/billing/subscription/cancel', { reason: 'other' }],
      ['/v1/webhooks', { url: 'https://hooks.example.com/x', events: ['report.completed'] }],
      ['/v1/auth/logout-all', {}],
    ]) {
      const res = await request(app).post(path).set(bearer(token)).send(body);
      expect(res.status, path).toBe(403);
    }
  });
});

describe('a reset link works once, even when raced', () => {
  it('lets exactly one of two simultaneous submissions through', async () => {
    sentMailbox.length = 0;
    await request(app).post('/v1/auth/forgot-password').send({ email: soloEmail });
    const token = decodeURIComponent(/token=([^"&\s]+)/.exec(sentMailbox.at(-1)?.html ?? '')?.[1]);
    const [a, b] = await Promise.all([
      request(app).post('/v1/auth/reset-password').send({ token, password: PASSWORD }),
      request(app).post('/v1/auth/reset-password').send({ token, password: 'attacker-chosen-password-1' }),
    ]);
    expect([a.status, b.status].sort()).toEqual([200, 422]);
    expect((await request(app).post('/v1/auth/reset-password').send({ token, password: PASSWORD })).status).toBe(422);
  });
});

describe('stored files belong to their workspace', () => {
  it('lets a workspace read only its own keys', () => {
    const a = { kind: 'user', realm: 'TENANT_USER', tenantId: 'aaa' };
    expect(mayReadKey(a, 'tenants/aaa/sources/x')).toBe(true);
    expect(mayReadKey(a, 'tenants/bbb/sources/x')).toBe(false);
    expect(mayReadKey(a, 'reports/bbb/r.csv')).toBe(false);
    expect(mayReadKey(a, 'contracts/c/v1.pdf')).toBe(false);
    expect(mayReadKey(a, 'tenants/aaa/../bbb/x')).toBe(false);
    expect(mayReadKey({ kind: 'api_key', tenantId: 'aaa' }, 'tenants/bbb/x')).toBe(false);
    expect(mayReadKey({ kind: 'user', realm: 'ADMIN_STAFF' }, 'tenants/bbb/x')).toBe(false);
    expect(mayReadKey({ kind: 'user', realm: 'ADMIN_STAFF' }, 'tenants/bbb/x', { staffMayReadCustomers: true })).toBe(true);
  });

  it('answers another workspace’s file with a 404 over HTTP', async () => {
    const { accessToken } = (await memberLogin()).body;
    const res = await request(app).get(`/v1/files/tenants/${f.tenantB.id}/sources/anything`).set(bearer(accessToken));
    expect(res.status).toBe(404);
  });
});

describe('server-side request forgery', () => {
  it('refuses every spelling of a private address for a webhook', () => {
    for (const url of [
      'http://[::1]/x',
      'http://[::ffff:127.0.0.1]/x',
      'http://0.0.0.0/x',
      'http://2130706433/x',
      'http://0x7f.1/x',
      'http://100.64.0.1/x',
      'http://169.254.169.254/latest/meta-data/',
      'http://metadata.google.internal/',
      'http://foo.localhost/',
      'http://[::ffff:0.0.0.0]:6379/',
      'http://[::ffff:0:7f00:1]/',
      'http://[64:ff9b::a00:1]/',
      'http://[2002:7f00:1::]/',
      'http://[fec0::1]/',
      'http://user:pass@hooks.example.com/',
    ]) {
      expect(() => assertDeliverableUrl(url), url).toThrow();
    }
    expect(() => assertDeliverableUrl('https://hooks.example.com/ok')).not.toThrow();
  });

  it('refuses a customer database or mail host on a private network', async () => {
    await expect(assertPublicHost('localhost')).rejects.toThrow(/private network/);
    await expect(assertPublicHost('10.0.0.5')).rejects.toThrow(/private network/);
    await expect(assertPublicHost('169.254.169.254')).rejects.toThrow(/private network/);
    await expect(assertPublicHost('::ffff:0.0.0.0')).rejects.toThrow(/private network/);
  });

  it('judges a NAT64 address by the IPv4 address inside it', () => {
    // What DNS answers for an ordinary public site on an IPv6-only network.
    expect(classifyAddress('64:ff9b::808:808')).toBeNull();
    for (const inside of ['a00:1', '7f00:1', 'a9fe:a9fe', 'c0a8:101', '0:0']) {
      expect(classifyAddress(`64:ff9b::${inside}`), inside).not.toBeNull();
    }
    // The local-use prefix is never trusted, whatever is embedded.
    expect(classifyAddress('64:ff9b:1::808:808')).not.toBeNull();
  });

  it('blocks a private address at connect time (DNS rebinding)', async () => {
    // A literal private address bypasses DNS entirely; the lookup still sees it.
    await expect(fetch('http://localhost:1/', { dispatcher: publicDispatcher() })).rejects.toThrow();
  });
});

describe('uploads are what they say they are', () => {
  it('checks magic numbers', () => {
    expect(contentMatchesType('PDF', Buffer.from('%PDF-1.7 ...'))).toBe(true);
    expect(contentMatchesType('PDF', Buffer.from('<html><script>alert(1)</script>'))).toBe(false);
    expect(contentMatchesType('DOCX', Buffer.from('MZ\x90\x00 executable'))).toBe(false);
    expect(contentMatchesType('IMAGE', Buffer.from('<svg onload=alert(1)>'))).toBe(false);
    expect(contentMatchesType('IMAGE', Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0]))).toBe(true);
    expect(contentMatchesType('RAW_TEXT', Buffer.from('hello world'))).toBe(true);
    expect(contentMatchesType('RAW_TEXT', Buffer.from([0x68, 0x00, 0x69]))).toBe(false);
    expect(contentMatchesType('CSV', Buffer.from([0xff, 0xfe, 0xfd]))).toBe(false);
  });
});

describe('stored XSS through the public lead form', () => {
  it('refuses a javascript: website and normalises a bare domain', () => {
    const base = { companyName: 'A', contactName: 'B', email: 'a@b.co' };
    expect(publicLeadSchema.safeParse({ ...base, website: 'javascript:alert(document.cookie)' }).success).toBe(false);
    expect(publicLeadSchema.safeParse({ ...base, website: 'data:text/html,<script>' }).success).toBe(false);
    expect(publicLeadSchema.parse({ ...base, website: 'acme.com' }).website).toBe('https://acme.com/');
  });
});

describe('response headers', () => {
  it('serves every API response with a sandboxing CSP and no indexing', async () => {
    const res = await request(app).get('/v1/health');
    expect(res.headers['content-security-policy']).toContain("default-src 'none'");
    expect(res.headers['content-security-policy']).toContain('sandbox');
    expect(res.headers['x-robots-tag']).toContain('noindex');
    expect(res.headers['x-content-type-options']).toBe('nosniff');
  });
});

describe('the bot guard', () => {
  afterAll(() => __setBotGuardForTests(null));

  it('asks a scripted client for proof of work, and accepts a solved puzzle once', async () => {
    __setBotGuardForTests(true);
    const first = await request(app)
      .post('/v1/auth/forgot-password')
      .set('User-Agent', 'curl/8.0')
      .send({ email: `nobody-${suffix}@test.dev` });
    expect(first.status).toBe(428);
    expect(first.body.error.code).toBe('BOT_CHALLENGE');
    const { challenge, difficulty } = first.body.error.details;

    let answer = 0;
    while (leadingZeroBits(createHash('sha256').update(`${challenge}:${answer}`).digest()) < difficulty) answer += 1;
    const proof = `${challenge}:${answer}`;

    const solved = await request(app)
      .post('/v1/auth/forgot-password')
      .set('User-Agent', 'curl/8.0')
      .set('X-Bot-Proof', proof)
      .send({ email: `nobody-${suffix}@test.dev` });
    expect(solved.status).toBe(200);

    const replayed = await request(app)
      .post('/v1/auth/forgot-password')
      .set('User-Agent', 'curl/8.0')
      .set('X-Bot-Proof', proof)
      .send({ email: `nobody-${suffix}@test.dev` });
    expect(replayed.status).toBe(428);
  });

  it('refuses a puzzle with its difficulty edited down', async () => {
    const first = await request(app).post('/v1/auth/forgot-password').set('User-Agent', 'python-requests/2').send({ email: 'x@y.co' });
    const [payload, signature] = first.body.error.details.challenge.split('.');
    const claims = JSON.parse(Buffer.from(payload, 'base64url').toString());
    const easier = `${Buffer.from(JSON.stringify({ ...claims, d: 1 })).toString('base64url')}.${signature}`;
    const res = await request(app).post('/v1/auth/forgot-password').set('User-Agent', 'python-requests/2').set('X-Bot-Proof', `${easier}:1`).send({ email: 'x@y.co' });
    expect(res.status).toBe(428);
  });
});

describe('production refuses weak secrets', () => {
  it('flags placeholders, low variety, reuse and MFA switched off', () => {
    expect(weakSecret('changeme-changeme-changeme-changeme', 32)).toMatch(/placeholder|variety/);
    expect(weakSecret('a'.repeat(48), 32)).toMatch(/variety/);
    expect(weakSecret('Zq8!rT2#pL9@wX4$mN7&bV1*cK6^hJ3%', 32)).toBeNull();
    const strong = 'Zq8!rT2#pL9@wX4$mN7&bV1*cK6^hJ3%';
    const problems = productionProblems({
      NODE_ENV: 'production',
      TRUST_PROXY: true,
      CORS_ORIGINS: ['https://app.example.org'],
      FIELD_ENCRYPTION_KEY: 'Yt5^uI8&oP1!aS4@dF7#gH0$jK3%lZ6*',
      JWT_ACCESS_SECRET: strong,
      JWT_REFRESH_SECRET: 'Mn3$bV6^cX9&zA2!sD5@fG8#hJ1%kL4*',
      API_KEY_PEPPER: strong,
      ADMIN_MFA_REQUIRED: false,
    });
    expect(problems.join('\n')).toMatch(/must all be different/);
    expect(problems.join('\n')).toMatch(/ADMIN_MFA_REQUIRED/);
  });
});
