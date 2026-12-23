import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { prisma } from '../../src/lib/prisma.js';
import { runAsSystem } from '../../src/lib/tenant-scope.js';
import { forgetEntitlements } from '../../src/services/entitlement.service.js';
import {
  assertLearningFits,
  holdRoom,
  limitReached,
  monthlyLimitReached,
  monthlyRoom,
  withLimitSlot,
} from '../../src/services/quota.service.js';
import { trackObject } from '../../src/services/storage-inventory.service.js';

/**
 * Phase 48.5 — limits in force: atomic holds under concurrency, storage before
 * learning, monthly allowances, and the messages a customer sees.
 */
const suffix = String(Date.now()).slice(-9);
const cleanup = { tenants: [], plans: [] };
let tenant;
let version;

async function setLimits(limits) {
  await runAsSystem('limits', async () => {
    await prisma.planLimit.deleteMany({ where: { planVersionId: version.id } });
    await prisma.planLimit.createMany({
      data: limits.map((limit) => ({ planVersionId: version.id, value: 0n, ...limit, value: BigInt(limit.value ?? 0) })),
    });
  });
  forgetEntitlements();
}

beforeAll(async () => {
  await runAsSystem('quota fixtures', async () => {
    const plan = await prisma.plan.create({ data: { key: `quota-${suffix}`, name: 'Quota', currency: 'INR' } });
    cleanup.plans.push(plan.id);
    version = await prisma.planVersion.create({ data: { planId: plan.id, version: 1, isCurrent: true } });
    tenant = await prisma.tenant.create({
      data: { slug: `quota-${suffix}`, name: 'Quota', status: 'ACTIVE', contactEmail: `quota-${suffix}@test.dev` },
    });
    cleanup.tenants.push(tenant.id);
    await prisma.subscription.create({
      data: {
        tenantId: tenant.id,
        planId: plan.id,
        planVersionId: version.id,
        status: 'ACTIVE',
        amountMinor: 0,
        currentPeriodStart: new Date(Date.now() - 86_400_000),
        currentPeriodEnd: new Date(Date.now() + 29 * 86_400_000),
      },
    });
  });
});

afterAll(async () => {
  await runAsSystem('quota teardown', async () => {
    await prisma.tenant.deleteMany({ where: { id: { in: cleanup.tenants } } });
    await prisma.planVersion.deleteMany({ where: { planId: { in: cleanup.plans } } });
    await prisma.plan.deleteMany({ where: { id: { in: cleanup.plans } } });
  });
}, 60_000);

const createBot = (name) =>
  runAsSystem('create bot', () =>
    prisma.bot.create({
      data: { tenantId: tenant.id, name, channelType: 'WHATSAPP', draftFlow: { nodes: [], edges: [] } },
    }),
  );

