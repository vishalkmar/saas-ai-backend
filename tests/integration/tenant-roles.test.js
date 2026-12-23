/* eslint-disable require-atomic-updates -- fixtures and ids are filled in order, one test after another. */
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { hashPassword } from '../../src/lib/crypto.js';
import { prisma } from '../../src/lib/prisma.js';
import { runAsSystem } from '../../src/lib/tenant-scope.js';
import { versionData } from '../helpers/plan-version.js';

/**
 * Phase 40.6 — a workspace's own roles.
 *
 * 1. The Owner builds roles from the catalogue; they belong to that
 *    workspace and nobody else can see or use them.
 * 2. A member with a custom role can do exactly what it says, read fresh:
 *    editing the role changes their access on the next request.
 * 3. Nobody grants what they do not hold — not in a role, not by handing out
 *    a role, not by changing someone who can do more than them.
 * 4. A role in use cannot be deleted.
 */

const { createApp } = await import('../../src/app.js');
const { syncTenantCatalogue } = await import('../../src/services/tenant-access.service.js');

const app = createApp();
const suffix = Date.now();
const PASSWORD = 'correct-horse-battery-staple';
const people = {};
const tokens = {};
const tenants = {};
const roles = {};
const cleanup = { tenants: [], plans: [] };

const email = (who) => `tr-${who}-${suffix}@test.dev`;
const as = (who) => {
  const auth = (r) => r.set('Authorization', `Bearer ${tokens[who]}`);
  return {
    get: (path) => auth(request(app).get(path)),
    post: (path) => auth(request(app).post(path)),
    patch: (path) => auth(request(app).patch(path)),
    delete: (path) => auth(request(app).delete(path)),
  };
};
const signIn = async (who) => {
  const res = await request(app)
    .post('/v1/auth/login')
    .send({ email: email(who), password: PASSWORD });
  expect(res.status, who).toBe(200);
  tokens[who] = res.body.accessToken;
  return res.body.user;
};

let passwordHash;
const addMember = (tenant, who, data) =>
  runAsSystem('add member', async () => {
    people[who] = await prisma.tenantUser.create({
      data: {
        tenantId: tenant.id,
        email: email(who),
        passwordHash,
        firstName: who,
        lastName: 'Test',
        status: 'ACTIVE',
        role: 'EDITOR',
        ...data,
      },
    });
  });

beforeAll(async () => {
  await syncTenantCatalogue();
  passwordHash = await hashPassword(PASSWORD);
  await runAsSystem('tenant role fixtures', async () => {
    const plan = await prisma.plan.create({
      data: { key: `tr-plan-${suffix}`, name: 'Roles Plan', currency: 'INR' },
    });
    cleanup.plans.push(plan.id);
    const version = await prisma.planVersion.create({
      data: versionData({
        planId: plan.id,
        version: 1,
        isCurrent: true,
        monthlyPriceMinor: 100_000,
        maxTeamMembers: 20,
        features: { reports_pdf: true },
      }), include: { limits: true },
    });
    for (const name of ['home', 'away']) {
      tenants[name] = await prisma.tenant.create({
        data: {
          slug: `tr-${name}-${suffix}`,
          name: `Roles ${name}`,
          status: 'ACTIVE',
          contactEmail: email(name),
        },
      });
      cleanup.tenants.push(tenants[name].id);
      await prisma.subscription.create({
        data: {
          tenantId: tenants[name].id,
          planId: plan.id,
          planVersionId: version.id,
          status: 'ACTIVE',
          amountMinor: 100_000,
          currentPeriodStart: new Date(),
          currentPeriodEnd: new Date(Date.now() + 30 * 86_400_000),
        },
      });
    }
  });
  await addMember(tenants.home, 'owner', { role: 'OWNER' });
  await addMember(tenants.home, 'editor', { role: 'EDITOR' });
  await addMember(tenants.away, 'stranger', { role: 'OWNER' });
  await signIn('owner');
  await signIn('stranger');
}, 60_000);

afterAll(async () => {
  await runAsSystem('tenant role teardown', async () => {
    await prisma.tenant.deleteMany({ where: { id: { in: cleanup.tenants } } });
    await prisma.planVersion.deleteMany({ where: { planId: { in: cleanup.plans } } });
    await prisma.plan.deleteMany({ where: { id: { in: cleanup.plans } } });
  });
});

