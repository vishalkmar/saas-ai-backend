import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

/**
 * Phase 48.8 — buying a plan: the amount from the server, the plan changed only
 * by a confirmed payment, once, and unpaid checkouts closed.
 */
const links = vi.hoisted(() => []);
const gateway = vi.hoisted(() => new Map()); // order id → { status, amountMinor }
vi.mock('../../src/services/cashfree.service.js', async (original) => ({
  ...(await original()),
  getOrder: vi.fn(async (orderId) => (gateway.has(orderId) ? { order_id: orderId, order_status: gateway.get(orderId).status } : null)),
  getOrderPayments: vi.fn(async (orderId) =>
    gateway.get(orderId)?.status === 'PAID' ? [{ payment_status: 'SUCCESS', cf_payment_id: `cf_${orderId}`, payment_amount: gateway.get(orderId).amountMinor / 100, payment_group: 'upi' }] : [],
  ),
  createPaymentLink: vi.fn(async (order) => {
    links.push(order);
    return {
      orderId: order.orderId,
      paymentSessionId: `session_${order.orderId}`,
      checkoutUrl: `https://sandbox.cashfree.com/pg/view/sessions/checkout/web/?payment_session_id=session_${order.orderId}`,
      status: 'ACTIVE',
    };
  }),
}));

const { prisma } = await import('../../src/lib/prisma.js');
const { runAsSystem } = await import('../../src/lib/tenant-scope.js');
const { expireOpenCheckouts, getCheckout, startCheckout } = await import('../../src/services/checkout.service.js');
const { settleInvoice } = await import('../../src/services/invoice.service.js');
const { resolveEntitlements } = await import('../../src/services/entitlement.service.js');
const { runReconciliation } = await import('../../src/services/billing.service.js');

const suffix = String(Date.now()).slice(-9);
const cleanup = { tenants: [], plans: [] };
let free;
let growth;
let scale;
let tenant;

async function plan(key, monthly, yearly, limits = []) {
  const row = await prisma.plan.create({ data: { key: `co-${key}-${suffix}`, name: `CO ${key}`, currency: 'INR', isPublic: true, isActive: true } });
  cleanup.plans.push(row.id);
  const version = await prisma.planVersion.create({
    data: { planId: row.id, version: 1, isCurrent: true, monthlyPriceMinor: monthly, yearlyPriceMinor: yearly },
  });
  for (const limit of limits) await prisma.planLimit.create({ data: { planVersionId: version.id, ...limit } });
  return { ...row, version };
}

beforeAll(async () => {
  await runAsSystem('checkout fixtures', async () => {
    free = await plan('free', 0, 0, [{ key: 'bots', value: 1n }]);
    growth = await plan('growth', 3_000_000, 30_000_000, [{ key: 'bots', value: 25n }]);
    scale = await plan('scale', 9_000_000, 90_000_000, [{ key: 'bots', value: 100n }]);
    tenant = await prisma.tenant.create({
      data: { slug: `co-${suffix}`, name: 'Checkout Co', status: 'ACTIVE', contactEmail: `co-${suffix}@test.dev` },
    });
    cleanup.tenants.push(tenant.id);
    await prisma.subscription.create({
      data: {
        tenantId: tenant.id,
        planId: free.id,
        planVersionId: free.version.id,
        status: 'ACTIVE',
        amountMinor: 0,
        currentPeriodStart: new Date(Date.now() - 10 * 86_400_000),
        currentPeriodEnd: new Date(Date.now() + 20 * 86_400_000),
      },
    });
  });
});

afterAll(async () => {
  await runAsSystem('checkout teardown', async () => {
    await prisma.tenant.deleteMany({ where: { id: { in: cleanup.tenants } } });
    await prisma.planVersion.deleteMany({ where: { planId: { in: cleanup.plans } } });
    await prisma.plan.deleteMany({ where: { id: { in: cleanup.plans } } });
  });
}, 60_000);

const subscription = () => runAsSystem('read sub', () => prisma.subscription.findFirst({ where: { tenantId: tenant.id } }));
const pay = (invoiceNumber, amountMinor, id = `pay_${invoiceNumber}`) =>
  settleInvoice({ invoiceNumber, gatewayPaymentId: id, amountMinor, method: 'upi', rawPayload: {} });

