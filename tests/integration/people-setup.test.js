import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { hashPassword } from '../../src/lib/crypto.js';
import { prisma } from '../../src/lib/prisma.js';
import { runAsSystem } from '../../src/lib/tenant-scope.js';
import { versionData } from '../helpers/plan-version.js';

/**
 * Phase 40.8 — adding a person in one form, on both sides.
 *
 * Console staff:
 * 1. Name, phone, email and a role typed by name: the role is made, empty,
 *    and given to them; the Login ID is made from the name.
 * 2. Making a role needs roles:manage. When the person cannot be added, the
 *    role made for them is not left behind.
 *
 * A workspace:
 * 3. The Owner adds a member with a temporary password, shown once. Until
 *    they change it, it opens nothing but the change form.
 * 4. A role typed by name is made for them, as on the console.
 * 5. One member's permissions can differ from their role: added, taken
 *    away, under the same rules as the console (40.7).
 */

const { createApp } = await import('../../src/app.js');
const { syncAdminCatalogue } = await import('../../src/services/admin-access.service.js');
const { syncTenantCatalogue } = await import('../../src/services/tenant-access.service.js');

const app = createApp();
const suffix = String(Date.now()).slice(-9);
const PASSWORD = 'correct-horse-battery-staple';
const NEW_PASSWORD = 'a-much-better-passphrase-2026';
const tokens = {};
const staff = {};
const people = {};
const made = { staff: [], roles: [], tenants: [], plans: [] };
let tenant;

const email = (who) => `setup-${who}-${suffix}@test.dev`;
const as = (who) => {
  const auth = (r) => r.set('Authorization', `Bearer ${tokens[who]}`);
  return {
    get: (path) => auth(request(app).get(path)),
    post: (path) => auth(request(app).post(path)),
    put: (path) => auth(request(app).put(path)),
  };
};
const adminSignIn = async (who) => {
  const res = await request(app)
    .post('/v1/auth/admin/login')
    .send({ login: email(who), password: PASSWORD });
  expect(res.status, who).toBe(200);
  tokens[who] = res.body.accessToken;
};
const memberSignIn = async (who, password = PASSWORD) => {
  const res = await request(app)
    .post('/v1/auth/login')
    .send({ email: email(who), password });
  expect(res.status, who).toBe(200);
  tokens[who] = res.body.accessToken;
  return res.body.user;
};

beforeAll(async () => {
  await syncAdminCatalogue();
  await syncTenantCatalogue();
  const passwordHash = await hashPassword(PASSWORD);
  await runAsSystem('people set-up fixtures', async () => {
    for (const [who, role] of [
      ['root', 'SUPER_ADMIN'],
      ['sales', 'SALES'],
    ]) {
      staff[who] = await prisma.adminStaff.create({
        data: { email: email(who), passwordHash, firstName: who, lastName: 'Test', role, status: 'ACTIVE' },
      });
      made.staff.push(staff[who].id);
    }
    const plan = await prisma.plan.create({
      data: { key: `setup-plan-${suffix}`, name: 'Setup Plan', currency: 'INR' },
    });
    made.plans.push(plan.id);
    const version = await prisma.planVersion.create({
      data: versionData({ planId: plan.id, version: 1, isCurrent: true, monthlyPriceMinor: 100_000, maxTeamMembers: 20 }), include: { limits: true },
    });
    tenant = await prisma.tenant.create({
      data: { slug: `setup-${suffix}`, name: 'Setup Co', status: 'ACTIVE', contactEmail: email('co') },
    });
    made.tenants.push(tenant.id);
    await prisma.subscription.create({
      data: {
        tenantId: tenant.id,
        planId: plan.id,
        planVersionId: version.id,
        status: 'ACTIVE',
        amountMinor: 100_000,
        currentPeriodStart: new Date(),
        currentPeriodEnd: new Date(Date.now() + 30 * 86_400_000),
      },
    });
    for (const [who, role] of [
      ['owner', 'OWNER'],
      ['editor', 'EDITOR'],
    ]) {
      people[who] = await prisma.tenantUser.create({
        data: {
          tenantId: tenant.id,
          email: email(who),
          passwordHash,
          firstName: who,
          lastName: 'Test',
          status: 'ACTIVE',
          role,
        },
      });
    }
  });
  // Sales may add staff here, but not make roles.
  await runAsSystem('let sales add staff', async () => {
    const role = await prisma.role.create({
      data: { side: 'ADMIN', key: `setup_adder_${suffix}`, name: `Adder ${suffix}`, isSystem: false },
    });
    made.roles.push(role.id);
    const permissions = await prisma.permission.findMany({
      where: { side: 'ADMIN', key: { in: ['staff:read', 'staff:create'] } },
    });
    await prisma.rolePermission.createMany({
      data: permissions.map((p) => ({ roleId: role.id, permissionId: p.id })),
    });
    await prisma.adminStaffRole.create({ data: { adminStaffId: staff.sales.id, roleId: role.id } });
  });
  await adminSignIn('root');
  await adminSignIn('sales');
  await memberSignIn('owner');
  await memberSignIn('editor');
}, 60_000);

