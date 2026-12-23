/* eslint-disable require-atomic-updates -- fixtures are built once, in order, in beforeAll. */
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { hashPassword } from '../../src/lib/crypto.js';
import { prisma } from '../../src/lib/prisma.js';
import { runAsSystem } from '../../src/lib/tenant-scope.js';

/**
 * Phase 40.1 — the admin console runs on permissions, not roles.
 *
 * 1. Every built-in role reaches exactly the routes it reached before
 *    permissions existed. The table below is the old `requireAdminRole` guards,
 *    written out route by route; a role either gets in (any status but 403) or
 *    gets a 403. Super Admin gets into everything.
 * 2. Access is read fresh: a role changed or an account disabled takes effect
 *    on the next request, not when the token expires.
 * 3. A custom role grants exactly its permissions.
 * 4. Sign-in and /me tell the console what it may show.
 *
 * Routes that run jobs or move money are listed with a body the validator
 * rejects, so "allowed" is proven by a 422 without anything being run.
 */

const { createApp } = await import('../../src/app.js');
const { syncAdminCatalogue } = await import('../../src/services/admin-access.service.js');

const app = createApp();
const suffix = String(Date.now()).slice(-9);
const PASSWORD = 'correct-horse-battery-staple';
const ROLES = ['SUPER_ADMIN', 'FINANCE_ADMIN', 'SUPPORT_AGENT', 'SALES'];
const ID = '00000000-0000-4000-8000-000000000000';
const tokens = {};
const staffIds = {};
const created = { roles: [] };

const F = 'FINANCE_ADMIN';
const SU = 'SUPPORT_AGENT';
const SA = 'SALES';

