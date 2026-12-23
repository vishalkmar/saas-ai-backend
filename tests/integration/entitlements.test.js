import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { FREE_FALLBACK } from '../../src/config/limits.js';
import { prisma } from '../../src/lib/prisma.js';
import { runAsSystem } from '../../src/lib/tenant-scope.js';
import {
  entitlementsWithUsage,
  forgetEntitlements,
  getLimit,
  resolveEntitlements,
} from '../../src/services/entitlement.service.js';
import { updatePlanPricing } from '../../src/services/plan.service.js';
import { trackObject } from '../../src/services/storage-inventory.service.js';
import { versionData as legacyVersion } from '../helpers/plan-version.js';

/**
 * Phase 48.4 — plan limits and entitlements: old columns translated, rows,
 * overrides, add-ons, the Free fallback, usage against every limit, and limits
 * edited from admin.
 */
const suffix = String(Date.now()).slice(-9);
const cleanup = { tenants: [], plans: [], addOns: [] };
let legacy; // a tenant on a version with only the old columns
let lapsed; // a tenant with no subscription
let legacyPlan;

async function planWith(key, versionData) {
  const plan = await prisma.plan.create({ data: { key: `ent-${key}-${suffix}`, name: `Ent ${key}`, currency: 'INR' } });
  cleanup.plans.push(plan.id);
  const version = await prisma.planVersion.create({ data: legacyVersion({ planId: plan.id, version: 1, isCurrent: true, ...versionData }) });
  return { plan, version };
}

async function tenantOn(key, planVersion) {
  const tenant = await prisma.tenant.create({
    data: { slug: `ent-${key}-${suffix}`, name: `Ent ${key}`, status: 'ACTIVE', contactEmail: `ent-${key}-${suffix}@test.dev` },
  });
  cleanup.tenants.push(tenant.id);
  if (planVersion) {
    await prisma.subscription.create({
      data: {
        tenantId: tenant.id,
        planId: planVersion.planId,
        planVersionId: planVersion.id,
        status: 'ACTIVE',
        amountMinor: 0,
        currentPeriodStart: new Date(Date.now() - 86_400_000),
        currentPeriodEnd: new Date(Date.now() + 29 * 86_400_000),
      },
    });
  }
  return tenant;
}

beforeAll(async () => {
  await runAsSystem('entitlement fixtures', async () => {
    legacyPlan = await planWith('legacy', {
      maxAgents: 3,
      maxTeamMembers: 0, // old meaning: unlimited
      storageMbQuota: 2048,
      monthlyMessageQuota: 5000,
      overagePer1kMessagesMinor: 49_900,
      monthlyCallMinutes: 0, // old meaning for calls: none
      monthlyReportQuota: 20,
    });
    legacy = await tenantOn('legacy', legacyPlan.version);
    lapsed = await tenantOn('lapsed', null);
  });
});

afterAll(async () => {
  await runAsSystem('entitlement teardown', async () => {
    await prisma.tenant.deleteMany({ where: { id: { in: cleanup.tenants } } });
    await prisma.addOn.deleteMany({ where: { id: { in: cleanup.addOns } } });
    await prisma.planVersion.deleteMany({ where: { planId: { in: cleanup.plans } } });
    await prisma.plan.deleteMany({ where: { id: { in: cleanup.plans } } });
  });
}, 60_000);

const pick = (limit) => ({ value: limit.value, unlimited: limit.unlimited, mode: limit.mode });

describe('limits of a plan version', () => {
  it('translates the old columns: 0 is unlimited, except call minutes where it is none', async () => {
    const { limits } = await resolveEntitlements(legacy.id);
    expect(pick(limits.ai_agents)).toEqual({ value: 3, unlimited: false, mode: 'HARD' });
    expect(pick(limits.team_members)).toEqual({ value: 0, unlimited: true, mode: 'HARD' });
    expect(pick(limits.storage_bytes)).toEqual({ value: 2048 * 1_048_576, unlimited: false, mode: 'HARD' });
    expect(limits.messages_per_period).toMatchObject({ value: 5000, mode: 'OVERAGE', overageUnit: 1000, overagePriceMinor: 49_900 });
    expect(pick(limits.call_minutes_per_period)).toEqual({ value: 0, unlimited: false, mode: 'HARD' });
    // Limits newer than the version limited nothing then, and nothing now.
    expect(limits.bots.unlimited).toBe(true);
    expect(limits.api_calls_per_period.unlimited).toBe(true);
  });

  it('reads rows when a version has them', async () => {
    await runAsSystem('rows', () =>
      prisma.planLimit.create({ data: { planVersionId: legacyPlan.version.id, key: 'bots', value: 4n } }),
    );
    forgetEntitlements(legacy.id);
    expect(pick(await getLimit(legacy.id, 'bots'))).toEqual({ value: 4, unlimited: false, mode: 'HARD' });
  });
});

