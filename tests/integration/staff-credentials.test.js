/* eslint-disable require-atomic-updates -- fixtures are built once, in order, in beforeAll. */
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { env } from '../../src/config/env.js';
import { hashPassword } from '../../src/lib/crypto.js';
import { prisma } from '../../src/lib/prisma.js';
import { runAsSystem } from '../../src/lib/tenant-scope.js';

/**
 * Phase 40.3 — staff accounts with a Login ID and a temporary password.
 *
 * 1. A Super Admin creates an account with a Login ID; the temporary password
 *    is shown once. It signs in, but opens nothing until it is changed.
 * 2. Sign-in takes the Login ID or the email.
 * 3. Wrong passwords lock the account; an admin can unlock it, and a reset
 *    unlocks, signs out everywhere, and forces a change again.
 * 4. Admins see and end another person's sessions.
 * 5. Nobody resets or signs out somebody with more access than them, and
 *    nobody does it to themselves here.
 */

const { createApp } = await import('../../src/app.js');
const { syncAdminCatalogue } = await import('../../src/services/admin-access.service.js');

const app = createApp();
const suffix = String(Date.now()).slice(-9);
const PASSWORD = 'correct-horse-battery-staple';
const NEW_PASSWORD = 'a-much-better-passphrase-2026';
const base = '/v1/admin/console/staff';
const tokens = {};
const staff = {};
const createdIds = [];
const roleIds = [];

const email = (who) => `cred-${who}-${suffix}@test.dev`;
const loginId = (who) => `cred.${who}.${suffix}`;

const as = (who) => {
  const auth = (r) => r.set('Authorization', `Bearer ${tokens[who] ?? who}`);
  return {
    get: (path) => auth(request(app).get(path)),
    post: (path) => auth(request(app).post(path)),
    patch: (path) => auth(request(app).patch(path)),
    delete: (path) => auth(request(app).delete(path)),
  };
};

const signIn = (login, password, userAgent = 'vitest') =>
  request(app).post('/v1/auth/admin/login').set('User-Agent', userAgent).send({ login, password });

beforeAll(async () => {
  await syncAdminCatalogue();
  const passwordHash = await hashPassword(PASSWORD);
  await runAsSystem('credential fixtures', async () => {
    for (const [who, role] of [
      ['root', 'SUPER_ADMIN'],
      ['peer', 'SUPER_ADMIN'],
      ['helper', 'SUPPORT_AGENT'],
    ]) {
      staff[who] = await prisma.adminStaff.create({
        data: { email: email(who), passwordHash, firstName: who, lastName: 'Test', role, status: 'ACTIVE' },
      });
    }
  });
  for (const who of Object.keys(staff)) {
    const res = await signIn(email(who), PASSWORD);
    expect(res.status).toBe(200);
    tokens[who] = res.body.accessToken;
  }
}, 60_000);

afterAll(async () => {
  await runAsSystem('credential teardown', async () => {
    const ids = [...Object.values(staff).map((s) => s.id), ...createdIds];
    await prisma.session.deleteMany({ where: { adminStaffId: { in: ids } } });
    await prisma.auditLog.deleteMany({
      where: { OR: [{ actorId: { in: ids } }, { entityId: { in: ids } }] },
    });
    await prisma.passwordResetToken.deleteMany({ where: { adminStaffId: { in: ids } } });
    await prisma.adminStaff.deleteMany({ where: { id: { in: ids } } });
    await prisma.role.deleteMany({ where: { id: { in: roleIds } } });
  });
});

