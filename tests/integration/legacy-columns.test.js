import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { prisma } from '../../src/lib/prisma.js';
import { runAsSystem } from '../../src/lib/tenant-scope.js';
import { forgetEntitlements } from '../../src/services/entitlement.service.js';
import { getPlan, resolvePlanForTenant } from '../../src/services/plan.service.js';
import { getTenantUsage } from '../../src/services/usage-monitor.service.js';

/**
 * Phase 48.18 — the old PlanVersion quota columns are gone. The old field
 * names still in responses are worked out from the version's limit rows.
 */
const suffix = String(Date.now()).slice(-9);
let plan;
let tenant;

beforeAll(async () => {
  await runAsSystem('legacy fixtures', async () => {
    plan = await prisma.plan.create({ data: { key: `legacy-${suffix}`, name: 'Legacy check', currency: 'INR' } });
    const version = await prisma.planVersion.create({ data: { planId: plan.id, version: 1, isCurrent: true } });
    await prisma.planLimit.createMany({
      data: [
        { planVersionId: version.id, key: 'ai_agents', value: 7n },
        { planVersionId: version.id, key: 'messages_per_period', value: 5000n, mode: 'OVERAGE', overageUnit: 1000n, overagePriceMinor: 25_000 },
      ],
    });
    tenant = await prisma.tenant.create({ data: { slug: `legacy-${suffix}`, name: 'Legacy Co', status: 'ACTIVE', contactEmail: `legacy-${suffix}@test.dev` } });
    await prisma.subscription.create({
      data: { tenantId: tenant.id, planId: plan.id, planVersionId: version.id, status: 'ACTIVE', amountMinor: 0, currentPeriodStart: new Date(Date.now() - 86_400_000), currentPeriodEnd: new Date(Date.now() + 29 * 86_400_000) },
    });
  });
  forgetEntitlements();
});

afterAll(async () => {
  await runAsSystem('legacy teardown', async () => {
    await prisma.tenant.deleteMany({ where: { id: tenant.id } });
    await prisma.planVersion.deleteMany({ where: { planId: plan.id } });
    await prisma.plan.deleteMany({ where: { id: plan.id } });
  });
}, 60_000);

describe('old quota columns', () => {
  it('are gone, and every reader reports the limit rows', async () => {
    const [{ n }] = await runAsSystem('columns', () =>
      prisma.$queryRawUnsafe("SELECT count(*)::int AS n FROM information_schema.columns WHERE table_name = 'plan_versions' AND column_name IN ('max_agents', 'monthly_message_quota', 'overage_per_1k_messages_minor')"),
    );
    expect(n).toBe(0);

    const resolved = await resolvePlanForTenant(tenant.id);
    expect(resolved.quotas).toMatchObject({ maxAgents: 7, monthlyMessageQuota: 5000 });
    expect(resolved.pricing.overagePer1kMessagesMinor).toBe(25_000);

    const admin = await getPlan(plan.id);
    expect(admin.currentVersion.quotas).toMatchObject({ maxAgents: 7, monthlyMessageQuota: 5000 });

    const usage = await getTenantUsage(tenant.id);
    expect(usage.meters.find((meter) => meter.metric === 'MESSAGES')).toMatchObject({ included: 5000, overagePriced: true, pricePerBlockMinor: 25_000 });
  });
});