describe('making roles', () => {
  it('lists the built-in roles to start with', async () => {
    const res = await as('owner').get('/v1/tenant/roles');
    expect(res.status).toBe(200);
    expect(res.body.data.map((role) => role.id)).toEqual(['OWNER', 'EDITOR', 'DEVELOPER']);
    expect(res.body.data[0].members.map((m) => m.email)).toEqual([email('owner')]);
  });

  it('serves the catalogue the editor is built from', async () => {
    const res = await as('owner').get('/v1/tenant/roles/catalogue');
    expect(res.body.data.resources.find((r) => r.key === 'inbox').actions.map((a) => a.permission)).toEqual([
      'inbox:read',
      'inbox:reply',
      'inbox:update',
    ]);
  });

  it('creates a role from the catalogue, and refuses nonsense', async () => {
    const res = await as('owner')
      .post('/v1/tenant/roles')
      .send({
        name: 'Support Lead',
        description: 'Runs the inbox.',
        permissions: ['inbox:read', 'inbox:reply'],
      });
    expect(res.status).toBe(201);
    roles.support = res.body.data.id;
    expect(res.body.data).toMatchObject({
      name: 'Support Lead',
      system: false,
      permissions: ['inbox:read', 'inbox:reply'],
    });

    expect(
      (
        await as('owner')
          .post('/v1/tenant/roles')
          .send({ name: 'Bad', permissions: ['inbox:fly'] })
      ).status,
    ).toBe(422);
    expect(
      (await as('owner').post('/v1/tenant/roles').send({ name: 'editor', permissions: [] })).status,
    ).toBe(422);
    expect(
      (await as('owner').post('/v1/tenant/roles').send({ name: 'support lead', permissions: [] })).status,
    ).toBe(422);
  });

  it('keeps built-in roles read-only', async () => {
    expect((await as('owner').patch('/v1/tenant/roles/EDITOR').send({ name: 'Writer' })).status).toBe(409);
    expect((await as('owner').delete('/v1/tenant/roles/OWNER')).status).toBe(409);
  });

  it('keeps a workspace’s roles to itself', async () => {
    expect((await as('stranger').get(`/v1/tenant/roles/${roles.support}`)).status).toBe(404);
    expect((await as('stranger').get('/v1/tenant/roles')).body.data).toHaveLength(3);
    const invite = await as('stranger')
      .post('/v1/tenant/team')
      .send({ email: email('nope'), firstName: 'No', lastName: 'Pe', role: roles.support });
    expect(invite.status).toBe(404);
  });
});

describe('holding a custom role', () => {
  it('invites somebody straight into it', async () => {
    const res = await as('owner')
      .post('/v1/tenant/team')
      .send({ email: email('invitee'), firstName: 'In', lastName: 'Vitee', role: roles.support });
    expect(res.status).toBe(201);
    expect(res.body.data).toMatchObject({
      roleId: roles.support,
      roleName: 'Support Lead',
      customRole: true,
    });
  });

  it('can do exactly what the role says', async () => {
    await addMember(tenants.home, 'agent', { customRoleId: roles.support });
    const user = await signIn('agent');
    expect(user.permissions).toEqual(['inbox:read', 'inbox:reply']);
    expect(user.roleName).toBe('Support Lead');
    expect((await as('agent').get('/v1/inbox/counts')).status).toBe(200);
    expect((await as('agent').get('/v1/reports')).status).toBe(403);
    expect((await as('agent').get('/v1/tenant/overview')).status).toBe(403);
  });

  it('follows the role when it is edited, on the next request', async () => {
    const res = await as('owner')
      .patch(`/v1/tenant/roles/${roles.support}`)
      .send({ permissions: ['inbox:read', 'inbox:reply', 'reports:read'] });
    expect(res.status).toBe(200);
    expect((await as('agent').get('/v1/reports')).status).toBe(200);
  });

  it('shows what one person can do, and from which role', async () => {
    const res = await as('owner').get(`/v1/tenant/team/${people.agent.id}/access`);
    expect(res.status).toBe(200);
    expect(res.body.data.role).toEqual({ id: roles.support, name: 'Support Lead', system: false });
    const inbox = res.body.data.resources.find((r) => r.key === 'inbox');
    expect(inbox.actions.find((a) => a.permission === 'inbox:reply').via).toEqual(['Support Lead']);
    expect(inbox.actions.find((a) => a.permission === 'inbox:update').via).toEqual([]);
  });

  it('lists the team with the role that decides their access', async () => {
    const res = await as('owner').get('/v1/tenant/team');
    const agent = res.body.data.find((m) => m.id === people.agent.id);
    expect(agent).toMatchObject({ roleId: roles.support, roleName: 'Support Lead' });
  });
});