/** [method, path, roles allowed besides Super Admin] — the pre-permission guards. */
const MATRIX = [
  // leads
  ['get', '/v1/admin/leads/pipeline', [SA, SU]],
  ['get', '/v1/admin/leads/export', [SA, SU]],
  ['get', '/v1/admin/leads', [SA, SU]],
  ['get', `/v1/admin/leads/${ID}`, [SA, SU]],
  ['post', '/v1/admin/leads', [SA]],
  ['patch', `/v1/admin/leads/${ID}`, [SA]],
  ['patch', `/v1/admin/leads/${ID}/stage`, [SA]],
  ['post', `/v1/admin/leads/${ID}/notes`, [SA]],
  ['post', `/v1/admin/leads/${ID}/convert`, [SA]],
  ['delete', `/v1/admin/leads/${ID}`, [SA]],
  // contracts
  ['get', '/v1/admin/contracts/templates', [SA, F]],
  ['post', '/v1/admin/contracts/templates', []],
  ['get', '/v1/admin/contracts', [SA, F]],
  ['post', '/v1/admin/contracts', [SA]],
  ['get', `/v1/admin/contracts/${ID}`, [SA, F]],
  ['post', `/v1/admin/contracts/${ID}/send`, [SA]],
  ['post', `/v1/admin/contracts/${ID}/cancel`, [SA]],
  // customers
  ['get', '/v1/admin/tenants', [SA, F, SU]],
  ['get', `/v1/admin/tenants/${ID}`, [SA, F, SU]],
  ['get', `/v1/admin/tenants/${ID}/audit`, [SA, F, SU]],
  ['get', `/v1/admin/tenants/${ID}/export`, []],
  ['post', `/v1/admin/tenants/${ID}/activate`, []],
  ['post', `/v1/admin/tenants/${ID}/suspend`, []],
  ['post', `/v1/admin/tenants/${ID}/reactivate`, []],
  ['post', `/v1/admin/tenants/${ID}/change-plan`, []],
  ['post', `/v1/admin/tenants/${ID}/offboard`, []],
  ['post', `/v1/admin/tenants/${ID}/impersonate`, [SU]],
  // plans
  ['get', '/v1/admin/plans', [SA, F]],
  ['get', `/v1/admin/plans/${ID}`, [SA, F]],
  ['post', '/v1/admin/plans', []],
  ['patch', `/v1/admin/plans/${ID}`, []],
  ['patch', `/v1/admin/plans/${ID}/pricing`, []],
  ['delete', `/v1/admin/plans/${ID}`, []],
  // billing
  ['get', '/v1/admin/billing/invoices', [F, SA, SU]],
  ['get', `/v1/admin/billing/invoices/${ID}`, [F, SA, SU]],
  ['post', '/v1/admin/billing/invoices', [F]],
  ['post', `/v1/admin/billing/invoices/${ID}/payment-link`, [F]],
  ['post', `/v1/admin/billing/invoices/${ID}/manual-payment`, [F]],
  ['post', `/v1/admin/billing/invoices/${ID}/void`, [F]],
  ['post', `/v1/admin/billing/payments/${ID}/refund`, [F]],
  // subscriptions
  ['get', `/v1/admin/subscriptions/${ID}`, [F, SA, SU]],
  ['get', `/v1/admin/subscriptions/${ID}/credits`, [F, SA, SU]],
  ['post', `/v1/admin/subscriptions/${ID}/cancel`, [F]],
  ['post', `/v1/admin/subscriptions/${ID}/resume`, [F]],
  ['post', `/v1/admin/subscriptions/${ID}/credits`, [F]],
  // revenue, usage, today
  ['get', '/v1/admin/revenue/mrr', [F, SA, SU]],
  ['get', '/v1/admin/usage', [F]],
  ['get', '/v1/admin/platform-usage', [F]],
  ['get', '/v1/admin/platform-usage/orphans', [F]],
  ['get', '/v1/admin/today', [F, SA, SU]],
  // tickets
  ['get', '/v1/admin/tickets', [SU, F, SA]],
  ['get', `/v1/admin/tickets/${ID}`, [SU, F, SA]],
  ['post', `/v1/admin/tickets/${ID}/reply`, [SU]],
  ['patch', `/v1/admin/tickets/${ID}`, [SU]],
  // emails
  ['get', '/v1/admin/emails/templates', [F, SA, SU]],
  ['get', '/v1/admin/emails/logs', [F, SA, SU]],
  ['put', '/v1/admin/emails/templates/welcome', []],
  ['post', '/v1/admin/emails/suppressions', []],
  // notifications
  ['get', '/v1/admin/notifications/config', [F, SA, SU]],
  ['put', '/v1/admin/notifications/config', []],
  // console
  ['get', '/v1/admin/console/staff', []],
  ['post', '/v1/admin/console/staff', []],
  ['patch', `/v1/admin/console/staff/${ID}`, []],
  ['get', '/v1/admin/console/audit', []],
  ['get', '/v1/admin/console/system', []],
];

const email = (who) => `perm-${who.toLowerCase()}-${suffix}@test.dev`;

const call = (who, method, path) => {
  const req = request(app)[method](path).set('Authorization', `Bearer ${tokens[who]}`);
  // An object the validators reject: "allowed" shows up as 422, never as work done.
  return method === 'get' || method === 'delete' ? req : req.send({ __invalid: true });
};

const login = async (who) => {
  const res = await request(app)
    .post('/v1/auth/admin/login')
    .send({ email: email(who), password: PASSWORD });
  expect(res.status).toBe(200);
  return res;
};

beforeAll(async () => {
  await syncAdminCatalogue();
  const passwordHash = await hashPassword(PASSWORD);
  await runAsSystem('permission fixtures', async () => {
    for (const role of [...ROLES, 'CUSTOM']) {
      const staff = await prisma.adminStaff.create({
        data: {
          email: email(role),
          passwordHash,
          firstName: role,
          lastName: 'Test',
          role: role === 'CUSTOM' ? 'SUPPORT_AGENT' : role,
          status: 'ACTIVE',
        },
      });
      staffIds[role] = staff.id;
    }
  });
  for (const role of [...ROLES, 'CUSTOM']) tokens[role] = (await login(role)).body.accessToken;
}, 60_000);

