import fs from 'node:fs';
import path from 'node:path';

import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createApp } from '../../src/app.js';
import { FEATURE_FLAGS, FEATURE_KEYS, PLAN_QUOTAS } from '../../src/config/feature-flags.js';
import { hashPassword } from '../../src/lib/crypto.js';
import { prisma } from '../../src/lib/prisma.js';
import { runWithContext } from '../../src/lib/request-context.js';
import { runAsSystem } from '../../src/lib/tenant-scope.js';
import { assertFeature, getQuota, hasFeature } from '../../src/services/plan.service.js';

/**
 * Phase 5, module 5.10 — feature gating and plan versioning.
 *
 * The two things that would actually hurt: a plan edit that silently re-prices
 * existing customers, and a feature check that grants something the customer
 * has not paid for.
 */

const app = createApp();
const suffix = Date.now();
const PASSWORD = 'correct-horse-battery-staple';

let superAdmin;
let sales;
const cleanup = { plans: [], tenants: [] };

const login = async (email) =>
  (await request(app).post('/v1/auth/admin/login').send({ email, password: PASSWORD })).body.accessToken;

async function createPlanViaApi(token, overrides = {}) {
  const res = await request(app)
    .post('/v1/admin/plans')
    .set('Authorization', `Bearer ${token}`)
    .send({
      key: `plan-${Math.random().toString(36).slice(2, 10)}`,
      name: 'Test Plan',
      pricing: { monthlyPriceMinor: 1_000_000, yearlyPriceMinor: 10_000_000 },
      quotas: { maxAgents: 3, monthlyMessageQuota: 5000 },
      features: { website_widget: true, api_access: true },
      ...overrides,
    });

  if (res.body?.data?.id) cleanup.plans.push(res.body.data.id);
  return res;
}

/** A tenant subscribed to a specific plan version. */
async function subscribeTenant(planId, planVersionId) {
  const tenant = await runAsSystem('fixture', () =>
    prisma.tenant.create({
      data: {
        slug: `plan-tenant-${Math.random().toString(36).slice(2, 10)}`,
        name: 'Plan Tenant',
        status: 'ACTIVE',
        contactEmail: `pt-${Math.random().toString(36).slice(2, 10)}@test.dev`,
      },
    }),
  );
  cleanup.tenants.push(tenant.id);

  await runAsSystem('fixture', () =>
    prisma.subscription.create({
      data: {
        tenantId: tenant.id,
        planId,
        planVersionId,
        status: 'ACTIVE',
        amountMinor: 1_000_000,
        currentPeriodStart: new Date(),
        currentPeriodEnd: new Date(Date.now() + 30 * 86_400_000),
      },
    }),
  );

  return tenant;
}

/** Feature checks read the request context, so tests must supply one. */
const asTenantRequest = (tenantId, fn) =>
  runWithContext({ tenantId, actorType: 'TENANT_USER', requestId: 'test' }, async () => fn());

beforeAll(async () => {
  const passwordHash = await hashPassword(PASSWORD);

  await runAsSystem('plan test fixtures', async () => {
    superAdmin = await prisma.adminStaff.create({
      data: {
        email: `p-super-${suffix}@test.dev`,
        passwordHash,
        firstName: 'Su',
        lastName: 'Per',
        role: 'SUPER_ADMIN',
        status: 'ACTIVE',
      },
    });
    sales = await prisma.adminStaff.create({
      data: {
        email: `p-sales-${suffix}@test.dev`,
        passwordHash,
        firstName: 'Sal',
        lastName: 'Es',
        role: 'SALES',
        status: 'ACTIVE',
      },
    });
  });
});

afterAll(async () => {
  await runAsSystem('plan test teardown', async () => {
    await prisma.tenant.deleteMany({ where: { id: { in: cleanup.tenants } } });
    await prisma.planVersion.deleteMany({ where: { planId: { in: cleanup.plans } } });
    await prisma.plan.deleteMany({ where: { id: { in: cleanup.plans } } });
    await prisma.adminStaff.deleteMany({
      where: { id: { in: [superAdmin?.id, sales?.id].filter(Boolean) } },
    });
  });
});

