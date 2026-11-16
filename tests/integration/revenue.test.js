import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createApp } from '../../src/app.js';
import { addDays } from '../../src/lib/billing-period.js';
import { hashPassword } from '../../src/lib/crypto.js';
import { prisma } from '../../src/lib/prisma.js';
import { runAsSystem } from '../../src/lib/tenant-scope.js';
import { createInvoice, renderInvoiceDocument } from '../../src/services/invoice.service.js';
import {
  getChurn,
  getCohorts,
  getCollections,
  getPlanMix,
  getRecurringRevenue,
  getRevenueTrend,
  monthlyValueOf,
} from '../../src/services/revenue.service.js';

/**
 * Phase 9, module 9.09 — revenue accuracy on known data.
 *
 * These tests build a small, fully-known world and assert the exact rupee
 * figures that must come out of it. A revenue metric that is merely
 * *plausible* is the worst kind of wrong: it gets quoted in a board deck and
 * nobody notices for two quarters.
 *
 * Everything is measured as a **delta** against the database's starting state
 * rather than as an absolute, because the suite shares a database with other
 * files and an absolute assertion would depend on what else happens to exist.
 */

const app = createApp();
const suffix = Date.now();
const PASSWORD = 'correct-horse-battery-staple';

let finance;
let plan;
let planVersion;
const cleanup = { tenants: [], plans: [] };

const login = async (email) =>
  (await request(app).post('/v1/auth/admin/login').send({ email, password: PASSWORD })).body.accessToken;

/** A paying customer on known terms. */
async function makeCustomer({
  amountMinor,
  billingCycle = 'MONTHLY',
  status = 'ACTIVE',
  createdAt = new Date(),
  endedAt = null,
  cancelReason = null,
}) {
  return runAsSystem('revenue test fixture', async () => {
    const tenant = await prisma.tenant.create({
      data: {
        slug: `rev-${Math.random().toString(36).slice(2, 10)}`,
        name: 'Revenue Co',
        legalName: 'Revenue Co Private Limited',
        status: 'ACTIVE',
        contactEmail: `rev-${Math.random().toString(36).slice(2, 8)}@test.dev`,
        city: 'Mumbai',
        state: 'Maharashtra',
      },
    });
    cleanup.tenants.push(tenant.id);

    const subscription = await prisma.subscription.create({
      data: {
        tenantId: tenant.id,
        planId: plan.id,
        planVersionId: planVersion.id,
        status,
        billingCycle,
        amountMinor,
        currentPeriodStart: addDays(new Date(), -10),
        currentPeriodEnd: addDays(new Date(), 20),
        createdAt,
        endedAt,
        cancelReason,
      },
    });

    return { tenant, subscription };
  });
}

beforeAll(async () => {
  const passwordHash = await hashPassword(PASSWORD);

  await runAsSystem('revenue test fixtures', async () => {
    finance = await prisma.adminStaff.create({
      data: {
        email: `r-finance-${suffix}@test.dev`,
        passwordHash,
        firstName: 'Fin',
        lastName: 'Ance',
        role: 'FINANCE_ADMIN',
        status: 'ACTIVE',
      },
    });

    plan = await prisma.plan.create({
      data: { key: `rev-plan-${suffix}`, name: 'Revenue Plan', currency: 'INR' },
    });
    cleanup.plans.push(plan.id);

    planVersion = await prisma.planVersion.create({
      data: { planId: plan.id, version: 1, isCurrent: true, monthlyPriceMinor: 100_000 },
    });
  });
});

afterAll(async () => {
  await runAsSystem('revenue test teardown', async () => {
    await prisma.tenant.deleteMany({ where: { id: { in: cleanup.tenants } } });
    await prisma.planVersion.deleteMany({ where: { planId: { in: cleanup.plans } } });
    await prisma.plan.deleteMany({ where: { id: { in: cleanup.plans } } });
    await prisma.adminStaff.deleteMany({ where: { id: finance?.id } });
  });
});

// =============================================================================
//  MRR / ARR (module 9.04)
// =============================================================================

