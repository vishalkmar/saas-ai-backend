/* eslint-disable require-atomic-updates -- fixtures are built once, in order, in beforeAll. */
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { hashPassword } from '../../src/lib/crypto.js';
import { prisma } from '../../src/lib/prisma.js';
import { runAsSystem } from '../../src/lib/tenant-scope.js';

/**
 * Phase 40.4 — several roles per person, and "what can this person do".
 *
 * 1. Roles add up: a person holding Sales and a custom role can do both.
 * 2. The person page lists every permission with the roles that grant it.
 * 3. Super Admin is never combined; one built-in role alone is stored as before.
 * 4. The escalation rule holds for the combination: nobody hands out a set of
 *    roles bigger than their own access, even when each role alone is fine.
 * 5. A role somebody holds — among others — still cannot be deleted.
 */

const { createApp } = await import('../../src/app.js');
const { syncAdminCatalogue } = await import('../../src/services/admin-access.service.js');

const app = createApp();
const suffix = String(Date.now()).slice(-9);
const PASSWORD = 'correct-horse-battery-staple';
const staffBase = '/v1/admin/console/staff';
const rolesBase = '/v1/admin/console/roles';
const tokens = {};
const staff = {};
const roleIds = [];
const roles = {};

const email = (who) => `multi-${who}-${suffix}@test.dev`;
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
    .send({ login: email(who), password: PASSWORD });
  expect(res.status).toBe(200);
  tokens[who] = res.body.accessToken;
  return res;
}
async function makeRole(name, permissions) {
  const res = await as('root')
    .post(rolesBase)
    .send({ name: `${name} ${suffix}`, permissions });
  expect(res.status).toBe(201);
  roleIds.push(res.body.data.id);
  return res.body.data;
}

beforeAll(async () => {
  await syncAdminCatalogue();
  const passwordHash = await hashPassword(PASSWORD);
  await runAsSystem('multi-role fixtures', async () => {
    for (const [who, role] of [
      ['root', 'SUPER_ADMIN'],
      ['person', 'SUPPORT_AGENT'],
      ['delegate', 'SUPPORT_AGENT'],
    ]) {
      staff[who] = await prisma.adminStaff.create({
        data: { email: email(who), passwordHash, firstName: who, lastName: 'Test', role, status: 'ACTIVE' },
      });
    }
  });
  await signIn('root');
  roles.billing = await makeRole('Billing viewer', ['invoices:read', 'plans:read']);
  roles.leads = await makeRole('Lead reader', ['leads:read']);
  roles.plans = await makeRole('Plan reader', ['plans:read']);
}, 60_000);

afterAll(async () => {
  await runAsSystem('multi-role teardown', async () => {
    const ids = Object.values(staff).map((s) => s.id);
    await prisma.session.deleteMany({ where: { adminStaffId: { in: ids } } });
    await prisma.auditLog.deleteMany({
      where: { OR: [{ actorId: { in: ids } }, { entityId: { in: [...ids, ...roleIds] } }] },
    });
    await prisma.adminStaff.deleteMany({ where: { id: { in: ids } } });
    await prisma.role.deleteMany({ where: { id: { in: roleIds } } });
  });
});