// -----------------------------------------------------------------------------

describe('the feature registry (modules 5.03, 5.11)', () => {
  it('documents every flag that exists in code', () => {
    // The registry is the source of truth; the doc is generated from it. This
    // fails the build if somebody adds a flag and forgets to describe it.
    const doc = fs.readFileSync(path.resolve(import.meta.dirname, '../../docs/feature-flags.md'), 'utf8');

    const undocumented = FEATURE_KEYS.filter((key) => !doc.includes(`\`${key}\``));
    expect(
      undocumented,
      `These flags exist in src/config/feature-flags.js but are not in docs/feature-flags.md: ${undocumented.join(', ')}`,
    ).toEqual([]);
  });

  it('has no duplicate keys', () => {
    expect(new Set(FEATURE_KEYS).size).toBe(FEATURE_KEYS.length);
  });

  it('describes every flag it lists', () => {
    for (const flag of FEATURE_FLAGS) {
      expect(flag.label, `${flag.key} has no label`).toBeTruthy();
      expect(flag.description, `${flag.key} has no description`).toBeTruthy();
      expect(flag.group, `${flag.key} has no group`).toBeTruthy();
    }
  });

  it('serves the registry to the Admin UI so the two cannot disagree', async () => {
    const token = await login(sales.email);
    const res = await request(app).get('/v1/admin/plans/registry').set('Authorization', `Bearer ${token}`);

    expect(res.status).toBe(200);
    expect(res.body.features.map((f) => f.key)).toEqual(FEATURE_KEYS);
    expect(res.body.quotas.map((q) => q.key)).toEqual(PLAN_QUOTAS.map((q) => q.key));
  });
});

describe('plan CRUD (modules 5.01, 5.02, 5.04)', () => {
  it('creates a plan with version 1', async () => {
    const token = await login(superAdmin.email);
    const res = await createPlanViaApi(token, { name: 'Starter Test' });

    expect(res.status).toBe(201);
    expect(res.body.data.currentVersion.version).toBe(1);
    expect(res.body.data.currentVersion.pricing.monthlyPriceMinor).toBe(1_000_000);
    expect(res.body.data.currentVersion.quotas.maxAgents).toBe(3);
  });

  it('starts every unspecified flag off, so a new plan grants nothing by accident', async () => {
    const token = await login(superAdmin.email);
    const res = await createPlanViaApi(token, { features: { website_widget: true } });

    const features = res.body.data.currentVersion.features;
    expect(features.website_widget).toBe(true);
    // Every other registry key present and false — not merely absent.
    expect(Object.keys(features).sort()).toEqual([...FEATURE_KEYS].sort());
    expect(features.voice_calls).toBe(false);
    expect(features.ssh_access).toBe(false);
  });

  it('rejects a misspelled feature key instead of storing it', async () => {
    const token = await login(superAdmin.email);
    const res = await createPlanViaApi(token, { features: { whatapp: true } });

    expect(res.status).toBe(422);
    expect(JSON.stringify(res.body.error.details)).toMatch(/Unknown feature key/);
  });

  it('rejects an unknown quota key', async () => {
    const token = await login(superAdmin.email);
    const res = await createPlanViaApi(token, { quotas: { maxRobots: 5 } });

    expect(res.status).toBe(422);
  });

  it('rejects a fractional price', async () => {
    const token = await login(superAdmin.email);
    const res = await createPlanViaApi(token, { pricing: { monthlyPriceMinor: 1000.5 } });

    expect(res.status).toBe(422);
  });

  it('rejects a duplicate plan key', async () => {
    const token = await login(superAdmin.email);
    const key = `dupe-${suffix}`;

    await createPlanViaApi(token, { key });
    const second = await createPlanViaApi(token, { key });

    expect(second.status).toBe(409);
  });
});

describe('access control', () => {
  it('lets Sales read the price list', async () => {
    const token = await login(sales.email);
    const res = await request(app).get('/v1/admin/plans').set('Authorization', `Bearer ${token}`);
    expect(res.status).toBe(200);
  });

  it('refuses to let Sales move a price', async () => {
    const token = await login(sales.email);
    const res = await createPlanViaApi(token);
    expect(res.status).toBe(403);
  });
});