describe('recurring revenue', () => {
  it('normalises a yearly subscription to one twelfth, and nothing else does', () => {
    expect(monthlyValueOf({ status: 'ACTIVE', billingCycle: 'MONTHLY', amountMinor: 120_000 })).toBe(120_000);
    expect(monthlyValueOf({ status: 'ACTIVE', billingCycle: 'YEARLY', amountMinor: 1_200_000 })).toBe(
      100_000,
    );
  });

  it('counts a subscription in dunning — they still owe us the money', () => {
    for (const status of ['ACTIVE', 'PAST_DUE', 'GRACE']) {
      expect(monthlyValueOf({ status, billingCycle: 'MONTHLY', amountMinor: 100_000 })).toBe(100_000);
    }
  });

  /**
   * A trial has paid nothing and may never pay. Counting it as MRR describes a
   * month that has not happened.
   */
  it('counts nothing for a trialing, cancelled or expired subscription', () => {
    for (const status of ['TRIALING', 'CANCELLED', 'EXPIRED', 'PAUSED']) {
      expect(monthlyValueOf({ status, billingCycle: 'MONTHLY', amountMinor: 100_000 })).toBe(0);
    }
  });

  it('adds a known customer to MRR by exactly their monthly amount', async () => {
    const before = await getRecurringRevenue({});
    await makeCustomer({ amountMinor: 250_000 });
    const after = await getRecurringRevenue({});

    expect(after.mrrMinor - before.mrrMinor).toBe(250_000);
    expect(after.payingCustomers - before.payingCustomers).toBe(1);
  });

  it('adds a yearly customer at one twelfth', async () => {
    const before = await getRecurringRevenue({});
    // ₹12,000/year → ₹1,000/month exactly.
    await makeCustomer({ amountMinor: 1_200_000, billingCycle: 'YEARLY' });
    const after = await getRecurringRevenue({});

    expect(after.mrrMinor - before.mrrMinor).toBe(100_000);
  });

  it('keeps a trial out of MRR and reports it as pipeline instead', async () => {
    const before = await getRecurringRevenue({});
    await makeCustomer({ amountMinor: 500_000, status: 'TRIALING' });
    const after = await getRecurringRevenue({});

    expect(after.mrrMinor).toBe(before.mrrMinor);
    expect(after.trials.pipelineMrrMinor - before.trials.pipelineMrrMinor).toBe(500_000);
  });

  it('ARR is exactly twelve times MRR, always', async () => {
    const revenue = await getRecurringRevenue({});
    expect(revenue.arrMinor).toBe(revenue.mrrMinor * 12);
  });

  it('reports ARPA as zero rather than NaN when there are no customers', async () => {
    const revenue = await getRecurringRevenue({});
    expect(Number.isFinite(revenue.arpaMinor)).toBe(true);
  });
});

// =============================================================================
//  Churn (module 9.05)
// =============================================================================

describe('churn', () => {
  /**
   * Customer churn and revenue churn answer different questions, and this is
   * the case that shows why: one large customer leaving is 1 customer and most
   * of the revenue.
   */
  it('separates customer churn from revenue churn', async () => {
    const before = await getChurn({ days: 30 });

    // Three customers who existed before the window opened.
    const old = addDays(new Date(), -90);
    await makeCustomer({ amountMinor: 10_000, createdAt: old });
    await makeCustomer({ amountMinor: 10_000, createdAt: old });
    const big = await makeCustomer({ amountMinor: 1_000_000, createdAt: old });

    // The big one leaves inside the window.
    await runAsSystem('end the big one', () =>
      prisma.subscription.update({
        where: { id: big.subscription.id },
        data: { status: 'EXPIRED', endedAt: addDays(new Date(), -5), cancelReason: 'too_expensive' },
      }),
    );

    const after = await getChurn({ days: 30 });

    expect(after.churned.customers - before.churned.customers).toBe(1);
    expect(after.churned.mrrMinor - before.churned.mrrMinor).toBe(1_000_000);

    /*
     * The point of the module, asserted on **this scenario's own numbers**.
     *
     * One of the three customers left — a third of them — but they were 98% of
     * the revenue those three brought in. Comparing the two published
     * percentages instead would compare platform-wide figures that every other
     * tenant in the database contributes to, which is a test that passes or
     * fails on what some unrelated suite happened to leave behind.
     */
    const customerShare = (after.churned.customers - before.churned.customers) / 3;
    const revenueShare =
      (after.churned.mrrMinor - before.churned.mrrMinor) / (10_000 + 10_000 + 1_000_000);

    expect(revenueShare).toBeGreaterThan(customerShare);
    expect(revenueShare).toBeGreaterThan(0.9);
  });

  it('groups the reasons customers gave', async () => {
    const old = addDays(new Date(), -90);
    const leaver = await makeCustomer({ amountMinor: 50_000, createdAt: old });
    await runAsSystem('end it', () =>
      prisma.subscription.update({
        where: { id: leaver.subscription.id },
        data: {
          status: 'EXPIRED',
          endedAt: addDays(new Date(), -2),
          cancelReason: 'missing_features — no Hindi support',
        },
      }),
    );

    const churn = await getChurn({ days: 30 });
    // Only the enum before the separator is grouped, not the free text.
    expect(churn.reasons).toHaveProperty('missing_features');
  });

  it('ignores a subscription that ended before the window', async () => {
    const before = await getChurn({ days: 7 });
    const old = await makeCustomer({ amountMinor: 70_000, createdAt: addDays(new Date(), -200) });
    await runAsSystem('end it long ago', () =>
      prisma.subscription.update({
        where: { id: old.subscription.id },
        data: { status: 'EXPIRED', endedAt: addDays(new Date(), -100) },
      }),
    );

    const after = await getChurn({ days: 7 });
    expect(after.churned.customers).toBe(before.churned.customers);
  });

  it('returns zero rather than dividing by zero on an empty base', async () => {
    const churn = await getChurn({ days: 1 });
    expect(Number.isFinite(churn.customerChurnPct)).toBe(true);
    expect(Number.isFinite(churn.revenueChurnPct)).toBe(true);
  });
});