describe('nobody grants what they do not hold', () => {
  beforeAll(async () => {
    const admin = await as('owner')
      .post('/v1/tenant/roles')
      .send({ name: 'Team admin', permissions: ['team:read', 'team:manage', 'inbox:read', 'inbox:reply'] });
    roles.teamAdmin = admin.body.data.id;
    const helper = await as('owner')
      .post('/v1/tenant/roles')
      .send({ name: 'Inbox helper', permissions: ['inbox:read'] });
    roles.helper = helper.body.data.id;
    await addMember(tenants.home, 'lead', { customRoleId: roles.teamAdmin });
    await addMember(tenants.home, 'junior', { customRoleId: roles.helper });
    await signIn('lead');
  });

  it('refuses a role with permissions beyond the maker’s own', async () => {
    const res = await as('lead')
      .post('/v1/tenant/roles')
      .send({ name: 'Money', permissions: ['billing:read'] });
    expect(res.status).toBe(403);
    expect(res.body.error.details).toEqual({ beyond: ['billing:read'] });
  });

  it('refuses to make anybody an Owner', async () => {
    const res = await as('lead').patch(`/v1/tenant/team/${people.junior.id}/role`).send({ role: 'OWNER' });
    expect(res.status).toBe(403);
  });

  it('refuses to change or remove someone who can do more', async () => {
    expect(
      (await as('lead').patch(`/v1/tenant/team/${people.editor.id}/role`).send({ role: roles.helper }))
        .status,
    ).toBe(403);
    expect((await as('lead').delete(`/v1/tenant/team/${people.owner.id}`)).status).toBe(403);
  });

  it('allows what is within their own access', async () => {
    const res = await as('lead')
      .patch(`/v1/tenant/team/${people.junior.id}/role`)
      .send({ role: roles.support });
    // Support Lead now includes reports:read, which the lead does not hold.
    expect(res.status).toBe(403);
    const ok = await as('lead')
      .post('/v1/tenant/roles')
      .send({ name: 'Inbox replier', permissions: ['inbox:read', 'inbox:reply'] });
    expect(ok.status).toBe(201);
    roles.replier = ok.body.data.id;
    const moved = await as('lead')
      .patch(`/v1/tenant/team/${people.junior.id}/role`)
      .send({ role: roles.replier });
    expect(moved.status).toBe(200);
    expect(moved.body.data.roleName).toBe('Inbox replier');
  });
});

describe('deleting a role', () => {
  it('refuses while somebody holds it, then allows', async () => {
    const busy = await as('owner').delete(`/v1/tenant/roles/${roles.support}`);
    expect(busy.status).toBe(409);
    expect(busy.body.error.details).toEqual({ holders: 2 });
    // Inbox helper was freed when the junior moved on.
    expect((await as('owner').delete(`/v1/tenant/roles/${roles.helper}`)).status).toBe(200);
    await as('owner').patch(`/v1/tenant/team/${people.agent.id}/role`).send({ role: 'EDITOR' });
    const invitee = (await as('owner').get('/v1/tenant/team')).body.data.find(
      (m) => m.email === email('invitee'),
    );
    await as('owner').delete(`/v1/tenant/team/${invitee.id}`);
    expect((await as('owner').delete(`/v1/tenant/roles/${roles.support}`)).status).toBe(200);

    const audit = await runAsSystem('audit', () =>
      prisma.auditLog.findMany({ where: { tenantId: tenants.home.id }, select: { action: true } }),
    );
    const actions = new Set(audit.map((a) => a.action));
    for (const action of ['tenant.role_created', 'tenant.role_updated', 'tenant.role_deleted']) {
      expect(actions).toContain(action);
    }
  });
});