describe('versioning (module 5.05)', () => {
  it('edits in place while nobody is subscribed', async () => {
    const token = await login(superAdmin.email);
    const created = await createPlanViaApi(token);

    const res = await request(app)
      .patch(`/v1/admin/plans/${created.body.data.id}/pricing`)
      .set('Authorization', `Bearer ${token}`)
      .send({ pricing: { monthlyPriceMinor: 2_000_000 } });

    expect(res.status).toBe(200);
    // Still v1 — drafting a plan should not litter the history.
    expect(res.body.data.currentVersion.version).toBe(1);
    expect(res.body.data.currentVersion.pricing.monthlyPriceMinor).toBe(2_000_000);
    expect(res.body.data.versionHistory).toHaveLength(1);
  });

  it('creates a new version once somebody is subscribed', async () => {
    const token = await login(superAdmin.email);
    const created = await createPlanViaApi(token);
    await subscribeTenant(created.body.data.id, created.body.data.currentVersion.id);

    const res = await request(app)
      .patch(`/v1/admin/plans/${created.body.data.id}/pricing`)
      .set('Authorization', `Bearer ${token}`)
      .send({ pricing: { monthlyPriceMinor: 9_999_900 } });

    expect(res.status).toBe(200);
    expect(res.body.data.currentVersion.version).toBe(2);
    expect(res.body.data.versionHistory).toHaveLength(2);
  });

  it('leaves the existing subscriber on the terms they agreed to', async () => {
    const token = await login(superAdmin.email);
    const created = await createPlanViaApi(token, {
      pricing: { monthlyPriceMinor: 1_000_000 },
      features: { website_widget: true, whatsapp: false },
      quotas: { monthlyMessageQuota: 5000 },
    });

    const tenant = await subscribeTenant(created.body.data.id, created.body.data.currentVersion.id);

    // The plan is re-priced and a feature is added, after they subscribed.
    await request(app)
      .patch(`/v1/admin/plans/${created.body.data.id}/pricing`)
      .set('Authorization', `Bearer ${token}`)
      .send({
        pricing: { monthlyPriceMinor: 5_000_000 },
        features: { whatsapp: true },
        quotas: { monthlyMessageQuota: 50_000 },
      })
      .expect(200);

    await asTenantRequest(tenant.id, async () => {
      // They do not get the new feature…
      expect(await hasFeature(tenant.id, 'whatsapp')).toBe(false);
      // …and they keep the quota they signed up for.
      expect(await getQuota(tenant.id, 'monthlyMessageQuota')).toBe(5000);
      // …and what they already had still works.
      expect(await hasFeature(tenant.id, 'website_widget')).toBe(true);
    });
  });

  it('carries unchanged fields forward into the new version', async () => {
    const token = await login(superAdmin.email);
    const created = await createPlanViaApi(token, {
      pricing: { monthlyPriceMinor: 1_000_000, setupFeeMinor: 7_777_700 },
      quotas: { maxAgents: 9 },
    });
    await subscribeTenant(created.body.data.id, created.body.data.currentVersion.id);

    const res = await request(app)
      .patch(`/v1/admin/plans/${created.body.data.id}/pricing`)
      .set('Authorization', `Bearer ${token}`)
      .send({ pricing: { monthlyPriceMinor: 2_000_000 } });

    expect(res.body.data.currentVersion.version).toBe(2);
    // Untouched values must not silently reset to defaults.
    expect(res.body.data.currentVersion.pricing.setupFeeMinor).toBe(7_777_700);
    expect(res.body.data.currentVersion.quotas.maxAgents).toBe(9);
  });

  it('does not create a version for a no-op edit', async () => {
    const token = await login(superAdmin.email);
    const created = await createPlanViaApi(token, { pricing: { monthlyPriceMinor: 1_000_000 } });
    await subscribeTenant(created.body.data.id, created.body.data.currentVersion.id);

    const res = await request(app)
      .patch(`/v1/admin/plans/${created.body.data.id}/pricing`)
      .set('Authorization', `Bearer ${token}`)
      .send({ pricing: { monthlyPriceMinor: 1_000_000 } });

    expect(res.body.data.currentVersion.version).toBe(1);
  });

  it('records why a version was created', async () => {
    const token = await login(superAdmin.email);
    const created = await createPlanViaApi(token);
    await subscribeTenant(created.body.data.id, created.body.data.currentVersion.id);

    await request(app)
      .patch(`/v1/admin/plans/${created.body.data.id}/pricing`)
      .set('Authorization', `Bearer ${token}`)
      .send({ pricing: { monthlyPriceMinor: 3_000_000 } });

    const audit = await runAsSystem('verify', () =>
      prisma.auditLog.findFirst({
        where: { action: 'plan.version_created' },
        orderBy: { createdAt: 'desc' },
      }),
    );

    expect(audit.reason).toMatch(/live subscription/i);
  });
});

