/* eslint-disable require-atomic-updates -- fixtures are built once, in order, in beforeAll. */
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { hashPassword } from '../../src/lib/crypto.js';
import { prisma } from '../../src/lib/prisma.js';
import { runAsSystem } from '../../src/lib/tenant-scope.js';

/**
 * Phase 40.2 — custom admin roles.
 *
 * 1. The catalogue and every role (built-in and custom) can be read, with who holds each.
 * 2. A custom role is built from permissions, assigned to staff, and grants
 *    exactly that — changes apply on the holder's next request.
 * 3. Built-in roles are read-only; a custom role cannot be deleted while held.
 * 4. Nobody grants what they do not hold: a delegate who may manage roles and
 *    staff cannot build or hand out anything bigger than their own access,
 *    and cannot touch somebody with more access than them.
 * 5. Every change is in the audit log.
 */

const { createApp } = await import('../../src/app.js');
const { syncAdminCatalogue } = await import('../../src/services/admin-access.service.js');

const app = createApp();
const suffix = String(Date.now()).slice(-9);
const PASSWORD = 'correct-horse-battery-staple';
const tokens = {};
const staff = {};
const roleIds = [];

const email = (who) => `roles-${who}-${suffix}@test.dev`;
const base = '/v1/admin/console/roles';

const as = (who) => {
  const auth = (r) => r.set('Authorization', `Bearer ${tokens[who]}`);
  return {
    get: (path) => auth(request(app).get(path)),
    post: (path) => auth(request(app).post(path)),
    patch: (path) => auth(request(app).patch(path)),
    delete: (path) => auth(request(app).delete(path)),
  };
};

async function signIn(who) {
  const res = await request(app)
    .post('/v1/auth/admin/login')
    .send({ email: email(who), password: PASSWORD });
  expect(res.status).toBe(200);
  tokens[who] = res.body.accessToken;
}

beforeAll(async () => {
  await syncAdminCatalogue();
  const passwordHash = await hashPassword(PASSWORD);
  await runAsSystem('role fixtures', async () => {
    for (const [who, role] of [
      ['root', 'SUPER_ADMIN'],
      ['sales', 'SALES'],
      ['worker', 'SUPPORT_AGENT'],
      ['delegate', 'SUPPORT_AGENT'],
      ['target', 'SALES'],
    ]) {
      staff[who] = await prisma.adminStaff.create({
        data: { email: email(who), passwordHash, firstName: who, lastName: 'Test', role, status: 'ACTIVE' },
      });
    }
  });
  for (const who of Object.keys(staff)) await signIn(who);
}, 60_000);

afterAll(async () => {
  await runAsSystem('role teardown', async () => {
    const ids = Object.values(staff).map((s) => s.id);
    await prisma.session.deleteMany({ where: { adminStaffId: { in: ids } } });
    await prisma.auditLog.deleteMany({
      where: { OR: [{ actorId: { in: ids } }, { entityId: { in: roleIds } }] },
    });
    await prisma.adminStaff.deleteMany({ where: { id: { in: ids } } });
    await prisma.role.deleteMany({ where: { id: { in: roleIds } } });
  });
});

describe('reading roles', () => {
  it('lists the catalogue by screen, with every permission labelled', async () => {
    const res = await as('root').get(`${base}/catalogue`);
    expect(res.status).toBe(200);
    const leads = res.body.data.resources.find((r) => r.key === 'leads');
    expect(leads.actions.map((a) => a.permission)).toContain('leads:delete');
    expect(leads.actions.find((a) => a.key === 'delete').level).toBe('manage');
  });

  it('lists the built-in roles, read-only, with who holds them', async () => {
    const res = await as('root').get(base);
    const sales = res.body.data.find((r) => r.id === 'sales');
    expect(sales).toMatchObject({ system: true, name: 'Sales' });
    expect(sales.permissions).toContain('leads:create');
    expect(sales.memberCount).toBeGreaterThanOrEqual(2);

    const detail = await as('root').get(`${base}/sales`);
    expect(detail.body.data.members.map((m) => m.email)).toContain(email('sales'));
  });

  it('is closed to anyone without roles:read', async () => {
    expect((await as('sales').get(base)).status).toBe(403);
  });
});