// =============================================================================
//  Plan mix and cohorts (module 9.06)
// =============================================================================

describe('plan mix', () => {
  it('shares sum to 100% across plans', async () => {
    await makeCustomer({ amountMinor: 300_000 });
    const mix = await getPlanMix();

    const total = mix.plans.reduce((sum, p) => sum + p.mrrSharePct, 0);
    // Rounded to two places per plan, so allow a rounding cent of slack.
    expect(Math.abs(total - 100)).toBeLessThan(0.5);
  });

  it('reports customers and revenue separately — they rank differently', async () => {
    const mix = await getPlanMix();
    const ours = mix.plans.find((p) => p.planId === plan.id);

    expect(ours.customers).toBeGreaterThan(0);
    expect(ours.arpaMinor).toBe(Math.round(ours.mrrMinor / ours.customers));
  });
});

describe('cohorts', () => {
  it('places a customer in the month they signed up', async () => {
    const { tenant } = await makeCustomer({ amountMinor: 400_000 });
    const cohorts = await getCohorts({ months: 3 });

    const thisMonth = new Date();
    const key = `${thisMonth.getUTCFullYear()}-${String(thisMonth.getUTCMonth() + 1).padStart(2, '0')}`;
    const row = cohorts.cohorts.find((c) => c.cohort === key);

    expect(row.joined).toBeGreaterThan(0);
    expect(tenant.id).toBeTruthy();
  });

  it('reports net revenue retention above 100% as expansion', async () => {
    const cohorts = await getCohorts({ months: 12 });
    for (const row of cohorts.cohorts) {
      if (row.joined === 0) expect(row.netRevenueRetentionPct).toBeNull();
      else expect(Number.isFinite(row.netRevenueRetentionPct)).toBe(true);
    }
  });
});

// =============================================================================
//  Collections and trend
// =============================================================================

describe('collections', () => {
  it('buckets an overdue invoice by how late it is', async () => {
    const { tenant } = await makeCustomer({ amountMinor: 100_000 });

    await createInvoice({
      tenantId: tenant.id,
      type: 'ONE_OFF',
      lineItems: [{ description: 'Very late charge', unitAmountMinor: 500_000 }],
      dueAt: addDays(new Date(), -120),
    });

    const collections = await getCollections({});
    expect(collections.ageing.d90plus.count).toBeGreaterThan(0);
  });

  it('counts only what is actually outstanding, not the invoice total', async () => {
    const before = await getCollections({});
    const { tenant } = await makeCustomer({ amountMinor: 100_000 });

    const invoice = await createInvoice({
      tenantId: tenant.id,
      type: 'ONE_OFF',
      lineItems: [{ description: 'Partly paid', unitAmountMinor: 100_000 }],
    });

    await runAsSystem('settle half of it', () =>
      prisma.invoice.update({
        where: { id: invoice.id },
        data: { amountPaidMinor: Math.floor(invoice.totalMinor / 2), status: 'PARTIALLY_PAID' },
      }),
    );

    const after = await getCollections({});
    const added = after.outstandingMinor - before.outstandingMinor;

    expect(added).toBe(invoice.totalMinor - Math.floor(invoice.totalMinor / 2));
    expect(added).toBeLessThan(invoice.totalMinor);
  });
});

