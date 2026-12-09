import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createApp } from '../../src/app.js';
import { hashPassword } from '../../src/lib/crypto.js';
import { sentMailbox } from '../../src/lib/mailer.js';
import { prisma } from '../../src/lib/prisma.js';
import { runAsSystem } from '../../src/lib/tenant-scope.js';

/**
 * Phase 2, module 2.11 — auth integration tests across both realms.
 *
 * Written against the real database and the real Express app: the thing being
 * tested is the whole chain (route → validation → service → Prisma → token),
 * because that is where auth bugs live. A mocked service would prove only that
 * the mock behaves.
 */

const app = createApp();
const suffix = Date.now();
const PASSWORD = 'correct-horse-battery-staple';

let adminEmail;
let tenantEmail;
let tenant;
let adminStaff;
let tenantUser;

/** Cookies come back as an array; pull one out by name. */
function cookieValue(res, name) {
  const jar = res.headers['set-cookie'] ?? [];
  const found = jar.find((c) => c.startsWith(`${name}=`));
  return found ? found.split(';')[0].slice(name.length + 1) : null;
}

beforeAll(async () => {
  const passwordHash = await hashPassword(PASSWORD);
  adminEmail = `admin-${suffix}@test.dev`;
  tenantEmail = `owner-${suffix}@test.dev`;

  await runAsSystem('auth test fixtures', async () => {
    adminStaff = await prisma.adminStaff.create({
      data: {
        email: adminEmail,
        passwordHash,
        firstName: 'Ada',
        lastName: 'Admin',
        role: 'SUPER_ADMIN',
        status: 'ACTIVE',
      },
    });

    tenant = await prisma.tenant.create({
      data: {
        slug: `auth-co-${suffix}`,
        name: 'Auth Co',
        status: 'ACTIVE',
        contactEmail: `contact-${suffix}@test.dev`,
        activatedAt: new Date(),
      },
    });

    tenantUser = await prisma.tenantUser.create({
      data: {
        tenantId: tenant.id,
        email: tenantEmail,
        passwordHash,
        firstName: 'Tara',
        lastName: 'Tenant',
        role: 'OWNER',
        status: 'ACTIVE',
      },
    });
  });
});

afterAll(async () => {
  await runAsSystem('auth test teardown', async () => {
    await prisma.tenant.deleteMany({ where: { id: tenant?.id } });
    await prisma.adminStaff.deleteMany({ where: { id: adminStaff?.id } });
  });
});

const loginAdmin = () =>
  request(app).post('/v1/auth/admin/login').send({ email: adminEmail, password: PASSWORD });

const loginTenant = () =>
  request(app).post('/v1/auth/login').send({ email: tenantEmail, password: PASSWORD });

// -----------------------------------------------------------------------------

describe('admin login', () => {
  it('issues an access token and a refresh cookie', async () => {
    const res = await loginAdmin();

    expect(res.status).toBe(200);
    expect(res.body.accessToken).toMatch(/^ey/);
    expect(res.body.realm).toBe('ADMIN_STAFF');
    expect(res.body.user).toMatchObject({ email: adminEmail, role: 'SUPER_ADMIN' });
    expect(cookieValue(res, 'refresh_token')).toBeTruthy();
  });

  it('never returns the password hash', async () => {
    const res = await loginAdmin();
    expect(JSON.stringify(res.body)).not.toContain('$argon2');
    expect(res.body.user.passwordHash).toBeUndefined();
  });

  it('keeps the refresh token out of JavaScript’s reach', async () => {
    const res = await loginAdmin();
    const raw = (res.headers['set-cookie'] ?? []).find((c) => c.startsWith('refresh_token='));

    expect(raw).toContain('HttpOnly');
    expect(raw).toContain('SameSite=Strict');
    // Scoped so it is never attached to ordinary API calls.
    expect(raw).toContain('Path=/v1/auth');
  });

  it('does not return the refresh token in the body', async () => {
    const res = await loginAdmin();
    expect(res.body.refreshToken).toBeUndefined();
  });

  it('rejects a wrong password', async () => {
    const res = await request(app)
      .post('/v1/auth/admin/login')
      .send({ email: adminEmail, password: 'wrong-password-entirely' });

    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe('UNAUTHORIZED');
  });

  it('gives an identical answer for an unknown account — no enumeration', async () => {
    const unknown = await request(app)
      .post('/v1/auth/admin/login')
      .send({ email: `nobody-${suffix}@test.dev`, password: 'wrong-password-entirely' });

    const wrongPassword = await request(app)
      .post('/v1/auth/admin/login')
      .send({ email: adminEmail, password: 'wrong-password-entirely' });

    expect(unknown.status).toBe(wrongPassword.status);
    expect(unknown.body.error.message).toBe(wrongPassword.body.error.message);
  });

  it('validates the payload server-side', async () => {
    const res = await request(app).post('/v1/auth/admin/login').send({ email: 'not-an-email' });

    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe('VALIDATION_ERROR');
  });

  it('refuses a tenant user at the admin door', async () => {
    const res = await request(app)
      .post('/v1/auth/admin/login')
      .send({ email: tenantEmail, password: PASSWORD });

    expect(res.status).toBe(401);
  });
});