describe('an account made with a Login ID and a temporary password', () => {
  let created;
  let temporary;

  it('is active at once, and the password is shown once and never stored', async () => {
    const res = await as('root')
      .post(base)
      .send({
        email: email('new'),
        firstName: 'New',
        lastName: 'Hire',
        role: 'SALES',
        setup: 'password',
        loginId: loginId('NEW').toUpperCase(),
      });
    expect(res.status).toBe(201);
    expect(res.headers['cache-control']).toBe('no-store');
    created = res.body.data;
    createdIds.push(created.id);
    temporary = created.temporaryPassword;
    expect(created).toMatchObject({ status: 'ACTIVE', loginId: loginId('new'), mustChangePassword: true });
    expect(temporary).toMatch(/^[A-Za-z2-9]{4}(-[A-Za-z2-9]{4}){3}$/);

    const list = await as('root').get(base);
    const row = list.body.data.find((s) => s.id === created.id);
    expect(row.temporaryPassword).toBeUndefined();
    expect(row.passwordHash).toBeUndefined();
  });

  it('makes a Login ID from the name when none is given (40.8), and refuses one already taken', async () => {
    const body = { email: email('x'), firstName: 'X', lastName: 'Y', role: 'SALES', setup: 'password' };
    const made = await as('root')
      .post(base)
      .send({ ...body, email: email('auto'), firstName: 'Auto', lastName: `Made${suffix}` });
    expect(made.status).toBe(201);
    expect(made.body.data.loginId).toBe(`auto.made${suffix}`);
    staff.auto = made.body.data;
    const again = await as('root')
      .post(base)
      .send({ ...body, email: email('auto2'), firstName: 'Auto', lastName: `Made${suffix}` });
    expect(again.body.data.loginId).toBe(`auto.made${suffix}2`);
    staff.auto2 = again.body.data;
    const taken = await as('root')
      .post(base)
      .send({ ...body, loginId: loginId('new') });
    expect(taken.status).toBe(409);
    expect(
      (
        await as('root')
          .post(base)
          .send({ ...body, loginId: 'has@sign' })
      ).status,
    ).toBe(422);
  });

  it('signs in with the Login ID, but opens nothing until the password is changed', async () => {
    const res = await signIn(loginId('new'), temporary);
    expect(res.status).toBe(200);
    expect(res.body.user.mustChangePassword).toBe(true);
    tokens.new = res.body.accessToken;

    const blocked = await as('new').get('/v1/admin/leads');
    expect(blocked.status).toBe(403);
    expect(blocked.body.error.code).toBe('PASSWORD_CHANGE_REQUIRED');

    const me = await as('new').get('/v1/auth/me');
    expect(me.status).toBe(200);
    expect(me.body.mustChangePassword).toBe(true);
  });

  it('refuses a wrong current password, and the same password again', async () => {
    const wrong = await as('new')
      .post('/v1/auth/password')
      .send({ currentPassword: 'not-the-password', newPassword: NEW_PASSWORD });
    expect(wrong.status).toBe(422);
    const same = await as('new')
      .post('/v1/auth/password')
      .send({ currentPassword: temporary, newPassword: temporary });
    expect(same.status).toBe(422);
  });

  it('works fully once they choose their own password', async () => {
    const res = await as('new')
      .post('/v1/auth/password')
      .send({ currentPassword: temporary, newPassword: NEW_PASSWORD });
    expect(res.status).toBe(200);
    expect(res.body.data.user.mustChangePassword).toBe(false);
    expect((await as('new').get('/v1/admin/leads')).status).toBe(200);
    expect((await signIn(loginId('new'), temporary)).status).toBe(401);
    expect((await signIn(email('new'), NEW_PASSWORD)).status).toBe(200);
  });

  it('can have its Login ID changed', async () => {
    const res = await as('root')
      .patch(`${base}/${created.id}`)
      .send({ loginId: loginId('renamed') });
    expect(res.status).toBe(200);
    expect(res.body.data.loginId).toBe(loginId('renamed'));
    expect((await signIn(loginId('renamed'), NEW_PASSWORD)).status).toBe(200);
    expect((await signIn(loginId('new'), NEW_PASSWORD)).status).toBe(401);
  });

  describe('lockout and reset', () => {
    it('locks after too many wrong passwords, even for the right one', async () => {
      for (let i = 0; i < env.LOGIN_MAX_ATTEMPTS; i += 1) {
        // Alternate the name typed, so only the account's own counter adds up.
        await signIn(i % 2 ? email('new') : loginId('renamed'), 'wrong-password-here');
      }
      const res = await signIn(email('new'), NEW_PASSWORD);
      expect(res.status).toBe(401);
      expect(res.body.error.message).toMatch(/Too many failed sign-in attempts/);

      const row = (await as('root').get(base)).body.data.find((s) => s.id === created.id);
      expect(row.locked).toBe(true);
    });

    it('is lifted by an unlock, keeping the password', async () => {
      expect((await as('root').post(`${base}/${created.id}/unlock`)).status).toBe(200);
      expect((await signIn(email('new'), NEW_PASSWORD)).status).toBe(200);
    });

    it('a reset signs them out everywhere and forces a new password again', async () => {
      const session = await signIn(email('new'), NEW_PASSWORD);
      const res = await as('root').post(`${base}/${created.id}/reset-password`).send({});
      expect(res.status).toBe(200);
      expect(res.headers['cache-control']).toBe('no-store');
      expect(res.body.data.revokedSessions).toBeGreaterThanOrEqual(1);

      const refreshed = await request(app)
        .post('/v1/auth/refresh')
        .set('Origin', env.APP_PUBLIC_URL)
        .send({ refreshToken: session.headers['set-cookie'][0].split(';')[0].split('=')[1] });
      expect(refreshed.status).toBe(401);

      expect((await signIn(email('new'), NEW_PASSWORD)).status).toBe(401);
      const again = await signIn(email('new'), res.body.data.temporaryPassword);
      expect(again.body.user.mustChangePassword).toBe(true);
    });
  });

  describe('sessions', () => {
    it('lists where they are signed in, ends one, then all', async () => {
      const temp = (await as('root').post(`${base}/${created.id}/reset-password`).send({})).body.data
        .temporaryPassword;
      await signIn(email('new'), temp, 'Mozilla/5.0 (Windows NT 10.0) Chrome/120.0 Safari/537.36');
      await signIn(email('new'), temp, 'Mozilla/5.0 (iPhone) Safari/604.1');

      const list = await as('root').get(`${base}/${created.id}/sessions`);
      expect(list.status).toBe(200);
      expect(list.body.data.map((s) => s.device).sort()).toEqual(['Chrome on Windows', 'Safari on iOS']);

      const one = list.body.data[0].id;
      expect((await as('root').delete(`${base}/${created.id}/sessions/${one}`)).status).toBe(200);
      expect((await as('root').get(`${base}/${created.id}/sessions`)).body.data).toHaveLength(1);

      const all = await as('root').delete(`${base}/${created.id}/sessions`);
      expect(all.body.data.revokedSessions).toBe(1);
      expect((await as('root').get(`${base}/${created.id}/sessions`)).body.data).toHaveLength(0);
    });

    it('will not end a session that belongs to somebody else', async () => {
      const mine = (await as('root').get(`${base}/${staff.peer.id}/sessions`)).body.data[0].id;
      expect((await as('root').delete(`${base}/${created.id}/sessions/${mine}`)).status).toBe(404);
    });
  });
});

