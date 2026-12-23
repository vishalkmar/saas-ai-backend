import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

/** Phase 48.15 — overage for every billed limit, add-ons bought and renewed. */
vi.mock('../../src/services/cashfree.service.js', async (original) => ({
  ...(await original()),
  createPaymentLink: vi.fn(async (order) => ({ orderId: order.orderId, paymentSessionId: 's', checkoutUrl: 'https://sandbox.cashfree.com/x', status: 'ACTIVE' })),
}));

const { prisma } = await import('../../src/lib/prisma.js');
const { runAsSystem } = await import('../../src/lib/tenant-scope.js');
const { calculateOverage } = await import('../../src/services/overage.service.js');
const { getCheckout, startAddOnCheckout } = await import('../../src/services/checkout.service.js');
const { settleInvoice } = await import('../../src/services/invoice.service.js');
const { cancelWorkspaceAddOn, renewalAddOnLines, workspaceAddOns } = await import('../../src/services/add-on.service.js');
const { forgetEntitlements, getLimit } = await import('../../src/services/entitlement.service.js');

const GB = 1024 ** 3;
const DAY = 86_400_000;
const suffix = String(Date.now()).slice(-9);
const cleanup = { tenants: [], plans: [], addOns: [] };
let tenant;
let version;
let addOn;
const periodEnd = new Date(Date.UTC(2026, 11, 1));
const periodStart = new Date(periodEnd.getTime() - 30 * DAY);

beforeAll(async () => {
  await runAsSystem('overage fixtures', async () => {
    const plan = await prisma.plan.create({ data: { key: `ov2-${suffix}`, name: 'Billed plan', currency: 'INR' } });
    cleanup.plans.push(plan.id);
    version = await prisma.planVersion.create({ data: { planId: plan.id, version: 1, isCurrent: true, monthlyPriceMinor: 100_000 } });
    await prisma.planLimit.createMany({
      data: [
        { planVersionId: version.id, key: 'messages_per_period', value: 100n, mode: 'OVERAGE', overageUnit: 10n, overagePriceMinor: 500 },
        { planVersionId: version.id, key: 'api_calls_per_period', value: 1000n, mode: 'OVERAGE', overageUnit: 1000n, overagePriceMinor: 2_000 },
        { planVersionId: version.id, key: 'storage_bytes', value: BigInt(GB), mode: 'OVERAGE', overageUnit: BigInt(GB), overagePriceMinor: 10_000 },
        { planVersionId: version.id, key: 'reports_per_period', value: 5n, mode: 'HARD' },
      ],
    });
    tenant = await prisma.tenant.create({ data: { slug: `ov2-${suffix}`, name: 'Billed Co', status: 'ACTIVE', contactEmail: `ov2-${suffix}@test.dev` } });
    cleanup.tenants.push(tenant.id);
    await prisma.subscription.create({
      data: {
        tenantId: tenant.id,
        planId: plan.id,
        planVersionId: version.id,
        status: 'ACTIVE',
        amountMinor: 100_000,
        currentPeriodStart: new Date(Date.now() - DAY),
        currentPeriodEnd: new Date(Date.now() + 29 * DAY),
      },
    });
    await prisma.usageRollup.createMany({
      data: [
        { tenantId: tenant.id, periodDate: new Date(periodStart.getTime() + 2 * DAY), metric: 'MESSAGES', quantity: 135 },
        { tenantId: tenant.id, periodDate: new Date(periodStart.getTime() + 3 * DAY), metric: 'API_CALLS', quantity: 2_500 },
        { tenantId: tenant.id, periodDate: new Date(periodStart.getTime() + 3 * DAY), metric: 'REPORTS_GENERATED', quantity: 50 },
      ],
    });
    // 3 GB held every day of the period.
    await prisma.storageSnapshot.createMany({
      data: Array.from({ length: 30 }, (_, index) => ({
        snapshotDate: new Date(periodStart.getTime() + index * DAY),
        tenantId: tenant.id,
        agentId: '00000000-0000-0000-0000-000000000000',
        category: 'TRAINING_FILE',
        contentClass: 'PDF',
        bytes: BigInt(3 * GB),
        objects: 1,
      })),
    });
    addOn = await prisma.addOn.create({ data: { key: `ov2-10gb-${suffix}`, name: '+10 GB storage', limitKey: 'storage_bytes', amount: BigInt(10 * GB), priceMinor: 99_900 } });
    cleanup.addOns.push(addOn.id);
  });
  forgetEntitlements();
});