describe('feature gating (module 5.09)', () => {
  it('grants what the plan grants', async () => {
    const token = await login(superAdmin.email);
    const created = await createPlanViaApi(token, {
      features: { website_widget: true, voice_calls: false },
    });
    const tenant = await subscribeTenant(created.body.data.id, created.body.data.currentVersion.id);

    await asTenantRequest(tenant.id, async () => {
      expect(await hasFeature(tenant.id, 'website_widget')).toBe(true);
      expect(await hasFeature(tenant.id, 'voice_calls')).toBe(false);
    });
  });

  it('grants nothing at all without an active subscription', async () => {
    const tenant = await runAsSystem('fixture', () =>
      prisma.tenant.create({
        data: {
          slug: `no-sub-${suffix}`,
          name: 'No Subscription',
          status: 'ACTIVE',
          contactEmail: `nosub-${suffix}@test.dev`,
        },
      }),
    );
    cleanup.tenants.push(tenant.id);

    await asTenantRequest(tenant.id, async () => {
      // Not "the defaults of some plan" — nothing. A non-paying account must
      // lose capability rather than fall back to a free tier nobody defined.
      for (const key of FEATURE_KEYS) {
        expect(await hasFeature(tenant.id, key), `${key} should be denied`).toBe(false);
      }
      expect(await getQuota(tenant.id, 'monthlyMessageQuota')).toBe(0);
    });
  });

  it('stops granting when the subscription is cancelled', async () => {
    const token = await login(superAdmin.email);
    const created = await createPlanViaApi(token, { features: { website_widget: true } });
    const tenant = await subscribeTenant(created.body.data.id, created.body.data.currentVersion.id);

    await asTenantRequest(tenant.id, async () => {
      expect(await hasFeature(tenant.id, 'website_widget')).toBe(true);
    });

    await runAsSystem('cancel the subscription', () =>
      prisma.subscription.updateMany({ where: { tenantId: tenant.id }, data: { status: 'CANCELLED' } }),
    );

    // A fresh request context — the memo is per request, so this is a real re-read.
    await asTenantRequest(tenant.id, async () => {
      expect(await hasFeature(tenant.id, 'website_widget')).toBe(false);
    });
  });

  it('denies an unknown feature key rather than defaulting to allow', async () => {
    const token = await login(superAdmin.email);
    const created = await createPlanViaApi(token, { features: { website_widget: true } });
    const tenant = await subscribeTenant(created.body.data.id, created.body.data.currentVersion.id);

    await asTenantRequest(tenant.id, async () => {
      expect(await hasFeature(tenant.id, 'teleportation')).toBe(false);
    });
  });

  it('assertFeature raises 402, not 403, so the UI can offer an upgrade', async () => {
    const token = await login(superAdmin.email);
    const created = await createPlanViaApi(token, { features: { voice_calls: false } });
    const tenant = await subscribeTenant(created.body.data.id, created.body.data.currentVersion.id);

    await asTenantRequest(tenant.id, async () => {
      const error = await assertFeature(tenant.id, 'voice_calls').catch((e) => e);
      expect(error.status).toBe(402);
      expect(error.code).toBe('FEATURE_NOT_IN_PLAN');
      expect(error.details.featureKey).toBe('voice_calls');
    });
  });

  it('memoises within a request but not across requests', async () => {
    const token = await login(superAdmin.email);
    const created = await createPlanViaApi(token, { features: { website_widget: true } });
    const tenant = await subscribeTenant(created.body.data.id, created.body.data.currentVersion.id);

    await asTenantRequest(tenant.id, async () => {
      expect(await hasFeature(tenant.id, 'website_widget')).toBe(true);

      // Changed underneath, mid-request. The memo means this request keeps a
      // consistent view — which is the point — but the next one must not.
      await runAsSystem('change the plan mid-request', () =>
        prisma.subscription.updateMany({
          where: { tenantId: tenant.id },
          data: { status: 'CANCELLED' },
        }),
      );

      expect(await hasFeature(tenant.id, 'website_widget')).toBe(true);
    });

    await asTenantRequest(tenant.id, async () => {
      expect(await hasFeature(tenant.id, 'website_widget')).toBe(false);
    });
  });
});