describe('a custom role', () => {
  let role;

  it('is built from permissions', async () => {
    const res = await as('root')
      .post(base)
      .send({
        name: `Billing viewer ${suffix}`,
        description: 'Reads money',
        permissions: ['invoices:read', 'plans:read'],
      });
    expect(res.status).toBe(201);
    role = res.body.data;
    roleIds.push(role.id);
    expect(role).toMatchObject({ system: false, permissions: ['invoices:read', 'plans:read'] });
  });

  it('refuses a permission that does not exist, and a name already taken', async () => {
    expect(
      (
        await as('root')
          .post(base)
          .send({ name: `X ${suffix}`, permissions: ['plans:fly'] })
      ).status,
    ).toBe(422);
    expect((await as('root').post(base).send({ name: 'Sales', permissions: [] })).status).toBe(422);
  });

  it('grants its holder exactly its permissions', async () => {
    const assigned = await as('root')
      .patch(`/v1/admin/console/staff/${staff.worker.id}`)
      .send({ customRoleId: role.id });
    expect(assigned.status).toBe(200);
    expect(assigned.body.data.roles).toEqual([{ id: role.id, name: role.name, system: false }]);

    // Assigning revoked their sessions: they sign in again and get the new role.
    await signIn('worker');
    expect((await as('worker').get('/v1/admin/plans')).status).toBe(200);
    expect((await as('worker').get('/v1/admin/tickets')).status).toBe(403);
  });

  it('applies an edit on the holder’s next request', async () => {
    const res = await as('root')
      .patch(`${base}/${role.id}`)
      .send({ permissions: ['invoices:read', 'tickets:read'] });
    expect(res.status).toBe(200);
    expect((await as('worker').get('/v1/admin/tickets')).status).toBe(200);
    expect((await as('worker').get('/v1/admin/plans')).status).toBe(403);
  });

  it('cannot be deleted while somebody holds it', async () => {
    const res = await as('root').delete(`${base}/${role.id}`);
    expect(res.status).toBe(409);
    expect(res.body.error.details).toEqual({ holders: 1 });

    await as('root').patch(`/v1/admin/console/staff/${staff.worker.id}`).send({ customRoleId: null });
    expect((await as('root').delete(`${base}/${role.id}`)).status).toBe(200);
  });

  it('leaves a trail in the audit log', async () => {
    const entries = await runAsSystem('read audit', () =>
      prisma.auditLog.findMany({ where: { entityId: role.id }, orderBy: { createdAt: 'asc' } }),
    );
    expect(entries.map((e) => e.action)).toEqual(['role.created', 'role.updated', 'role.deleted']);
    expect(entries[1].before.permissions).toEqual(['invoices:read', 'plans:read']);
    expect(entries[1].after.permissions).toEqual(['invoices:read', 'tickets:read']);
  });
});

describe('built-in roles', () => {
  it('cannot be edited or deleted', async () => {
    expect((await as('root').patch(`${base}/sales`).send({ name: 'Renamed' })).status).toBe(409);
    expect((await as('root').delete(`${base}/sales`)).status).toBe(409);
  });
});

describe('nobody grants what they do not hold', () => {
  let delegateRole;

  beforeAll(async () => {
    // A delegate who may manage roles and staff, and read plans — nothing else.
    const res = await as('root')
      .post(base)
      .send({
        name: `Delegate ${suffix}`,
        permissions: ['roles:read', 'roles:manage', 'staff:read', 'staff:update', 'plans:read'],
      });
    delegateRole = res.body.data;
    roleIds.push(delegateRole.id);
    await as('root')
      .patch(`/v1/admin/console/staff/${staff.delegate.id}`)
      .send({ customRoleId: delegateRole.id });
    await signIn('delegate');
  });

  it('may build a role from permissions they hold', async () => {
    const res = await as('delegate')
      .post(base)
      .send({ name: `Plans only ${suffix}`, permissions: ['plans:read'] });
    expect(res.status).toBe(201);
    roleIds.push(res.body.data.id);
  });

  it('may not put a permission they lack into a role', async () => {
    const res = await as('delegate')
      .post(base)
      .send({ name: `Refunder ${suffix}`, permissions: ['plans:read', 'invoices:refund'] });
    expect(res.status).toBe(403);
    expect(res.body.error.details).toEqual({ beyond: ['invoices:refund'] });
  });

  it('may not make anybody a Super Admin, or hand out a bigger built-in role', async () => {
    const res = await as('delegate')
      .patch(`/v1/admin/console/staff/${staff.target.id}`)
      .send({ role: 'SUPER_ADMIN' });
    expect(res.status).toBe(403);
  });

  it('may not change somebody with more access than them', async () => {
    const res = await as('delegate')
      .patch(`/v1/admin/console/staff/${staff.root.id}`)
      .send({ status: 'DISABLED' });
    expect(res.status).toBe(403);
  });

  it('may not widen a role it can edit beyond its own access', async () => {
    const res = await as('delegate')
      .patch(`${base}/${delegateRole.id}`)
      .send({ permissions: [...delegateRole.permissions, 'customers:offboard'] });
    expect(res.status).toBe(403);
  });
});