describe('sign-in', () => {
  it('still takes the email, in the old shape too', async () => {
    const res = await request(app)
      .post('/v1/auth/admin/login')
      .send({ email: email('helper'), password: PASSWORD });
    expect(res.status).toBe(200);
    expect(res.body.user.mustChangePassword).toBe(false);
  });

  it('says the same thing for an unknown Login ID as for a wrong password', async () => {
    const unknown = await signIn(`nobody.${suffix}`, PASSWORD);
    const wrong = await signIn(email('helper'), 'wrong-password-here');
    expect(unknown.status).toBe(401);
    expect(unknown.body.error.message).toBe(wrong.body.error.message);
  });
});

describe('who may do it', () => {
  it('needs the permission', async () => {
    const res = await as('helper').post(`${base}/${staff.peer.id}/reset-password`).send({});
    expect(res.status).toBe(403);
    expect(res.body.error.details).toEqual({ missing: ['staff:reset_password'] });
    expect((await as('helper').get(`${base}/${staff.peer.id}/sessions`)).status).toBe(403);
  });

  it('is never done to yourself here', async () => {
    expect((await as('root').post(`${base}/${staff.root.id}/reset-password`).send({})).status).toBe(403);
    expect((await as('root').delete(`${base}/${staff.root.id}/sessions`)).status).toBe(403);
  });

  it('cannot reach somebody with more access, even with the permission', async () => {
    const role = await as('root')
      .post('/v1/admin/console/roles')
      .send({
        name: `Password desk ${suffix}`,
        permissions: ['staff:read', 'staff:reset_password', 'staff:sessions'],
      });
    roleIds.push(role.body.data.id);
    await as('root').patch(`${base}/${staff.helper.id}`).send({ customRoleId: role.body.data.id });
    tokens.helper = (await signIn(email('helper'), PASSWORD)).body.accessToken;

    const res = await as('helper').post(`${base}/${staff.peer.id}/reset-password`).send({});
    expect(res.status).toBe(403);
    expect(res.body.error.details.beyond.length).toBeGreaterThan(0);
    expect((await as('helper').get(`${base}/${staff.peer.id}/sessions`)).status).toBe(403);
  });

  it('records every action in the audit log', async () => {
    const actions = await runAsSystem('read audit', () =>
      prisma.auditLog.findMany({ where: { entityId: createdIds[0] }, select: { action: true } }),
    );
    const seen = new Set(actions.map((a) => a.action));
    for (const action of [
      'staff.created',
      'auth.password.changed',
      'staff.login_id_changed',
      'staff.locked',
      'staff.unlocked',
      'staff.password_reset',
      'staff.session_revoked',
      'staff.signed_out_everywhere',
    ]) {
      expect(seen, action).toContain(action);
    }
  });
});
