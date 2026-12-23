import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { prisma } from '../../src/lib/prisma.js';
import { runAsSystem } from '../../src/lib/tenant-scope.js';
import { overageEstimate, usageOverview } from '../../src/services/usage-overview.service.js';

/** Phase 48.9 — the Usage & Billing overview. */
const suffix = String(Date.now()).slice(-9);
const cleanup = { tenants: [], plans: [] };
let tenant;
const NO_AGENT = '00000000-0000-0000-0000-000000000000';

beforeAll(async () => {
  await runAsSystem('overview fixtures', async () => {
    const plan = await prisma.plan.create({ data: { key: `ov-${suffix}`, name: 'Overview Plan', currency: 'INR' } });
    cleanup.plans.push(plan.id);
    const version = await prisma.planVersion.create({ data: { planId: plan.id, version: 1, isCurrent: true, monthlyPriceMinor: 100_000 } });
    await prisma.planLimit.createMany({
      data: [
        { planVersionId: version.id, key: 'messages_per_period', value: 100n, mode: 'OVERAGE', overagePriceMinor: 5_000, overageUnit: 50n },
        { planVersionId: version.id, key: 'storage_bytes', value: 1_000_000n },
      ],
    });
    tenant = await prisma.tenant.create({ data: { slug: `ov-${suffix}`, name: 'Overview Co', status: 'ACTIVE', contactEmail: `ov-${suffix}@test.dev` } });
    cleanup.tenants.push(tenant.id);
    const start = new Date(Date.now() - 3 * 86_400_000);
    await prisma.subscription.create({
      data: {
        tenantId: tenant.id,
        planId: plan.id,
        planVersionId: version.id,
        status: 'ACTIVE',
        amountMinor: 100_000,
        currentPeriodStart: start,
        currentPeriodEnd: new Date(start.getTime() + 30 * 86_400_000),
      },
    });
    // 160 messages this month: 60 over, billed in blocks of 50 → 2 blocks.
    const today = new Date();
    today.setUTCMinutes(0, 0, 0);
    // Already counted in the hourly row below (written before the rollup cursor), as the real job leaves it.
    await prisma.usageRecord.create({ data: { tenantId: tenant.id, metric: 'MESSAGES', quantity: 160, unit: 'messages', periodDate: new Date(), feature: 'CHAT', occurredAt: today, recordedAt: new Date('2000-01-01T00:00:00Z') } });
    await prisma.usageRollupHourly.create({ data: { tenantId: tenant.id, bucketStart: today, agentId: NO_AGENT, metric: 'MESSAGES', feature: 'CHAT', quantity: 160n, events: 1 } });
    await prisma.storageObject.create({ data: { tenantId: tenant.id, category: 'TRAINING_FILE', contentClass: 'PDF', bytes: 250_000n, ownerType: 'data_source', ownerId: tenant.id } });
  });
});

afterAll(async () => {
  await runAsSystem('overview teardown', async () => {
    await prisma.tenant.deleteMany({ where: { id: { in: cleanup.tenants } } });
    await prisma.planVersion.deleteMany({ where: { planId: { in: cleanup.plans } } });
    await prisma.plan.deleteMany({ where: { id: { in: cleanup.plans } } });
  });
}, 60_000);

describe('the overview', () => {
  it('puts the plan, the headline numbers, the estimate, storage and the trend in one answer', async () => {
    const overview = await usageOverview(tenant.id);

    expect(overview.plan.name).toBe('Overview Plan');
    const messages = overview.kpis.find((kpi) => kpi.key === 'messages_per_period');
    expect(messages).toMatchObject({ used: 160, value: 100, percentUsed: 160, over: true, mode: 'OVERAGE' });

    expect(overview.estimate).toMatchObject({ planMinor: 100_000, overageMinor: 10_000, totalMinor: 110_000 });
    expect(overview.estimate.lines).toEqual([expect.objectContaining({ key: 'messages_per_period', excess: 60, blocks: 2, amountMinor: 10_000 })]);

    expect(overview.closeToLimit[0].key).toBe('messages_per_period');
    expect(overview.storage).toMatchObject({ totalBytes: 250_000 });
    expect(overview.storage.byCategory[0]).toMatchObject({ category: 'TRAINING_FILE', bytes: 250_000 });

    const today = new Date().toISOString().slice(0, 10);
    expect(overview.trend.current.find((point) => point.day === today).value).toBe(160);
    expect(overview.trend.current.length).toBeGreaterThanOrEqual(4);
    expect(overview.trend.previous.length).toBeGreaterThanOrEqual(28);
  });

  it('estimates nothing for limits that stop or are within plan', () => {
    expect(overageEstimate([{ mode: 'HARD', used: 900, value: 10, unlimited: false }]).totalMinor).toBe(0);
    expect(overageEstimate([{ mode: 'OVERAGE', used: 5, value: 10, unlimited: false, overageUnit: 1, overagePriceMinor: 100 }]).totalMinor).toBe(0);
  });
});