describe('from Free to a paid plan', () => {
  it('charges the plan’s price, changes nothing until paid, then starts a paid period once', async () => {
    const started = await startCheckout(tenant.id, { planId: growth.id, billingCycle: 'MONTHLY' });
    // The plan's price plus tax, as invoiced.
    expect(started).toMatchObject({ kind: 'subscribe', status: 'OPEN' });
    expect(started.amountMinor).toBeGreaterThanOrEqual(3_000_000);
    expect(started.checkoutUrl).toMatch(/^https:\/\/sandbox\.cashfree\.com\//);
    expect(links.at(-1).returnUrl).toMatch(new RegExp(`/app/usage/checkout/${started.sessionId}$`));

    // Nothing changes because a checkout was opened.
    expect((await subscription()).planId).toBe(free.id);
    expect((await resolveEntitlements(tenant.id)).limits.bots.value).toBe(1);

    const checkout = await getCheckout(tenant.id, started.sessionId);
    await pay(checkout.invoice.number, started.amountMinor);

    const after = await subscription();
    expect(after).toMatchObject({ planId: growth.id, amountMinor: 3_000_000, billingCycle: 'MONTHLY', status: 'ACTIVE' });
    expect(after.currentPeriodStart.getTime()).toBeGreaterThan(Date.now() - 60_000);
    expect((await getCheckout(tenant.id, started.sessionId)).status).toBe('PAID');
    expect((await resolveEntitlements(tenant.id)).limits.bots.value).toBe(25);

    // A replayed webhook changes nothing.
    await pay(checkout.invoice.number, started.amountMinor);
    expect((await subscription()).currentPeriodStart.getTime()).toBe(after.currentPeriodStart.getTime());
  });

  it('refuses the plan you are already on, and plans that cannot be bought', async () => {
    await expect(startCheckout(tenant.id, { planId: growth.id, billingCycle: 'MONTHLY' })).rejects.toMatchObject({ code: 'INVALID_STATE' });
    await expect(startCheckout(tenant.id, { planId: free.id, billingCycle: 'MONTHLY' })).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
    await expect(startCheckout(tenant.id, { planId: tenant.id, billingCycle: 'MONTHLY' })).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });
});

describe('between paid plans', () => {
  it('charges the prorated difference for an upgrade, keeping the period', async () => {
    const before = await subscription();
    const started = await startCheckout(tenant.id, { planId: scale.id, billingCycle: 'MONTHLY' });
    expect(started.kind).toBe('upgrade');
    expect(started.amountMinor).toBeGreaterThan(0);
    expect(started.amountMinor).toBeLessThan(9_000_000);

    await pay((await getCheckout(tenant.id, started.sessionId)).invoice.number, started.amountMinor);
    const after = await subscription();
    expect(after).toMatchObject({ planId: scale.id, amountMinor: 9_000_000 });
    expect(after.currentPeriodEnd.getTime()).toBe(before.currentPeriodEnd.getTime());
  });

  it('schedules a cheaper plan for the renewal, with nothing to pay', async () => {
    const result = await startCheckout(tenant.id, { planId: growth.id, billingCycle: 'MONTHLY' });
    expect(result).toMatchObject({ kind: 'scheduled', status: 'DONE' });
    const after = await subscription();
    expect([after.planId, after.pendingPlanId]).toEqual([scale.id, growth.id]);
  });
});

describe('unpaid checkouts', () => {
  it('expire, void their invoice, and leave the plan alone', async () => {
    await runAsSystem('reset pending', () =>
      prisma.subscription.updateMany({ where: { tenantId: tenant.id }, data: { pendingPlanId: null, pendingPlanVersionId: null, pendingBillingCycle: null, pendingAmountMinor: null, pendingChangeAt: null } }),
    );
    const started = await startCheckout(tenant.id, { planId: growth.id, billingCycle: 'YEARLY' });
    expect(started.status).toBe('OPEN');

    await expireOpenCheckouts({ now: new Date(Date.now() + 31 * 60_000) });
    const checkout = await getCheckout(tenant.id, started.sessionId);
    expect(checkout.status).toBe('EXPIRED');
    expect(checkout.invoice.status).toBe('VOID');
    expect((await subscription()).planId).toBe(scale.id);
  });
});

describe('a payment on a reopened order (48.18)', () => {
  it('is found by reconciliation and settles the invoice it belongs to', async () => {
    const other = await runAsSystem('second tenant', async () => {
      const row = await prisma.tenant.create({ data: { slug: `co-r-${suffix}`, name: 'Reopen Co', status: 'ACTIVE', contactEmail: `co-r-${suffix}@test.dev` } });
      cleanup.tenants.push(row.id);
      await prisma.subscription.create({
        data: { tenantId: row.id, planId: free.id, planVersionId: free.version.id, status: 'ACTIVE', amountMinor: 0, currentPeriodStart: new Date(Date.now() - 86_400_000), currentPeriodEnd: new Date(Date.now() + 29 * 86_400_000) },
      });
      return row;
    });
    const started = await startCheckout(other.id, { planId: growth.id, billingCycle: 'MONTHLY' });
    const checkout = await getCheckout(other.id, started.sessionId);
    const number = checkout.invoice.number;
    // The first order expired; the customer paid on the one reopened as <number>_R1.
    await runAsSystem('reopened order', async () => {
      const invoice = await prisma.invoice.findUnique({ where: { number } });
      await prisma.payment.create({ data: { tenantId: other.id, invoiceId: invoice.id, status: 'INITIATED', amountMinor: started.amountMinor, gateway: 'cashfree', gatewayOrderId: `${number}_R1` } });
    });
    gateway.set(number, { status: 'EXPIRED' });
    gateway.set(`${number}_R1`, { status: 'PAID', amountMinor: started.amountMinor });

    const report = await runReconciliation({ sinceDays: 1 });
    expect(report.repaired.map((entry) => entry.invoiceNumber)).toContain(number);
    const after = await runAsSystem('sub', () => prisma.subscription.findFirst({ where: { tenantId: other.id } }));
    expect(after.planId).toBe(growth.id);
    expect((await getCheckout(other.id, started.sessionId)).status).toBe('PAID');
  });
});