afterAll(async () => {
  await runAsSystem('people set-up teardown', async () => {
    await prisma.session.deleteMany({ where: { adminStaffId: { in: made.staff } } });
    await prisma.auditLog.deleteMany({ where: { entityId: { in: [...made.staff, ...made.roles] } } });
    await prisma.adminStaff.deleteMany({ where: { id: { in: made.staff } } });
    await prisma.role.deleteMany({ where: { id: { in: made.roles } } });
    await prisma.tenant.deleteMany({ where: { id: { in: made.tenants } } });
    await prisma.planVersion.deleteMany({ where: { planId: { in: made.plans } } });
    await prisma.plan.deleteMany({ where: { id: { in: made.plans } } });
  });
});

describe('adding a member of staff in one form', () => {
  const base = '/v1/admin/console/staff';

  it('makes the role typed by name, gives it to them, and makes a Login ID', async () => {
    const res = await as('root')
      .post(base)
      .send({
        firstName: 'Ravi',
        lastName: `Shah${suffix}`,
        email: email('ravi'),
        phone: '+91 98765 43210',
        newRoleName: `Telecaller ${suffix}`,
        setup: 'password',
      });
    expect(res.status).toBe(201);
    made.staff.push(res.body.data.id);
    expect(res.body.data.loginId).toBe(`ravi.shah${suffix}`);
    expect(res.body.data.phone).toBe('+91 98765 43210');
    expect(res.body.data.temporaryPassword).toMatch(/^\w{4}-\w{4}-\w{4}-\w{4}$/);
    const [role] = res.body.data.roles;
    expect(role).toMatchObject({ name: `Telecaller ${suffix}`, system: false });
    made.roles.push(role.id);

    const detail = await as('root').get(`${base}/${res.body.data.id}`);
    expect(detail.body.data.access.permissions).toEqual([]); // set on their page next
  });

  it('takes a password the adder chose, instead of making one', async () => {
    const res = await as('root')
      .post(base)
      .send({
        firstName: 'Meera',
        lastName: 'Iyer',
        email: email('meera'),
        roles: ['sales'],
        setup: 'password',
        temporaryPassword: 'Chosen-by-the-admin-2026',
      });
    expect(res.status).toBe(201);
    made.staff.push(res.body.data.id);
    expect(res.body.data.temporaryPassword).toBe('Chosen-by-the-admin-2026');
  });

  it('refuses a bad phone number, and a role both chosen and typed', async () => {
    const body = { firstName: 'A', lastName: 'B', email: email('bad'), setup: 'password' };
    expect(
      (
        await as('root')
          .post(base)
          .send({ ...body, roles: ['sales'], phone: 'call me' })
      ).status,
    ).toBe(422);
    expect(
      (
        await as('root')
          .post(base)
          .send({ ...body, roles: ['sales'], newRoleName: 'Both' })
      ).status,
    ).toBe(422);
  });

  it('needs roles:manage to make a role, and adds nobody without it', async () => {
    const res = await as('sales')
      .post(base)
      .send({
        firstName: 'No',
        lastName: 'Role',
        email: email('norole'),
        newRoleName: `Sneaky ${suffix}`,
        setup: 'password',
      });
    expect(res.status).toBe(403);
    const left = await runAsSystem('look for leftovers', () =>
      Promise.all([
        prisma.adminStaff.count({ where: { email: email('norole') } }),
        prisma.role.count({ where: { name: `Sneaky ${suffix}` } }),
      ]),
    );
    expect(left).toEqual([0, 0]);
  });

  it('removes the role it made when the person cannot be added', async () => {
    const res = await as('root')
      .post(base)
      .send({
        firstName: 'Dup',
        lastName: 'Licate',
        email: email('ravi'), // already on the staff
        newRoleName: `Orphan ${suffix}`,
        setup: 'password',
      });
    expect(res.status).toBe(409);
    const left = await runAsSystem('look for the role', () =>
      prisma.role.count({ where: { name: `Orphan ${suffix}` } }),
    );
    expect(left).toBe(0);
  });
});