describe('tenant login', () => {
  it('issues a token carrying the tenant', async () => {
    const res = await loginTenant();

    expect(res.status).toBe(200);
    expect(res.body.realm).toBe('TENANT_USER');
    expect(res.body.tenant).toMatchObject({ slug: `auth-co-${suffix}` });
  });

  it('refuses an admin at the tenant door', async () => {
    const res = await request(app).post('/v1/auth/login').send({ email: adminEmail, password: PASSWORD });

    expect(res.status).toBe(401);
  });

  it('refuses to sign in to a suspended workspace', async () => {
    await runAsSystem('suspend for test', () =>
      prisma.tenant.update({ where: { id: tenant.id }, data: { status: 'SUSPENDED' } }),
    );

    const res = await loginTenant();
    expect(res.status).toBe(403);
    expect(res.body.error.message).toMatch(/suspended/i);

    await runAsSystem('restore for test', () =>
      prisma.tenant.update({ where: { id: tenant.id }, data: { status: 'ACTIVE' } }),
    );
  });

  it('refuses a user whose own account is disabled', async () => {
    await runAsSystem('disable for test', () =>
      prisma.tenantUser.update({ where: { id: tenantUser.id }, data: { status: 'DISABLED' } }),
    );

    const res = await loginTenant();
    expect(res.status).toBe(403);

    await runAsSystem('restore for test', () =>
      prisma.tenantUser.update({ where: { id: tenantUser.id }, data: { status: 'ACTIVE' } }),
    );
  });
});

describe('token handling', () => {
  it('identifies the caller at /auth/me', async () => {
    const login = await loginTenant();
    const res = await request(app)
      .get('/v1/auth/me')
      .set('Authorization', `Bearer ${login.body.accessToken}`);

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      kind: 'user',
      realm: 'TENANT_USER',
      userId: tenantUser.id,
      tenantId: tenant.id,
    });
    expect(res.body.impersonatedBy).toBeNull();
  });

  it('rejects a request with no credential', async () => {
    const res = await request(app).get('/v1/auth/me');
    expect(res.status).toBe(401);
  });

  it('rejects a token signed with the wrong key', async () => {
    // Valid structure, forged signature — the classic "alg confusion" probe.
    const forged =
      'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.' +
      'eyJzdWIiOiJhdHRhY2tlciIsInJlYWxtIjoiQURNSU5fU1RBRkYiLCJyb2xlIjoiU1VQRVJfQURNSU4ifQ.' +
      'not-a-real-signature';

    const res = await request(app).get('/v1/auth/me').set('Authorization', `Bearer ${forged}`);
    expect(res.status).toBe(401);
  });

  it('rejects a tampered payload', async () => {
    const login = await loginTenant();
    const [header, , signature] = login.body.accessToken.split('.');
    const forgedPayload = Buffer.from(
      JSON.stringify({ sub: tenantUser.id, realm: 'ADMIN_STAFF', role: 'SUPER_ADMIN' }),
    ).toString('base64url');

    const res = await request(app)
      .get('/v1/auth/me')
      .set('Authorization', `Bearer ${header}.${forgedPayload}.${signature}`);

    expect(res.status).toBe(401);
  });
});