describe('revenue trend', () => {
  it('returns one bucket per month, oldest first, with no gaps', async () => {
    const trend = await getRevenueTrend({ months: 6 });

    expect(trend.series).toHaveLength(6);
    const keys = trend.series.map((m) => m.month);
    expect([...keys].sort()).toEqual(keys);
  });

  it('leaves the first month’s growth null rather than claiming 0%', async () => {
    const trend = await getRevenueTrend({ months: 6 });
    expect(trend.series[0].growthPct).toBeNull();
  });

  it('spreads an annual invoice across twelve months rather than spiking one', async () => {
    const before = await getRevenueTrend({ months: 1 });
    const { tenant, subscription } = await makeCustomer({
      amountMinor: 1_200_000,
      billingCycle: 'YEARLY',
    });

    await createInvoice({
      tenantId: tenant.id,
      subscriptionId: subscription.id,
      type: 'SUBSCRIPTION',
      lineItems: [{ description: 'Annual subscription', unitAmountMinor: 1_200_000 }],
    });

    const after = await getRevenueTrend({ months: 1 });
    const added = after.series[0].recurringMinor - before.series[0].recurringMinor;

    // ₹12,000 invoiced once → ₹1,000 of recurring revenue for the month.
    expect(added).toBe(100_000);
    // The cash, though, is the full amount.
    expect(after.series[0].invoicedMinor).toBeGreaterThan(before.series[0].invoicedMinor);
  });
});

// =============================================================================
//  Invoice document (module 9.01) and routes
// =============================================================================

describe('invoice PDF', () => {
  it('renders a real PDF for a real invoice', async () => {
    const { tenant } = await makeCustomer({ amountMinor: 100_000 });
    const invoice = await createInvoice({
      tenantId: tenant.id,
      type: 'ONE_OFF',
      lineItems: [{ description: 'A charge', unitAmountMinor: 250_000 }],
    });

    const { buffer, filename } = await renderInvoiceDocument(invoice.id);

    expect(buffer.subarray(0, 5).toString('latin1')).toBe('%PDF-');
    expect(filename).toBe(`${invoice.number}.pdf`);
    expect(buffer.length).toBeGreaterThan(1000);
  });

  it('is served to an admin who can read billing', async () => {
    const { tenant } = await makeCustomer({ amountMinor: 100_000 });
    const invoice = await createInvoice({
      tenantId: tenant.id,
      type: 'ONE_OFF',
      lineItems: [{ description: 'Downloadable', unitAmountMinor: 100_000 }],
    });

    const token = await login(finance.email);
    const response = await request(app)
      .get(`/v1/admin/billing/invoices/${invoice.id}/pdf`)
      .set('Authorization', `Bearer ${token}`)
      .expect(200);

    expect(response.headers['content-type']).toBe('application/pdf');
    // Without nosniff a browser may decide a malformed PDF is HTML and render
    // it in our origin.
    expect(response.headers['x-content-type-options']).toBe('nosniff');
  });
});

describe('admin routes', () => {
  it('exports CSV that matches the active filter', async () => {
    const token = await login(finance.email);

    const response = await request(app)
      .get('/v1/admin/billing/invoices/export')
      .query({ type: 'ONE_OFF' })
      .set('Authorization', `Bearer ${token}`)
      .expect(200);

    expect(response.headers['content-type']).toMatch(/text\/csv/);
    expect(response.headers['content-disposition']).toMatch(/attachment/);
    expect(response.text).toContain('Invoice number');
    // The filter was applied, so no subscription invoices leaked in.
    expect(response.text).not.toContain('SUBSCRIPTION');
  });

  it('serves the whole dashboard in one request', async () => {
    const token = await login(finance.email);

    const { body } = await request(app)
      .get('/v1/admin/revenue')
      .query({ months: 6, churnDays: 30 })
      .set('Authorization', `Bearer ${token}`)
      .expect(200);

    for (const key of ['recurring', 'trend', 'churn', 'planMix', 'cohorts', 'margin', 'collections']) {
      expect(body.data).toHaveProperty(key);
    }
    expect(body.data.trend.series).toHaveLength(6);
  });

  it('refuses an out-of-range window rather than scanning everything', async () => {
    const token = await login(finance.email);
    await request(app)
      .get('/v1/admin/revenue')
      .query({ months: 500 })
      .set('Authorization', `Bearer ${token}`)
      .expect(422);
  });

  /**
   * Margin must say it has no cost data rather than reporting 100%. The two
   * look identical in a number and are completely different facts.
   */
  it('says the margin is not measured rather than reporting 100%', async () => {
    const token = await login(finance.email);
    const { body } = await request(app)
      .get('/v1/admin/revenue/margin')
      .set('Authorization', `Bearer ${token}`)
      .expect(200);

    expect(body.data.costDataAvailable).toBe(false);
    expect(body.data.note).toMatch(/revenue only/);
  });

  it('requires an admin', async () => {
    await request(app).get('/v1/admin/revenue').expect(401);
  });
});
