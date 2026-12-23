import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { TENANT_PERMISSIONS, tenantRolePermissions } from '../../src/config/tenant-access.js';
import { hashPassword } from '../../src/lib/crypto.js';
import { prisma } from '../../src/lib/prisma.js';
import { runAsSystem } from '../../src/lib/tenant-scope.js';
import { versionData } from '../helpers/plan-version.js';

/**
 * Phase 40.5 — workspace routes check permissions, read fresh.
 *
 * 1. Signing in, and `/auth/me`, carry the member's permissions.
 * 2. A route answers 403 naming the permission that is missing.
 * 3. Access is read from the database on every request: a role change or a
 *    removal counts on the next click, not when the token runs out.
 * 4. The workspace catalogue sits in its own namespace in `permissions`, with
 *    the built-in roles' rows written from code.
 */

const { createApp } = await import('../../src/app.js');
const { syncAdminCatalogue } = await import('../../src/services/admin-access.service.js');
const { syncTenantCatalogue } = await import('../../src/services/tenant-access.service.js');

const app = createApp();
const suffix = Date.now();
const PASSWORD = 'correct-horse-battery-staple';
const people = {};
const tokens = {};
const cleanup = { tenants: [], plans: [] };

const email = (who) => `tp-${who}-${suffix}@test.dev`;
const as = (token) => ({
  get: (path) => request(app).get(path).set('Authorization', `Bearer ${token}`),
});

beforeAll(async () => {
  await syncAdminCatalogue();
  await syncTenantCatalogue();
  const passwordHash = await hashPassword(PASSWORD);
  await runAsSystem('tenant permission fixtures', async () => {
    const plan = await prisma.plan.create({
      data: { key: `tp-plan-${suffix}`, name: 'Permissions Plan', currency: 'INR' },
    });
    cleanup.plans.push(plan.id);
    const version = await prisma.planVersion.create({
      data: versionData({
        planId: plan.id,
        version: 1,
        isCurrent: true,
        monthlyPriceMinor: 100_000,
        maxTeamMembers: 10,
        features: { api_access: true, reports_pdf: true },
      }), include: { limits: true },
    });
    const tenant = await prisma.tenant.create({
      data: { slug: `tp-co-${suffix}`, name: 'Permissions Co', status: 'ACTIVE', contactEmail: email('co') },
    });
    cleanup.tenants.push(tenant.id);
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
      ['developer', 'DEVELOPER'],
      ['leaver', 'EDITOR'],
    ]) {
      people[who] = await prisma.tenantUser.create({
        data: {
          tenantId: tenant.id,
          email: email(who),
          passwordHash,
          firstName: who,
          lastName: 'Test',
          role,
          status: 'ACTIVE',
        },
      });
    }
  });
  for (const who of Object.keys(people)) {
    const res = await request(app).post('/v1/auth/login').send({ email: email(who), password: PASSWORD });
    expect(res.status, who).toBe(200);
    tokens[who] = res.body.accessToken;
    people[who].signIn = res.body.user;
  }
}, 60_000);

afterAll(async () => {
  await runAsSystem('tenant permission teardown', async () => {
    await prisma.tenant.deleteMany({ where: { id: { in: cleanup.tenants } } });
    await prisma.planVersion.deleteMany({ where: { planId: { in: cleanup.plans } } });
    await prisma.plan.deleteMany({ where: { id: { in: cleanup.plans } } });
  });
});

describe('what the dashboard is told', () => {
  it('sends the permissions with the sign-in', () => {
    expect(people.owner.signIn.permissions).toEqual([...TENANT_PERMISSIONS].sort());
    expect(people.editor.signIn.permissions).toEqual([...tenantRolePermissions('EDITOR')].sort());
    expect(people.editor.signIn.permissions).not.toContain('billing:read');
  });

  it('sends them from /auth/me too', async () => {
    const res = await as(tokens.developer).get('/v1/auth/me');
    expect(res.status).toBe(200);
    expect(res.body.permissions).toEqual([...tenantRolePermissions('DEVELOPER')].sort());
  });
});

describe('routes check permissions', () => {
  it('names the missing permission', async () => {
    const res = await as(tokens.editor).get('/v1/billing/invoices');
    expect(res.status).toBe(403);
    expect(res.body.error.details).toEqual({ missing: ['billing:read'] });
  });

  it.each([
    ['owner', '/v1/billing/subscription', 200],
    ['developer', '/v1/billing/subscription', 403],
    ['editor', '/v1/reports', 200],
    ['developer', '/v1/reports', 403],
    ['developer', '/v1/api-keys', 200],
    ['editor', '/v1/api-keys', 403],
    ['editor', '/v1/webhooks', 403],
    ['developer', '/v1/webhooks', 200],
    ['editor', '/v1/tenant/overview', 200],
    ['developer', '/v1/tenant/team', 200],
  ])('%s → GET %s → %i', async (who, path, status) => {
    expect((await as(tokens[who]).get(path)).status).toBe(status);
  });
});

describe('access is read fresh', () => {
  it('honours a role change on the next request', async () => {
    expect((await as(tokens.editor).get('/v1/api-keys')).status).toBe(403);
    await runAsSystem('promote', () =>
      prisma.tenantUser.update({ where: { id: people.editor.id }, data: { role: 'DEVELOPER' } }),
    );
    expect((await as(tokens.editor).get('/v1/api-keys')).status).toBe(200);
    expect((await as(tokens.editor).get('/v1/reports')).status).toBe(403);
  });

  it('treats a removed member as signed out', async () => {
    expect((await as(tokens.leaver).get('/v1/tenant/overview')).status).toBe(200);
    await runAsSystem('remove', () =>
      prisma.tenantUser.update({ where: { id: people.leaver.id }, data: { deletedAt: new Date() } }),
    );
    expect((await as(tokens.leaver).get('/v1/tenant/overview')).status).toBe(401);
    expect((await as(tokens.leaver).get('/v1/auth/me')).status).toBe(401);
  });
});

describe('the catalogue in the database', () => {
  it('keeps workspace permissions apart, with the built-in roles written from code', async () => {
    const { rows, editor } = await runAsSystem('read catalogue', async () => ({
      rows: await prisma.permission.findMany({ where: { side: 'TENANT' }, select: { key: true } }),
      editor: await prisma.role.findUnique({
        where: { side_key: { side: 'TENANT', key: 'tenant_editor' } },
        select: { name: true, permissions: { select: { permission: { select: { key: true, side: true } } } } },
      }),
    }));
    expect(rows.map((row) => row.key).sort()).toEqual([...TENANT_PERMISSIONS].sort());
    expect(editor.name).toBe('Editor');
    expect(editor.permissions.map((p) => p.permission.key).sort()).toEqual(
      [...tenantRolePermissions('EDITOR')].sort(),
    );
    expect(editor.permissions.every((p) => p.permission.side === 'TENANT')).toBe(true);
  });
});