describe('refresh rotation', () => {
  it('exchanges the cookie for a new access token and a new refresh token', async () => {
    const login = await loginAdmin();
    const first = cookieValue(login, 'refresh_token');

    const res = await request(app).post('/v1/auth/refresh').set('Cookie', `refresh_token=${first}`);

    expect(res.status).toBe(200);
    expect(res.body.accessToken).toMatch(/^ey/);

    const second = cookieValue(res, 'refresh_token');
    expect(second).toBeTruthy();
    expect(second).not.toBe(first);
  });

  it('detects reuse of an already-rotated token and kills the session', async () => {
    const login = await loginAdmin();
    const original = cookieValue(login, 'refresh_token');

    // Legitimate rotation.
    const rotated = await request(app).post('/v1/auth/refresh').set('Cookie', `refresh_token=${original}`);
    const current = cookieValue(rotated, 'refresh_token');
    expect(rotated.status).toBe(200);

    // An attacker replays the token they captured before the rotation.
    const replay = await request(app).post('/v1/auth/refresh').set('Cookie', `refresh_token=${original}`);
    expect(replay.status).toBe(401);

    // …and the legitimate holder is signed out too, because the session is
    // now known to be compromised. This is the point of reuse detection.
    const afterBreach = await request(app).post('/v1/auth/refresh').set('Cookie', `refresh_token=${current}`);
    expect(afterBreach.status).toBe(401);
  });

  it('rejects a refresh token for a session that was signed out', async () => {
    const login = await loginTenant();
    const token = cookieValue(login, 'refresh_token');

    await request(app).post('/v1/auth/logout').set('Authorization', `Bearer ${login.body.accessToken}`);

    const res = await request(app).post('/v1/auth/refresh').set('Cookie', `refresh_token=${token}`);
    expect(res.status).toBe(401);
  });

  it('rejects a garbage refresh token', async () => {
    const res = await request(app).post('/v1/auth/refresh').set('Cookie', 'refresh_token=nonsense.token');

    expect(res.status).toBe(401);
  });

  it('stops renewing once the account is deactivated', async () => {
    const login = await loginTenant();
    const token = cookieValue(login, 'refresh_token');

    await runAsSystem('disable for test', () =>
      prisma.tenantUser.update({ where: { id: tenantUser.id }, data: { status: 'DISABLED' } }),
    );

    const res = await request(app).post('/v1/auth/refresh').set('Cookie', `refresh_token=${token}`);
    expect(res.status).toBe(403);

    await runAsSystem('restore for test', () =>
      prisma.tenantUser.update({ where: { id: tenantUser.id }, data: { status: 'ACTIVE' } }),
    );
  });
});

describe('sessions', () => {
  it('lists the caller’s own sessions and marks the current one', async () => {
    const login = await loginTenant();
    const res = await request(app)
      .get('/v1/auth/sessions')
      .set('Authorization', `Bearer ${login.body.accessToken}`);

    expect(res.status).toBe(200);
    expect(res.body.data.length).toBeGreaterThan(0);
    expect(res.body.data.some((s) => s.current)).toBe(true);
  });

  it('never exposes a stored refresh token hash', async () => {
    const login = await loginTenant();
    const res = await request(app)
      .get('/v1/auth/sessions')
      .set('Authorization', `Bearer ${login.body.accessToken}`);

    expect(JSON.stringify(res.body)).not.toContain('refreshTokenHash');
  });

  it('refuses to revoke somebody else’s session', async () => {
    const admin = await loginAdmin();
    const tenantLogin = await loginTenant();

    const tenantSessions = await request(app)
      .get('/v1/auth/sessions')
      .set('Authorization', `Bearer ${tenantLogin.body.accessToken}`);
    const victimSessionId = tenantSessions.body.data[0].id;

    const res = await request(app)
      .delete(`/v1/auth/sessions/${victimSessionId}`)
      .set('Authorization', `Bearer ${admin.body.accessToken}`);

    expect(res.status).toBe(404);
  });

  it('signs out everywhere', async () => {
    const first = await loginTenant();
    await loginTenant();

    const res = await request(app)
      .post('/v1/auth/logout-all')
      .set('Authorization', `Bearer ${first.body.accessToken}`);

    expect(res.status).toBe(200);
    expect(res.body.revokedSessions).toBeGreaterThanOrEqual(2);
  });
});

