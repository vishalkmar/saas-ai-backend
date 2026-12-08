import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { hashPassword } from '../../src/lib/crypto.js';
import { prisma } from '../../src/lib/prisma.js';
import { runAsSystem } from '../../src/lib/tenant-scope.js';

/**
 * Phase 40.7 — one person's exceptions to their roles.
 *
 * Three people share the Sales role and still need different access:
 *
 * 1. A permission added for one person works for that person alone.
 * 2. A permission taken from one person stops working for them, although
 *    their role grants it. A denial wins over every role.
 * 3. The person page says which permissions are exceptions; the list counts them.
 * 4. The 40.2 rules hold: not your own access, not someone above you, and
 *    nothing you do not hold yourself. A Super Admin has no exceptions.
 * 5. Exceptions stay with the person across a role change. Losing a
 *    permission signs them out; every change is audited.
 */

const { createApp } = await import('../../src/app.js');
const { syncAdminCatalogue } = await import('../../src/services/admin-access.service.js');

const app = createApp();
const suffix = String(Date.now()).slice(-9);
const PASSWORD = 'correct-horse-battery-staple';
const staffBase = '/v1/admin/console/staff';
const tokens = {};
const staff = {};
const roleIds = [];

const email = (who) => `except-${who}-${suffix}@test.dev`;
const as = (who) => {
  const auth = (r) => r.set('Authorization', `Bearer ${tokens[who]}`);
  return {
    get: (path) => auth(request(app).get(path)),
    put: (path) => auth(request(app).put(path)),
    patch: (path) => auth(request(app).patch(path)),
    post: (path) => auth(request(app).post(path)),
  };
};
async function signIn(who) {
  const res = await request(app)
    .post('/v1/auth/admin/login')
    .send({ login: email(who), password: PASSWORD });
  expect(res.status).toBe(200);
  tokens[who] = res.body.accessToken;
  return res;
}
const setFor = (actor, who, body) => as(actor).put(`${staffBase}/${staff[who].id}/permissions`).send(body);

beforeAll(async () => {
  await syncAdminCatalogue();
  const passwordHash = await hashPassword(PASSWORD);
  await runAsSystem('permission exception fixtures', async () => {
    for (const [who, role] of [
      ['root', 'SUPER_ADMIN'],
      ['root2', 'SUPER_ADMIN'],
      ['amit', 'SALES'],
      ['bina', 'SALES'],
      ['chetan', 'SALES'],
      ['delegate', 'SUPPORT_AGENT'],
    ]) {
      staff[who] = await prisma.adminStaff.create({
        data: { email: email(who), passwordHash, firstName: who, lastName: 'Test', role, status: 'ACTIVE' },
      });
    }
  });
  await signIn('root');
  // A delegate who may manage staff, but holds little else.
  const role = await as('root')
    .post('/v1/admin/console/roles')
    .send({ name: `Staff helper ${suffix}`, permissions: ['staff:read', 'staff:update', 'leads:read'] });
  expect(role.status).toBe(201);
  roleIds.push(role.body.data.id);
  expect(
    (
      await as('root')
        .patch(`${staffBase}/${staff.delegate.id}`)
        .send({ roles: [role.body.data.id] })
    ).status,
  ).toBe(200);
  for (const who of ['amit', 'bina', 'chetan', 'delegate']) await signIn(who);
}, 60_000);

afterAll(async () => {
  await runAsSystem('permission exception teardown', async () => {
    const ids = Object.values(staff).map((s) => s.id);
    await prisma.session.deleteMany({ where: { adminStaffId: { in: ids } } });
    await prisma.auditLog.deleteMany({
      where: { OR: [{ actorId: { in: ids } }, { entityId: { in: [...ids, ...roleIds] } }] },
    });
    await prisma.adminStaff.deleteMany({ where: { id: { in: ids } } });
    await prisma.role.deleteMany({ where: { id: { in: roleIds } } });
  });
});

