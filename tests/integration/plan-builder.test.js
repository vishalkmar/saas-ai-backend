import { afterAll, describe, expect, it } from 'vitest';

import { prisma } from '../../src/lib/prisma.js';
import { runAsSystem } from '../../src/lib/tenant-scope.js';
import { createAddOn, listAddOns, updateAddOn } from '../../src/services/add-on.service.js';
import { createPlan, getPlan, updatePlanPricing, versionColumns } from '../../src/services/plan.service.js';
import { syncStandardPlans } from '../../src/services/standard-plans.service.js';

/**
 * Phase 48.6 — plans built from admin: limits as rows, terms that add up, the
 * old columns kept in step, version history, add-ons and the standard plans.
 */
const suffix = String(Date.now()).slice(-9);
const cleanup = { plans: [], addOns: [], tenants: [] };

afterAll(async () => {
  await runAsSystem('plan builder teardown', async () => {
    await prisma.tenant.deleteMany({ where: { id: { in: cleanup.tenants } } });
    await prisma.addOn.deleteMany({ where: { id: { in: cleanup.addOns } } });
    await prisma.planVersion.deleteMany({ where: { planId: { in: cleanup.plans } } });
    await prisma.plan.deleteMany({ where: { id: { in: cleanup.plans } } });
  });
}, 60_000);

const base = (key) => ({ key: `pb-${key}-${suffix}`, name: `PB ${key}`, currency: 'INR', isPublic: false, isActive: true, sortOrder: 9 });

describe('building a plan', () => {
  it('publishes limits as rows and keeps the old columns saying the same', async () => {
    const plan = await createPlan({
      ...base('scale'),
      pricing: { monthlyPriceMinor: 100_000, yearlyPriceMinor: 1_000_000 },
      features: { whatsapp: true },
      limits: [
        { key: 'ai_agents', value: 3 },
        { key: 'storage_bytes', value: 5 * 1024 ** 3 },
        { key: 'messages_per_period', value: 10_000, mode: 'OVERAGE', overagePriceMinor: 400, overageUnit: 1000 },
        { key: 'call_minutes_per_period', unlimited: true },
      ],
    });
    cleanup.plans.push(plan.id);

    const limits = Object.fromEntries(plan.currentVersion.limits.map((limit) => [limit.key, limit]));
    expect(limits.ai_agents).toMatchObject({ value: 3, unlimited: false, label: 'AI agents', group: 'build' });
    expect(limits.messages_per_period).toMatchObject({ mode: 'OVERAGE', overagePriceMinor: 400, overageUnit: 1000 });

    const version = await runAsSystem('read version', () =>
      prisma.planVersion.findFirst({ where: { planId: plan.id, isCurrent: true }, include: { limits: true } }),
    );
    // The old field names, still in responses, are worked out from the limits (48.18).
    expect({ ...versionColumns(version).quotas, overagePer1kMessagesMinor: versionColumns(version).overagePer1kMessagesMinor }).toMatchObject({
      maxAgents: 3,
      storageMbQuota: 5 * 1024,
      monthlyMessageQuota: 10_000,
      overagePer1kMessagesMinor: 400,
      monthlyCallMinutes: 1_000_000_000,
    });
  });

  it('refuses terms that do not add up', async () => {
    await expect(
      createPlan({ ...base('dear'), pricing: { monthlyPriceMinor: 1000, yearlyPriceMinor: 20_000 } }),
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
    await expect(
      createPlan({
        ...base('freebill'),
        pricing: { monthlyPriceMinor: 0, yearlyPriceMinor: 0 },
        limits: [{ key: 'messages_per_period', value: 100, mode: 'OVERAGE', overagePriceMinor: 100 }],
      }),
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR', message: 'These plan terms do not add up.' });
  });

  it('keeps people on their version and records what changed, by whom, with subscribers', async () => {
    const plan = await createPlan({ ...base('live'), pricing: { monthlyPriceMinor: 50_000, yearlyPriceMinor: 500_000 }, limits: [{ key: 'bots', value: 2 }] });
    cleanup.plans.push(plan.id);
    await runAsSystem('subscriber', async () => {
      const tenant = await prisma.tenant.create({ data: { slug: `pb-t-${suffix}`, name: 'PB T', status: 'ACTIVE', contactEmail: `pbt-${suffix}@test.dev` } });
      cleanup.tenants.push(tenant.id);
      await prisma.subscription.create({
        data: {
          tenantId: tenant.id,
          planId: plan.id,
          planVersionId: plan.currentVersion.id,
          status: 'ACTIVE',
          billingCycle: 'YEARLY',
          amountMinor: 500_000,
          currentPeriodStart: new Date(),
          currentPeriodEnd: new Date(Date.now() + 365 * 86_400_000),
        },
      });
    });

    await updatePlanPricing(plan.id, { pricing: { monthlyPriceMinor: 60_000 }, limits: [{ key: 'bots', value: 5 }] });
    const after = await getPlan(plan.id);

    expect([after.subscribers, after.mrrMinor]).toEqual([1, Math.round(500_000 / 12)]);
    const [v2, v1] = after.versions;
    expect([v2.version, v2.isCurrent, v2.subscribers, v1.subscribers]).toEqual([2, true, 0, 1]);
    expect(v2.changes).toEqual(
      expect.arrayContaining([
        { field: 'monthlyPriceMinor', label: 'Monthly price', before: 50_000, after: 60_000 },
        { field: 'limits.bots', label: 'Bots', before: '2', after: '5' },
      ]),
    );
    expect(v1.changes).toEqual([]);
  });
});

describe('add-ons', () => {
  it('sells extra room on limits that can grow, and is switched off rather than deleted', async () => {
    const addOn = await createAddOn({ key: `storage-10gb-${suffix}`, name: '+10 GB', limitKey: 'storage_bytes', amount: 10 * 1024 ** 3, priceMinor: 99_900 });
    cleanup.addOns.push(addOn.id);
    expect(addOn).toMatchObject({ limitLabel: 'Storage', unit: 'bytes', amount: 10 * 1024 ** 3, isActive: true, owners: 0 });

    await expect(
      createAddOn({ key: `bigfile-${suffix}`, name: 'Bigger files', limitKey: 'max_file_bytes', amount: 1, priceMinor: 1 }),
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
    await expect(createAddOn({ key: `storage-10gb-${suffix}`, name: 'Again', limitKey: 'storage_bytes', amount: 1, priceMinor: 1 })).rejects.toMatchObject({ code: 'CONFLICT' });

    const off = await updateAddOn(addOn.id, { isActive: false });
    expect(off.isActive).toBe(false);
    expect((await listAddOns()).some((row) => row.id === addOn.id)).toBe(true);
  });
});

describe('the standard plans', () => {
  it('reports what it would create or change, without writing', async () => {
    const report = await syncStandardPlans({ apply: false });
    expect(report.map((row) => row.key)).toEqual(['free', 'starter', 'growth']);
    for (const row of report) expect(['create', 'update', 'unchanged']).toContain(row.action);
  });
});