describe('adding a workspace member in one form', () => {
  let temporary;

  it('makes the account ready now, with a temporary password shown once', async () => {
    const res = await as('owner')
      .post('/v1/tenant/team')
      .send({
        firstName: 'Kiran',
        lastName: 'Rao',
        email: email('kiran'),
        phone: '98450 12345',
        role: 'EDITOR',
        setup: 'password',
      });
    expect(res.status).toBe(201);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.body.data).toMatchObject({ status: 'ACTIVE', phone: '98450 12345', mustChangePassword: true });
    temporary = res.body.data.temporaryPassword;
    expect(temporary).toBeTruthy();
    people.kiran = res.body.data;

    const team = await as('owner').get('/v1/tenant/team');
    expect(team.body.data.find((m) => m.id === people.kiran.id).temporaryPassword).toBeUndefined();
  });

  it('opens nothing but the change form until they choose their own', async () => {
    const user = await memberSignIn('kiran', temporary);
    expect(user.mustChangePassword).toBe(true);

    const blocked = await as('kiran').get('/v1/inbox/counts');
    expect(blocked.status).toBe(403);
    expect(blocked.body.error.code).toBe('PASSWORD_CHANGE_REQUIRED');
    const me = await as('kiran').get('/v1/auth/me');
    expect(me.status).toBe(200);
    expect(me.body.mustChangePassword).toBe(true);

    const changed = await as('kiran')
      .post('/v1/auth/password')
      .send({ currentPassword: temporary, newPassword: NEW_PASSWORD });
    expect(changed.status).toBe(200);
    await memberSignIn('kiran', NEW_PASSWORD);
    expect((await as('kiran').get('/v1/inbox/counts')).status).toBe(200);
  });

  it('makes a role typed by name, for them', async () => {
    const res = await as('owner')
      .post('/v1/tenant/team')
      .send({
        firstName: 'Tara',
        lastName: 'Das',
        email: email('tara'),
        newRoleName: `Chat agent ${suffix}`,
        setup: 'password',
      });
    expect(res.status).toBe(201);
    expect(res.body.data).toMatchObject({ roleName: `Chat agent ${suffix}`, customRole: true });
    people.tara = res.body.data;
  });

  it('refuses a temporary password on an emailed invitation', async () => {
    const res = await as('owner')
      .post('/v1/tenant/team')
      .send({
        firstName: 'X',
        lastName: 'Y',
        email: email('xy'),
        role: 'EDITOR',
        setup: 'invite',
        temporaryPassword: 'Chosen-by-the-owner-2026',
      });
    expect(res.status).toBe(422);
  });
});

describe('one member’s own permissions', () => {
  const put = (who, target, body) =>
    as(who).put(`/v1/tenant/team/${people[target].id}/permissions`).send(body);

  it('adds one and takes one away, for them alone', async () => {
    const res = await put('owner', 'kiran', { allow: ['billing:read'], deny: ['inbox:read'] });
    expect(res.status).toBe(200);
    expect(res.body.data.overrides).toEqual({ allow: ['billing:read'], deny: ['inbox:read'] });
    expect(res.body.data.revokedSessions).toBeGreaterThan(0);
    const inbox = res.body.data.resources.find((r) => r.key === 'inbox').actions[0];
    expect(inbox).toMatchObject({
      permission: 'inbox:read',
      granted: false,
      override: 'DENY',
      via: ['Editor'],
    });

    await memberSignIn('kiran', NEW_PASSWORD);
    expect((await as('kiran').get('/v1/inbox/counts')).status).toBe(403);
    expect((await as('kiran').get('/v1/billing/subscription')).status).toBe(200);
    expect((await as('editor').get('/v1/inbox/counts')).status).toBe(200); // the role is untouched

    const team = await as('owner').get('/v1/tenant/team');
    expect(team.body.data.find((m) => m.id === people.kiran.id).exceptions).toBe(2);
  });

  it('gives a member with an empty role what they need, one permission at a time', async () => {
    expect((await put('owner', 'tara', { allow: ['inbox:read', 'inbox:reply'], deny: [] })).status).toBe(200);
    const access = await as('owner').get(`/v1/tenant/team/${people.tara.id}/access`);
    expect(access.body.data.permissions).toEqual(['inbox:read', 'inbox:reply']);
  });

  it('keeps to the rules: not yourself, not an Owner, nothing you do not hold', async () => {
    expect((await put('owner', 'owner', { allow: [], deny: [] })).status).toBe(403);
    expect((await put('owner', 'kiran', { allow: ['nope:x'], deny: [] })).status).toBe(422);
    expect((await put('owner', 'kiran', { allow: ['inbox:read'], deny: ['inbox:read'] })).status).toBe(422);

    // The editor holds no team:manage, so the route refuses first.
    expect((await put('editor', 'tara', { allow: [], deny: [] })).status).toBe(403);

    // A second Owner cannot be given exceptions.
    await runAsSystem('promote kiran', () =>
      prisma.tenantUser.update({ where: { id: people.kiran.id }, data: { role: 'OWNER' } }),
    );
    expect((await put('owner', 'kiran', { allow: [], deny: ['inbox:read'] })).status).toBe(409);
  });

  it('audits each change', async () => {
    const rows = await runAsSystem('read audit', () =>
      prisma.auditLog.findMany({
        where: { action: 'tenant.member_permissions_changed', entityId: people.tara.id },
      }),
    );
    expect(rows).toHaveLength(1);
    expect(rows[0].after).toMatchObject({ gained: ['inbox:read', 'inbox:reply'], lost: [] });
  });
});