describe('the public pricing table (module 5.06)', () => {
  it('is readable without authentication', async () => {
    const res = await request(app).get('/v1/plans');
    expect(res.status).toBe(200);
    expect(Array.isArray(res.body.plans)).toBe(true);
  });

  it('lists feature rows from the registry, in registry order', async () => {
    const res = await request(app).get('/v1/plans');
    expect(res.body.features.map((f) => f.key)).toEqual(FEATURE_KEYS);
  });

  it('hides private plans from prospects', async () => {
    const token = await login(superAdmin.email);
    const created = await createPlanViaApi(token, {
      key: `private-${suffix}`,
      name: 'Private Plan',
      isPublic: false,
    });

    const res = await request(app).get('/v1/plans');
    expect(res.body.plans.some((p) => p.id === created.body.data.id)).toBe(false);
  });

  it('shows only the current version, never a superseded price', async () => {
    const token = await login(superAdmin.email);
    const created = await createPlanViaApi(token, {
      key: `public-${suffix}`,
      name: 'Public Plan',
      pricing: { monthlyPriceMinor: 1_000_000 },
    });
    await subscribeTenant(created.body.data.id, created.body.data.currentVersion.id);

    await request(app)
      .patch(`/v1/admin/plans/${created.body.data.id}/pricing`)
      .set('Authorization', `Bearer ${token}`)
      .send({ pricing: { monthlyPriceMinor: 4_444_400 } })
      .expect(200);

    const res = await request(app).get('/v1/plans');
    const plan = res.body.plans.find((p) => p.id === created.body.data.id);

    expect(plan.pricing.monthlyPriceMinor).toBe(4_444_400);
  });
});

describe('archiving', () => {
  it('retains existing subscribers rather than cutting them off', async () => {
    const token = await login(superAdmin.email);
    const created = await createPlanViaApi(token, { features: { website_widget: true } });
    const tenant = await subscribeTenant(created.body.data.id, created.body.data.currentVersion.id);

    const res = await request(app)
      .delete(`/v1/admin/plans/${created.body.data.id}`)
      .set('Authorization', `Bearer ${token}`)
      .send({ reason: 'Replaced by the 2027 price list' });

    expect(res.status).toBe(200);
    expect(res.body.liveSubscribersRetained).toBe(1);

    // Their entitlements are untouched — retiring a plan is a sales decision,
    // not a reason to break a paying customer.
    await asTenantRequest(tenant.id, async () => {
      expect(await hasFeature(tenant.id, 'website_widget')).toBe(true);
    });
  });

  it('removes it from the public pricing table', async () => {
    const token = await login(superAdmin.email);
    const created = await createPlanViaApi(token, { key: `retire-${suffix}` });

    await request(app)
      .delete(`/v1/admin/plans/${created.body.data.id}`)
      .set('Authorization', `Bearer ${token}`)
      .send({ reason: 'Discontinued' })
      .expect(200);

    const res = await request(app).get('/v1/plans');
    expect(res.body.plans.some((p) => p.id === created.body.data.id)).toBe(false);
  });
});