afterAll(async () => {
  await runAsSystem('overage teardown', async () => {
    await prisma.tenant.deleteMany({ where: { id: { in: cleanup.tenants } } });
    await prisma.addOn.deleteMany({ where: { id: { in: cleanup.addOns } } });
    await prisma.planVersion.deleteMany({ where: { planId: { in: cleanup.plans } } });
    await prisma.plan.deleteMany({ where: { id: { in: cleanup.plans } } });
  });
}, 60_000);

describe('overage for every billed limit', () => {
  it('bills messages, API calls and storage held, in whole blocks, and never a limit that stops', async () => {
    const full = await runAsSystem('version', () => prisma.planVersion.findUnique({ where: { id: version.id }, include: { limits: true } }));
    const result = await calculateOverage({ tenantId: tenant.id, planVersion: full, periodStart, periodEnd });
    const byKey = Object.fromEntries(result.lines.map((line) => [line.limitKey, line]));

    expect(byKey.messages_per_period).toMatchObject({ excess: 35, quantity: 4, amountMinor: 2_000 });
    expect(byKey.api_calls_per_period).toMatchObject({ excess: 1_500, quantity: 2, amountMinor: 4_000 });
    expect(byKey.storage_bytes).toMatchObject({ excess: 2 * GB, quantity: 2, amountMinor: 20_000 });
    expect(byKey.storage_bytes.description).toMatch(/Storage over the plan — 2\.0 GB over the 1\.0 GB included/);
    expect(byKey.reports_per_period).toBeUndefined();
    expect(result.totalMinor).toBe(26_000);
  });
});

describe('add-ons', () => {
  it('are bought through checkout, raise the limit once paid, renew, and stop at the renewal when cancelled', async () => {
    const started = await startAddOnCheckout(tenant.id, { addOnId: addOn.id, quantity: 2 });
    expect(started).toMatchObject({ kind: 'addon', status: 'OPEN' });
    expect((await getLimit(tenant.id, 'storage_bytes')).addOn).toBe(0);

    const checkout = await getCheckout(tenant.id, started.sessionId);
    expect(checkout.plan.name).toBe('+10 GB storage');
    await settleInvoice({ invoiceNumber: checkout.invoice.number, gatewayPaymentId: `pay_${suffix}`, amountMinor: started.amountMinor, method: 'upi', rawPayload: {} });

    const storage = await getLimit(tenant.id, 'storage_bytes');
    expect(storage.addOn).toBe(20 * GB);
    expect(storage.value).toBe(21 * GB);

    const { owned } = await workspaceAddOns(tenant.id);
    expect(owned).toEqual([expect.objectContaining({ quantity: 2, addOn: expect.objectContaining({ name: '+10 GB storage' }) })]);

    const lines = await renewalAddOnLines(tenant.id, new Date(Date.now() + 29 * DAY), 'MONTHLY');
    expect(lines).toEqual([expect.objectContaining({ description: '+10 GB storage × 2 — a month', quantity: 2, unitAmountMinor: 99_900 })]);
    expect((await renewalAddOnLines(tenant.id, new Date(Date.now() + 29 * DAY), 'YEARLY'))[0].quantity).toBe(24);

    const cancelled = await cancelWorkspaceAddOn(tenant.id, owned[0].id);
    expect(cancelled.endsAt.getTime()).toBeGreaterThan(Date.now());
    // Kept until the renewal, not renewed after it.
    expect((await getLimit(tenant.id, 'storage_bytes')).addOn).toBe(20 * GB);
    expect(await renewalAddOnLines(tenant.id, new Date(cancelled.endsAt.getTime() + 1000), 'MONTHLY')).toEqual([]);
  });
});