describe('several roles', () => {
  it('add up: Sales and a custom role together', async () => {
    const res = await as('root')
      .patch(`${staffBase}/${staff.person.id}`)
      .send({ roles: ['sales', roles.billing.id] });
    expect(res.status).toBe(200);
    expect(res.body.data.roles).toEqual([
      { id: 'sales', name: 'Sales', system: true },
      { id: roles.billing.id, name: roles.billing.name, system: false },
    ]);

    await signIn('person');
    expect((await as('person').get('/v1/admin/leads')).status).toBe(200); // Sales
    expect((await as('person').get('/v1/admin/billing/invoices')).status).toBe(200); // both
    expect((await as('person').get('/v1/admin/plans')).status).toBe(200); // Sales and custom
    expect((await as('person').get('/v1/admin/tickets')).status).toBe(200); // Sales reads tickets
    expect((await as('person').get('/v1/admin/usage')).status).toBe(403); // neither
  });

  it('shows on the person page: each permission and the roles granting it', async () => {
    const res = await as('root').get(`${staffBase}/${staff.person.id}`);
    expect(res.status).toBe(200);
    const { access } = res.body.data;
    expect(access.roles.map((r) => r.name)).toEqual(['Sales', roles.billing.name]);
    const plans = access.permissions.find((p) => p.permission === 'plans:read');
    expect(plans.via).toEqual(['Sales', roles.billing.name]);
    const leads = access.permissions.find((p) => p.permission === 'leads:create');
    expect(leads.via).toEqual(['Sales']);
    expect(access.permissions.find((p) => p.permission === 'usage:read')).toBeUndefined();
    const usage = access.resources.find((r) => r.key === 'usage');
    expect(usage.actions.find((x) => x.permission === 'usage:read')).toMatchObject({ via: [] });
    const invoices = access.resources.find((r) => r.key === 'invoices');
    expect(invoices.actions.find((x) => x.permission === 'invoices:read').via).toEqual([
      'Sales',
      roles.billing.name,
    ]);
  });

  it('count the person under each role they hold', async () => {
    const list = (await as('root').get(rolesBase)).body.data;
    expect(list.find((r) => r.id === roles.billing.id).memberCount).toBe(1);
    const detail = await as('root').get(`${rolesBase}/sales`);
    expect(detail.body.data.members.map((m) => m.email)).toContain(email('person'));
  });

  it('signs them out when the set changes, not when it is the same', async () => {
    await signIn('person');
    const same = await as('root')
      .patch(`${staffBase}/${staff.person.id}`)
      .send({ roles: ['sales', roles.billing.id] });
    expect(same.status).toBe(200);
    expect((await as('person').get('/v1/admin/leads')).status).toBe(200);

    await as('root')
      .patch(`${staffBase}/${staff.person.id}`)
      .send({ roles: [roles.billing.id, roles.leads.id] });
    const sessions = await runAsSystem('count sessions', () =>
      prisma.session.count({ where: { adminStaffId: staff.person.id, revokedAt: null } }),
    );
    expect(sessions).toBe(0);
  });

  it('a role held among others still cannot be deleted', async () => {
    const res = await as('root').delete(`${rolesBase}/${roles.leads.id}`);
    expect(res.status).toBe(409);
    expect(res.body.error.details).toEqual({ holders: 1 });
  });

  it('one built-in role alone replaces the set, as before', async () => {
    const res = await as('root').patch(`${staffBase}/${staff.person.id}`).send({ role: 'FINANCE_ADMIN' });
    expect(res.status).toBe(200);
    expect(res.body.data.roles).toEqual([{ id: 'finance_admin', name: 'Finance Admin', system: true }]);
    const attached = await runAsSystem('count links', () =>
      prisma.adminStaffRole.count({ where: { adminStaffId: staff.person.id } }),
    );
    expect(attached).toBe(0);
  });

  it('never combines Super Admin, and refuses a role that does not exist', async () => {
    const combined = await as('root')
      .patch(`${staffBase}/${staff.person.id}`)
      .send({ roles: ['super_admin', 'sales'] });
    expect(combined.status).toBe(422);
    const missing = await as('root')
      .patch(`${staffBase}/${staff.person.id}`)
      .send({ roles: ['sales', '00000000-0000-4000-8000-000000000000'] });
    expect(missing.status).toBe(404);
    expect((await as('root').patch(`${staffBase}/${staff.person.id}`).send({ roles: [] })).status).toBe(422);
  });

  it('can be given when a member of staff is created', async () => {
    const res = await as('root')
      .post(staffBase)
      .send({
        email: email('newbie'),
        firstName: 'New',
        lastName: 'Bie',
        setup: 'password',
        loginId: `multi.newbie.${suffix}`,
        roles: [roles.leads.id, roles.plans.id],
      });
    expect(res.status).toBe(201);
    staff.newbie = res.body.data;
    expect(res.body.data.roles.map((r) => r.id)).toEqual([roles.leads.id, roles.plans.id]);
  });
});

describe('nobody hands out more than they hold, in total', () => {
  beforeAll(async () => {
    const delegateRole = await makeRole('Multi delegate', [
      'staff:read',
      'staff:update',
      'leads:read',
      'plans:read',
    ]);
    await as('root')
      .patch(`${staffBase}/${staff.delegate.id}`)
      .send({ roles: [delegateRole.id] });
    await signIn('delegate');
  });

  it('may give two roles that together stay within their access', async () => {
    const res = await as('delegate')
      .patch(`${staffBase}/${staff.newbie.id}`)
      .send({ roles: [roles.leads.id, roles.plans.id] });
    expect(res.status).toBe(200);
  });

  it('may not add a role that takes the total beyond it', async () => {
    const res = await as('delegate')
      .patch(`${staffBase}/${staff.newbie.id}`)
      .send({ roles: [roles.leads.id, roles.billing.id] });
    expect(res.status).toBe(403);
    expect(res.body.error.details.beyond).toEqual(['invoices:read']);
  });
});