describe('overrides, add-ons and the Free fallback', () => {
  it('lets a staff override win, and ignores one that has expired', async () => {
    await runAsSystem('overrides', () =>
      prisma.tenantLimitOverride.createMany({
        data: [
          { tenantId: legacy.id, key: 'ai_agents', value: 10n, reason: 'Pilot' },
          { tenantId: legacy.id, key: 'reports_per_period', value: 999n, reason: 'Old', expiresAt: new Date(Date.now() - 1000) },
        ],
      }),
    );
    forgetEntitlements(legacy.id);
    const { limits } = await resolveEntitlements(legacy.id);
    expect([limits.ai_agents.value, limits.ai_agents.source]).toEqual([10, 'override']);
    expect([limits.reports_per_period.value, limits.reports_per_period.source]).toEqual([20, 'plan']);
  });

  it('adds what add-ons add, while they last', async () => {
    const addOn = await runAsSystem('add-on', () =>
      prisma.addOn.create({ data: { key: `storage-10gb-${suffix}`, name: '+10 GB', limitKey: 'storage_bytes', amount: 10n * 1_073_741_824n, priceMinor: 99_900 } }),
    );
    cleanup.addOns.push(addOn.id);
    await runAsSystem('own it', () =>
      prisma.tenantAddOn.createMany({
        data: [
          { tenantId: legacy.id, addOnId: addOn.id, quantity: 2 },
          { tenantId: legacy.id, addOnId: addOn.id, endsAt: new Date(Date.now() - 1000) },
        ],
      }),
    );
    forgetEntitlements(legacy.id);
    const storage = await getLimit(legacy.id, 'storage_bytes');
    expect(storage.addOn).toBe(20 * 1_073_741_824);
    expect(storage.value).toBe(2048 * 1_048_576 + 20 * 1_073_741_824);
  });

  it('gives a workspace without a subscription the Free limits, never unlimited', async () => {
    const entitlements = await resolveEntitlements(lapsed.id);
    expect(entitlements.fallback).toBe('free-defaults');
    expect(entitlements.limits.ai_agents.value).toBe(FREE_FALLBACK.ai_agents);
    expect(Object.values(entitlements.limits).every((limit) => !limit.unlimited)).toBe(true);
  });

  it('forgets cached limits as soon as a subscription changes', async () => {
    expect((await resolveEntitlements(lapsed.id)).fallback).toBe('free-defaults');
    await runAsSystem('subscribe', () =>
      prisma.subscription.create({
        data: {
          tenantId: lapsed.id,
          planId: legacyPlan.plan.id,
          planVersionId: legacyPlan.version.id,
          status: 'ACTIVE',
          amountMinor: 0,
          currentPeriodStart: new Date(),
          currentPeriodEnd: new Date(Date.now() + 30 * 86_400_000),
        },
      }),
    );
    const after = await resolveEntitlements(lapsed.id);
    expect([after.fallback, after.plan.key]).toEqual([null, legacyPlan.plan.key]);
  });
});

describe('usage against every limit', () => {
  it('counts what exists and what was used this month', async () => {
    await runAsSystem('usage fixtures', async () => {
      const agent = await prisma.agent.create({ data: { tenantId: legacy.id, name: 'A', slug: `ent-a-${suffix}` } });
      await prisma.usageRecord.create({
        data: { tenantId: legacy.id, metric: 'MESSAGES', quantity: 1200, unit: 'messages', periodDate: new Date(), agentId: agent.id },
      });
    });
    await trackObject({
      tenantId: legacy.id,
      category: 'BOT_MEDIA',
      contentClass: 'IMAGE',
      bytes: 5000,
      ownerType: 'bot_media',
      ownerId: legacy.id,
    });

    const { limits, period } = await entitlementsWithUsage(legacy.id);
    const byKey = Object.fromEntries(limits.map((limit) => [limit.key, limit]));
    expect(byKey.ai_agents).toMatchObject({ used: 1, value: 10, remaining: 9, percentUsed: 10, over: false });
    expect(byKey.messages_per_period).toMatchObject({ used: 1200, percentUsed: 24, group: 'use' });
    expect(byKey.storage_bytes.used).toBe(5000);
    expect(byKey.team_members).toMatchObject({ unlimited: true, remaining: null, percentUsed: null });
    expect(byKey.call_minutes_per_period).toMatchObject({ value: 0, used: 0, percentUsed: 0 });
    expect(byKey.max_file_bytes.used).toBeNull();
    expect(period.start.getTime()).toBeLessThan(Date.now());
  });
});

describe('limits edited from admin', () => {
  it('writes limits as rows on a new version when people are subscribed, keeping theirs', async () => {
    await updatePlanPricing(legacyPlan.plan.id, {
      quotas: { monthlyReportQuota: 50 },
      limits: [
        { key: 'api_calls_per_period', value: 100_000 },
        { key: 'messages_per_period', mode: 'HARD' },
      ],
    });

    const versions = await runAsSystem('versions', () =>
      prisma.planVersion.findMany({ where: { planId: legacyPlan.plan.id }, include: { limits: true }, orderBy: { version: 'asc' } }),
    );
    expect(versions.map((version) => [version.version, version.isCurrent])).toEqual([
      [1, false],
      [2, true],
    ]);
    const rows = Object.fromEntries(versions[1].limits.map((row) => [row.key, row]));
    expect(Number(rows.reports_per_period.value)).toBe(50);
    expect([Number(rows.api_calls_per_period.value), rows.api_calls_per_period.unlimited]).toEqual([100_000, false]);
    expect(rows.messages_per_period.mode).toBe('HARD');
    expect(Number(rows.bots.value)).toBe(4); // carried forward from v1's row

    // The subscriber stays on v1's limits.
    forgetEntitlements(legacy.id);
    expect((await getLimit(legacy.id, 'api_calls_per_period')).unlimited).toBe(true);
  });
});