afterAll(async () => {
  await runAsSystem('permission teardown', async () => {
    const ids = Object.values(staffIds);
    await prisma.session.deleteMany({ where: { adminStaffId: { in: ids } } });
    await prisma.adminStaffRole.deleteMany({ where: { adminStaffId: { in: ids } } });
    await prisma.auditLog.deleteMany({ where: { actorId: { in: ids } } });
    await prisma.adminStaff.deleteMany({ where: { id: { in: ids } } });
    await prisma.role.deleteMany({ where: { id: { in: created.roles } } });
  });
});

describe('built-in roles keep exactly the access they had', () => {
  const cases = MATRIX.flatMap(([method, path, allowed]) =>
    ROLES.map((role) => [role, method, path, role === 'SUPER_ADMIN' || allowed.includes(role)]),
  );

  it.each(cases)('%s %s %s → allowed: %s', async (role, method, path, allowed) => {
    const res = await call(role, method, path);
    if (allowed) expect(res.status, JSON.stringify(res.body)).not.toBe(403);
    else expect(res.status, JSON.stringify(res.body)).toBe(403);
    expect(res.status).not.toBe(401);
  });

  it('says which permission was missing', async () => {
    const res = await call('SALES', 'post', '/v1/admin/plans');
    expect(res.body.error.details).toEqual({ missing: ['plans:create'] });
  });
});

describe('sign-in tells the console what it may show', () => {
  it('lists the permissions on sign-in and on /me', async () => {
    const res = await login('SALES');
    expect(res.body.user.permissions).toContain('leads:create');
    expect(res.body.user.permissions).not.toContain('plans:create');

    const me = await request(app).get('/v1/auth/me').set('Authorization', `Bearer ${tokens.SUPER_ADMIN}`);
    expect(me.body.permissions).toContain('roles:manage');
  });
});

describe('access is read fresh on every request', () => {
  it('takes a role change on the next request, without signing in again', async () => {
    const path = '/v1/admin/plans';
    expect((await call('FINANCE_ADMIN', 'get', path)).status).toBe(200);
    await runAsSystem('demote', () =>
      prisma.adminStaff.update({ where: { id: staffIds.FINANCE_ADMIN }, data: { role: 'SUPPORT_AGENT' } }),
    );
    expect((await call('FINANCE_ADMIN', 'get', path)).status).toBe(403);
    await runAsSystem('restore', () =>
      prisma.adminStaff.update({ where: { id: staffIds.FINANCE_ADMIN }, data: { role: 'FINANCE_ADMIN' } }),
    );
  });

  it('signs a disabled account out on its next request', async () => {
    await runAsSystem('disable', () =>
      prisma.adminStaff.update({ where: { id: staffIds.SALES }, data: { status: 'DISABLED' } }),
    );
    expect((await call('SALES', 'get', '/v1/admin/leads')).status).toBe(401);
    await runAsSystem('enable', () =>
      prisma.adminStaff.update({ where: { id: staffIds.SALES }, data: { status: 'ACTIVE' } }),
    );
  });
});

describe('a custom role', () => {
  it('grants exactly its permissions, and nothing its built-in role had', async () => {
    const role = await runAsSystem('custom role', async () => {
      const record = await prisma.role.create({
        data: { side: 'ADMIN', key: `plans-viewer-${suffix}`, name: 'Plans viewer' },
      });
      const permission = await prisma.permission.findUnique({ where: { side_key: { side: 'ADMIN', key: 'plans:read' } } });
      await prisma.rolePermission.create({ data: { roleId: record.id, permissionId: permission.id } });
      await prisma.adminStaffRole.create({ data: { adminStaffId: staffIds.CUSTOM, roleId: record.id } });
      return record;
    });
    created.roles.push(role.id);

    expect((await call('CUSTOM', 'get', '/v1/admin/plans')).status).toBe(200);
    // Support Agent could read tickets; this person's role cannot.
    expect((await call('CUSTOM', 'get', '/v1/admin/tickets')).status).toBe(403);
  });
});