describe('three people in Sales, three different sets of access', () => {
  it('adds a permission for one person alone', async () => {
    const res = await setFor('root', 'amit', { allow: ['usage:read'], deny: [] });
    expect(res.status).toBe(200);
    expect(res.body.data.exceptions).toBe(1);
    expect(res.body.data.revokedSessions).toBe(0); // gaining needs no sign-out

    expect((await as('amit').get('/v1/admin/usage')).status).toBe(200);
    expect((await as('chetan').get('/v1/admin/usage')).status).toBe(403);
  });

  it('takes a permission from one person although Sales grants it, and signs them out', async () => {
    const res = await setFor('root', 'bina', { allow: [], deny: ['leads:delete', 'leads:read'] });
    expect(res.status).toBe(200);
    expect(res.body.data.revokedSessions).toBeGreaterThan(0);

    await signIn('bina');
    expect((await as('bina').get('/v1/admin/leads')).status).toBe(403);
    expect((await as('chetan').get('/v1/admin/leads')).status).toBe(200);

    const me = await as('bina').get('/v1/auth/me');
    expect(me.body.permissions).not.toContain('leads:read');
    expect(me.body.permissions).toContain('contracts:read'); // the rest of Sales stays
  });

  it('shows which permissions are exceptions, and why each one is held', async () => {
    const amit = (await as('root').get(`${staffBase}/${staff.amit.id}`)).body.data;
    expect(amit.access.overrides).toEqual({ allow: ['usage:read'], deny: [] });
    const usage = amit.access.resources.find((r) => r.key === 'usage').actions[0];
    expect(usage).toMatchObject({ permission: 'usage:read', granted: true, override: 'ALLOW', via: [] });
    expect(amit.access.permissions.find((p) => p.permission === 'usage:read').via).toEqual([
      'Added for this person',
    ]);

    const bina = (await as('root').get(`${staffBase}/${staff.bina.id}`)).body.data;
    const read = bina.access.resources
      .find((r) => r.key === 'leads')
      .actions.find((a) => a.permission === 'leads:read');
    expect(read).toMatchObject({ granted: false, override: 'DENY', via: ['Sales'] });
    expect(bina.access.permissions.map((p) => p.permission)).not.toContain('leads:read');

    const list = (await as('root').get(staffBase)).body.data;
    const count = (who) => list.find((s) => s.id === staff[who].id).exceptions;
    expect([count('amit'), count('bina'), count('chetan')]).toEqual([1, 2, 0]);
  });

  it('replaces the whole set each time; an empty set puts them back to their roles', async () => {
    expect((await setFor('root', 'bina', { allow: [], deny: [] })).status).toBe(200);
    await signIn('bina');
    expect((await as('bina').get('/v1/admin/leads')).status).toBe(200);
  });

  it('keeps the exceptions across a role change', async () => {
    const res = await as('root')
      .patch(`${staffBase}/${staff.amit.id}`)
      .send({ roles: ['support_agent'] });
    expect(res.status).toBe(200);
    await signIn('amit');
    expect((await as('amit').get('/v1/admin/usage')).status).toBe(200);
    expect((await as('amit').get('/v1/admin/tickets')).status).toBe(200); // Support
  });

  it('audits every change with what was gained and lost', async () => {
    const rows = await runAsSystem('read audit', () =>
      prisma.auditLog.findMany({
        where: { action: 'staff.permissions_changed', entityId: staff.bina.id },
        orderBy: { createdAt: 'asc' },
      }),
    );
    expect(rows).toHaveLength(2);
    expect(rows[0].after).toMatchObject({
      deny: ['leads:delete', 'leads:read'],
      lost: ['leads:delete', 'leads:read'],
    });
    expect(rows[1].before).toMatchObject({ deny: ['leads:delete', 'leads:read'] });
    expect(rows[1].after).toMatchObject({ gained: ['leads:delete', 'leads:read'] });
  });
});

describe('the rules', () => {
  it('refuses a permission that does not exist, or one both added and taken away', async () => {
    expect((await setFor('root', 'chetan', { allow: ['leads:fly'], deny: [] })).status).toBe(422);
    expect((await setFor('root', 'chetan', { allow: ['usage:read'], deny: ['usage:read'] })).status).toBe(
      422,
    );
  });

  it('does not let anybody change their own access', async () => {
    expect((await setFor('root', 'root', { allow: [], deny: [] })).status).toBe(403);
  });

  it('gives a Super Admin no exceptions', async () => {
    expect((await setFor('root', 'root2', { allow: [], deny: ['leads:read'] })).status).toBe(409);
  });

  it('does not let a delegate touch someone with more access than they have', async () => {
    const res = await setFor('delegate', 'chetan', { allow: [], deny: ['leads:delete'] });
    expect(res.status).toBe(403);
  });

  it('does not let a delegate hand out what they do not hold', async () => {
    // A fresh person with nothing but the delegate's own leads:read.
    const res = await setFor('root', 'chetan', { allow: [], deny: [] });
    expect(res.status).toBe(200);
    await runAsSystem('narrow chetan', () =>
      prisma.adminStaff.update({ where: { id: staff.chetan.id }, data: { role: 'SUPPORT_AGENT' } }),
    );
    // Chetan (Support) still has more than the delegate, so first a narrow role.
    const narrow = await as('root')
      .post('/v1/admin/console/roles')
      .send({ name: `Lead reader ${suffix}`, permissions: ['leads:read'] });
    roleIds.push(narrow.body.data.id);
    expect(
      (
        await as('root')
          .patch(`${staffBase}/${staff.chetan.id}`)
          .send({ roles: [narrow.body.data.id] })
      ).status,
    ).toBe(200);

    const beyond = await setFor('delegate', 'chetan', { allow: ['usage:read'], deny: [] });
    expect(beyond.status).toBe(403);
    expect(beyond.body.error.details.beyond).toEqual(['usage:read']);

    // Within the delegate's own access: allowed.
    expect((await setFor('delegate', 'chetan', { allow: [], deny: ['leads:read'] })).status).toBe(200);
  });
});