describe('password reset', () => {
  it('answers identically for a known and an unknown address', async () => {
    const known = await request(app).post('/v1/auth/forgot-password').send({ email: tenantEmail });
    const unknown = await request(app)
      .post('/v1/auth/forgot-password')
      .send({ email: `ghost-${suffix}@test.dev` });

    expect(known.status).toBe(200);
    expect(unknown.status).toBe(200);
    expect(known.body).toEqual(unknown.body);
  });

  it('emails a working link, and the link works exactly once', async () => {
    sentMailbox.length = 0;
    await request(app).post('/v1/auth/forgot-password').send({ email: tenantEmail });

    expect(sentMailbox).toHaveLength(1);
    const token = /token=([^"&\s]+)/.exec(sentMailbox[0].html)?.[1];
    expect(token).toBeTruthy();

    const newPassword = 'a-brand-new-passphrase-9';
    const first = await request(app)
      .post('/v1/auth/reset-password')
      .send({ token: decodeURIComponent(token), password: newPassword });
    expect(first.status).toBe(200);

    const second = await request(app)
      .post('/v1/auth/reset-password')
      .send({ token: decodeURIComponent(token), password: 'yet-another-passphrase' });
    expect(second.status).toBe(422);

    // The new password works…
    const relogin = await request(app)
      .post('/v1/auth/login')
      .send({ email: tenantEmail, password: newPassword });
    expect(relogin.status).toBe(200);

    // …and the old one does not.
    const stale = await loginTenant();
    expect(stale.status).toBe(401);

    // Put the fixture back for any test that runs after this one.
    await runAsSystem('restore password', async () =>
      prisma.tenantUser.update({
        where: { id: tenantUser.id },
        data: { passwordHash: await hashPassword(PASSWORD) },
      }),
    );
  });

  it('enforces a minimum password length', async () => {
    const res = await request(app)
      .post('/v1/auth/reset-password')
      .send({ token: 'x'.repeat(40), password: 'short' });

    expect(res.status).toBe(422);
  });

  /*
   * Phase 36. A reset used to set the account ACTIVE whatever it was, so a
   * disabled staff member could request one and switch themselves back on.
   */
  it('sends a disabled account no link, and the same answer as any other', async () => {
    await runAsSystem('disable', () =>
      prisma.adminStaff.update({ where: { id: adminStaff.id }, data: { status: 'DISABLED' } }),
    );
    try {
      sentMailbox.length = 0;
      const res = await request(app).post('/v1/auth/admin/forgot-password').send({ email: adminEmail });
      expect(res.status).toBe(200);
      expect(res.body.message).toMatch(/If that address has an account/);
      expect(sentMailbox).toHaveLength(0);
    } finally {
      await runAsSystem('re-enable', () =>
        prisma.adminStaff.update({ where: { id: adminStaff.id }, data: { status: 'ACTIVE' } }),
      );
    }
  });

  it('will not spend a link issued before the account was disabled', async () => {
    sentMailbox.length = 0;
    await request(app).post('/v1/auth/admin/forgot-password').send({ email: adminEmail });
    const token = decodeURIComponent(/token=([^"&\s]+)/.exec(sentMailbox[0].html)?.[1] ?? '');
    expect(token).toBeTruthy();

    await runAsSystem('disable', () =>
      prisma.adminStaff.update({ where: { id: adminStaff.id }, data: { status: 'DISABLED' } }),
    );
    try {
      const res = await request(app)
        .post('/v1/auth/reset-password')
        .send({ token, password: 'trying-to-get-back-in-1' });
      expect(res.status).toBe(422);

      const after = await runAsSystem('read', () =>
        prisma.adminStaff.findUnique({ where: { id: adminStaff.id }, select: { status: true } }),
      );
      expect(after.status).toBe('DISABLED');
    } finally {
      await runAsSystem('re-enable', () =>
        prisma.adminStaff.update({ where: { id: adminStaff.id }, data: { status: 'ACTIVE' } }),
      );
    }
  });

  it('rejects an unknown reset token', async () => {
    const res = await request(app)
      .post('/v1/auth/reset-password')
      .send({ token: 'z'.repeat(40), password: 'a-perfectly-fine-passphrase' });

    expect(res.status).toBe(422);
  });
});