describe('things that exist', () => {
  it('lets exactly as many through as fit, however many ask at once', async () => {
    await setLimits([{ key: 'bots', value: 3 }]);

    const attempts = await Promise.allSettled(
      Array.from({ length: 10 }, (_, index) => withLimitSlot(tenant.id, 'bots', () => createBot(`Bot ${index}`))),
    );

    const made = attempts.filter((attempt) => attempt.status === 'fulfilled');
    const refused = attempts.filter((attempt) => attempt.status === 'rejected');
    expect(made).toHaveLength(3);
    expect(refused.every((attempt) => attempt.reason.code === 'QUOTA_EXCEEDED')).toBe(true);
    expect(refused[0].reason.message).toMatch(/Your plan allows 3 bots, and you have 3/);
    expect(refused[0].reason.details).toMatchObject({ key: 'bots', limit: 3, upgradeUrl: '/app/usage' });

    // Every hold was let go: a deleted bot makes room at once.
    await runAsSystem('delete one', () => prisma.bot.deleteMany({ where: { tenantId: tenant.id, name: made[0].value.name } }));
    await expect(withLimitSlot(tenant.id, 'bots', () => createBot('After'))).resolves.toMatchObject({ name: 'After' });
  });

  it('lets a failed create give its hold back', async () => {
    await setLimits([{ key: 'bots', value: 4 }]); // 3 exist
    await expect(withLimitSlot(tenant.id, 'bots', async () => Promise.reject(new Error('boom')))).rejects.toThrow('boom');
    await expect(withLimitSlot(tenant.id, 'bots', () => createBot('Fourth'))).resolves.toBeTruthy();
  });

  it('never stops what is unlimited, billed or only warned about', async () => {
    for (const limit of [{ key: 'bots', unlimited: true }, { key: 'bots', value: 1, mode: 'SOFT' }]) {
      await setLimits([limit]);
      await expect(withLimitSlot(tenant.id, 'bots', () => createBot(`Free ${limit.mode ?? 'u'}`))).resolves.toBeTruthy();
    }
  });

  it('says plainly when the plan does not include something', () => {
    const error = limitReached('calling_agents', { value: 0 }, 0);
    expect(error.message).toBe('Calling agents are not included in your plan. Upgrade your plan on Usage & Billing to use them.');
  });
});

describe('storage', () => {
  it('holds the last of the space for one upload at a time', async () => {
    await setLimits([{ key: 'storage_bytes', value: 1000 }]);

    const uploads = await Promise.allSettled(
      Array.from({ length: 5 }, async (_, index) => {
        const release = await holdRoom(tenant.id, 'storage_bytes', 300);
        await trackObject({
          tenantId: tenant.id,
          category: 'TRAINING_FILE',
          contentClass: 'PDF',
          bytes: 300,
          ownerType: 'data_source',
          ownerId: `00000000-0000-4000-8000-0000000000${String(index).padStart(2, '0')}`,
        });
        await release();
      }),
    );
    expect(uploads.filter((upload) => upload.status === 'fulfilled')).toHaveLength(3);
    const refused = uploads.find((upload) => upload.status === 'rejected').reason;
    expect(refused.message).toMatch(/This needs 300 bytes, and .* of your 1000 bytes storage is free/);
  });

  it('refuses to learn what will not fit, before anything is written, and for good', async () => {
    const source = { id: '00000000-0000-4000-8000-0000000000aa', tenantId: tenant.id };
    const error = await assertLearningFits(source, [{ content: 'x'.repeat(50) }]).catch((caught) => caught);
    expect(error.code).toBe('QUOTA_EXCEEDED');
    expect(error.permanent).toBe(true);
    expect(error.expose).toBe(true);

    await setLimits([{ key: 'storage_bytes', unlimited: true }]);
    await expect(assertLearningFits(source, [{ content: 'x' }])).resolves.toBeUndefined();
  });
});

describe('monthly allowances', () => {
  it('knows what is left this month, and explains a used-up one', async () => {
    await setLimits([{ key: 'pages_crawled_per_period', value: 100 }]);
    await runAsSystem('pages', () =>
      prisma.usageRecord.create({
        data: { tenantId: tenant.id, metric: 'PAGES_CRAWLED', quantity: 100, unit: 'pages', periodDate: new Date() },
      }),
    );

    const room = await monthlyRoom(tenant.id, 'pages_crawled_per_period');
    expect([room.used, room.remaining]).toEqual([100, 0]);

    const error = monthlyLimitReached('pages_crawled_per_period', room);
    expect(error.message).toMatch(/This month's web pages read allowance \(100\) is used up\. It resets on \d{4}-\d{2}-\d{2}/);
    expect(error.permanent).toBe(true);

    await setLimits([{ key: 'pages_crawled_per_period', value: 100, mode: 'OVERAGE', overagePriceMinor: 100 }]);
    expect((await monthlyRoom(tenant.id, 'pages_crawled_per_period')).remaining).toBe(Infinity);
  });
});
