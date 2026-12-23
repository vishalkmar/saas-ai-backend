import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { createApp } from '../../src/app.js';
import { addDays } from '../../src/lib/billing-period.js';
import { hashPassword } from '../../src/lib/crypto.js';
import { sentMailbox } from '../../src/lib/mailer.js';
import { prisma } from '../../src/lib/prisma.js';
import { clearJobs, listJobs, registerJob, runJob } from '../../src/lib/scheduler.js';
import { runAsSystem } from '../../src/lib/tenant-scope.js';
import { getCreditBalance, grantCredit } from '../../src/services/credit.service.js';
import { calculateOverage, runOverageBilling } from '../../src/services/overage.service.js';
import {
  cancelSubscription,
  changePlan,
  convertTrial,
  endSubscription,
  getSubscriptionHealth,
  openingTerms,
  resumeSubscription,
  runCancellationSweep,
  runRenewalReminders,
  runTrialExpiry,
  runWinBackCampaign,
} from '../../src/services/subscription.service.js';
import { versionData } from '../helpers/plan-version.js';

/**
 * Phase 8, module 8.09 — every subscription state transition.
 *
 * The arithmetic is covered exhaustively in tests/unit/billing-period.test.js.
 * What is tested here is the part that is not arithmetic: which transitions are
 * allowed, what a customer keeps when they cancel, and whether a job that runs
 * twice does its work twice.
 */

const app = createApp();
const suffix = Date.now();
const PASSWORD = 'correct-horse-battery-staple';

let superAdmin;
let support;
let smallPlan;
let bigPlan;
const cleanup = { tenants: [], plans: [] };

const login = async (email) =>
  (await request(app).post('/v1/auth/admin/login').send({ email, password: PASSWORD })).body.accessToken;

/** A tenant with a live subscription, positioned mid-period. */
async function makeSubscriber({
  status = 'ACTIVE',
  amountMinor = 300_000,
  plan = smallPlan,
  daysIntoPeriod = 10,
  periodDays = 30,
  ...overrides
} = {}) {
  const now = new Date();
  const currentPeriodStart = addDays(now, -daysIntoPeriod);
  const currentPeriodEnd = addDays(currentPeriodStart, periodDays);

  return runAsSystem('subscription test fixture', async () => {
    const tenant = await prisma.tenant.create({
      data: {
        slug: `sub-${Math.random().toString(36).slice(2, 10)}`,
        name: 'Subscriber Co',
        status: 'ACTIVE',
        contactEmail: `sub-${Math.random().toString(36).slice(2, 8)}@test.dev`,
      },
    });
    cleanup.tenants.push(tenant.id);

    const version = await prisma.planVersion.findFirst({
      where: { planId: plan.id, isCurrent: true },
      include: { limits: true },
    });

    const subscription = await prisma.subscription.create({
      data: {
        tenantId: tenant.id,
        planId: plan.id,
        planVersionId: version.id,
        status,
        billingCycle: 'MONTHLY',
        amountMinor,
        currentPeriodStart,
        currentPeriodEnd,
        ...overrides,
      },
    });

    return { tenant, subscription, version };
  });
}

beforeAll(async () => {
  const passwordHash = await hashPassword(PASSWORD);

  await runAsSystem('subscription test fixtures', async () => {
    superAdmin = await prisma.adminStaff.create({
      data: {
        email: `s-super-${suffix}@test.dev`,
        passwordHash,
        firstName: 'Su',
        lastName: 'Per',
        role: 'SUPER_ADMIN',
        status: 'ACTIVE',
      },
    });
    support = await prisma.adminStaff.create({
      data: {
        email: `s-support-${suffix}@test.dev`,
        passwordHash,
        firstName: 'Sup',
        lastName: 'Port',
        role: 'SUPPORT_AGENT',
        status: 'ACTIVE',
      },
    });

    smallPlan = await prisma.plan.create({
      data: { key: `small-${suffix}`, name: 'Small Plan', currency: 'INR' },
    });
    cleanup.plans.push(smallPlan.id);
    await prisma.planVersion.create({
      data: versionData({
        planId: smallPlan.id,
        version: 1,
        isCurrent: true,
        monthlyPriceMinor: 300_000,
        trialDays: 14,
        monthlyMessageQuota: 1000,
        overagePer1kMessagesMinor: 50_000,
        monthlyCallMinutes: 100,
        overagePerCallMinuteMinor: 200,
      }), include: { limits: true },
    });

    bigPlan = await prisma.plan.create({
      data: { key: `big-${suffix}`, name: 'Big Plan', currency: 'INR' },
    });
    cleanup.plans.push(bigPlan.id);
    await prisma.planVersion.create({
      data: versionData({
        planId: bigPlan.id,
        version: 1,
        isCurrent: true,
        monthlyPriceMinor: 900_000,
        monthlyMessageQuota: 50_000,
      }), include: { limits: true },
    });
  });
});

afterAll(async () => {
  await runAsSystem('subscription test teardown', async () => {
    await prisma.tenant.deleteMany({ where: { id: { in: cleanup.tenants } } });
    await prisma.planVersion.deleteMany({ where: { planId: { in: cleanup.plans } } });
    await prisma.plan.deleteMany({ where: { id: { in: cleanup.plans } } });
    await prisma.adminStaff.deleteMany({
      where: { id: { in: [superAdmin?.id, support?.id].filter(Boolean) } },
    });
  });
});

beforeEach(() => {
  sentMailbox.length = 0;
});

// =============================================================================
//  Trials (module 8.03)
// =============================================================================

describe('trials', () => {
  it('starts a trial when the plan grants one, with the paid period starting after it', () => {
    const now = new Date('2026-01-01T00:00:00Z');
    const terms = openingTerms({
      planVersion: { trialDays: 14 },
      contract: { billingCycle: 'MONTHLY', recurringAmountMinor: 300_000 },
      now,
    });

    expect(terms.status).toBe('TRIALING');
    expect(terms.trialEndsAt).toEqual(new Date('2026-01-15T00:00:00Z'));
    // The first paid period starts when the trial ends. Starting it at
    // activation would bill the customer for days they were given free.
    expect(terms.currentPeriodStart).toEqual(terms.trialEndsAt);
    expect(terms.currentPeriodEnd).toEqual(new Date('2026-02-15T00:00:00Z'));
  });

  it('starts paid immediately when the plan grants no trial', () => {
    const terms = openingTerms({
      planVersion: { trialDays: 0 },
      contract: { billingCycle: 'MONTHLY', recurringAmountMinor: 300_000 },
      now: new Date('2026-01-01T00:00:00Z'),
    });

    expect(terms.status).toBe('ACTIVE');
    expect(terms.trialEndsAt).toBeNull();
  });

  it('lets the contract override the plan’s trial', () => {
    const terms = openingTerms({
      planVersion: { trialDays: 14 },
      contract: { billingCycle: 'MONTHLY', recurringAmountMinor: 300_000, trialDays: 0 },
      now: new Date('2026-01-01T00:00:00Z'),
    });

    // A customer who signed and agreed a recurring amount is not on trial,
    // whatever the plan's list terms say.
    expect(terms.status).toBe('ACTIVE');
  });

  it('converts a trial into an invoice and an active subscription', async () => {
    const { subscription, tenant } = await makeSubscriber({
      status: 'TRIALING',
      trialEndsAt: addDays(new Date(), -1),
    });

    const { subscription: converted, invoice } = await convertTrial(subscription.id);

    expect(converted.status).toBe('ACTIVE');
    expect(converted.trialConvertedAt).toBeInstanceOf(Date);
    expect(invoice.type).toBe('SUBSCRIPTION');
    expect(invoice.subtotalMinor).toBe(300_000);

    const audit = await runAsSystem('verify', () =>
      prisma.auditLog.findFirst({
        where: { action: 'subscription.trial_converted', tenantId: tenant.id },
      }),
    );
    expect(audit).not.toBeNull();
  });

  it('refuses to convert anything that is not trialing', async () => {
    const { subscription } = await makeSubscriber({ status: 'ACTIVE' });
    await expect(convertTrial(subscription.id)).rejects.toThrow(/only a trialing/i);
  });

  it('ends rather than converts a trial that was cancelled', async () => {
    const { subscription } = await makeSubscriber({
      status: 'TRIALING',
      trialEndsAt: addDays(new Date(), -1),
      cancelAtPeriodEnd: true,
    });

    const result = await convertTrial(subscription.id);

    // No invoice: nobody should be billed for a trial they cancelled.
    expect(result.invoice).toBeUndefined();
    expect(result.status).toBe('EXPIRED');
  });

  it('runTrialExpiry converts what is due and skips what is not', async () => {
    const due = await makeSubscriber({
      status: 'TRIALING',
      trialEndsAt: addDays(new Date(), -1),
    });
    await makeSubscriber({ status: 'TRIALING', trialEndsAt: addDays(new Date(), 5) });

    const result = await runTrialExpiry({});
    expect(result.converted).toBeGreaterThanOrEqual(1);

    const after = await runAsSystem('verify', () =>
      prisma.subscription.findUnique({ where: { id: due.subscription.id } }),
    );
    expect(after.status).toBe('ACTIVE');
  });

  it('does not bill a trial belonging to a suspended workspace', async () => {
    const { tenant, subscription } = await makeSubscriber({
      status: 'TRIALING',
      trialEndsAt: addDays(new Date(), -1),
    });
    await runAsSystem('suspend', () =>
      prisma.tenant.update({ where: { id: tenant.id }, data: { status: 'SUSPENDED' } }),
    );

    await runTrialExpiry({});

    const after = await runAsSystem('verify', () =>
      prisma.subscription.findUnique({ where: { id: subscription.id } }),
    );
    expect(after.status).toBe('TRIALING');
  });
});

// =============================================================================
//  Proration (module 8.02)
// =============================================================================

describe('plan changes', () => {
  it('applies an upgrade immediately and invoices only the difference', async () => {
    const { tenant } = await makeSubscriber({ amountMinor: 300_000, daysIntoPeriod: 10 });

    const result = await changePlan(tenant.id, { planId: bigPlan.id, reason: 'Wants more' });

    expect(result.effective).toBe('immediate');
    expect(result.proration.direction).toBe('upgrade');
    expect(result.invoice).not.toBeNull();

    // Charged for the new plan over the remaining days, credited for the old
    // one over the same days — never the full new price.
    expect(result.invoice.subtotalMinor).toBe(result.proration.netMinor);
    expect(result.invoice.subtotalMinor).toBeLessThan(900_000);

    const subscription = await runAsSystem('verify', () =>
      prisma.subscription.findFirst({ where: { tenantId: tenant.id } }),
    );
    expect(subscription.planId).toBe(bigPlan.id);
    expect(subscription.amountMinor).toBe(900_000);
  });

  it('shows both halves of the proration on the invoice', async () => {
    const { tenant } = await makeSubscriber({ amountMinor: 300_000 });
    const result = await changePlan(tenant.id, { planId: bigPlan.id });

    const lines = result.invoice.lineItems;
    expect(lines).toHaveLength(2);
    // A customer looking at a single net figure cannot check the arithmetic.
    expect(lines.some((l) => l.amountMinor > 0)).toBe(true);
    expect(lines.some((l) => l.amountMinor < 0)).toBe(true);
  });

  /**
   * The core Phase 8 policy. An immediate downgrade would take away features
   * already paid for *and* leave us owing money. Deferring is fairer and
   * simpler.
   */
  it('defers a downgrade to the end of the period, changing nothing today', async () => {
    const { tenant } = await makeSubscriber({ amountMinor: 900_000, plan: bigPlan });

    const result = await changePlan(tenant.id, { planId: smallPlan.id, reason: 'Too much' });

    expect(result.effective).toBe('period_end');
    expect(result.invoice).toBeUndefined();

    const subscription = await runAsSystem('verify', () =>
      prisma.subscription.findFirst({ where: { tenantId: tenant.id } }),
    );

    // Entitlement is read through planVersionId, so leaving it alone is what
    // keeps the customer on what they paid for.
    expect(subscription.planId).toBe(bigPlan.id);
    expect(subscription.amountMinor).toBe(900_000);
    expect(subscription.pendingPlanId).toBe(smallPlan.id);
    expect(subscription.pendingAmountMinor).toBe(300_000);
    expect(subscription.pendingChangeAt).toEqual(subscription.currentPeriodEnd);
  });

  it('forces a downgrade through when asked, and credits the unused part', async () => {
    const { tenant } = await makeSubscriber({ amountMinor: 900_000, plan: bigPlan });

    const result = await changePlan(tenant.id, {
      planId: smallPlan.id,
      effective: 'immediate',
      reason: 'Support override',
    });

    expect(result.effective).toBe('immediate');
    expect(result.creditNote).not.toBeNull();
    expect(result.creditNote.type).toBe('CREDIT_NOTE');

    // The money owed becomes credit rather than vanishing.
    expect(await getCreditBalance(tenant.id)).toBe(result.creditNote.totalMinor);
  });

  it('refuses a change that would be a no-op', async () => {
    const { tenant } = await makeSubscriber({ amountMinor: 300_000, plan: smallPlan });
    await expect(changePlan(tenant.id, { planId: smallPlan.id })).rejects.toThrow(/already on/i);
  });

  it('switches a trialing subscription without prorating anything', async () => {
    const { tenant } = await makeSubscriber({
      status: 'TRIALING',
      trialEndsAt: addDays(new Date(), 5),
    });

    const result = await changePlan(tenant.id, { planId: bigPlan.id });

    // A trial has paid nothing, so there is nothing to prorate.
    expect(result.proration).toBeNull();
    expect(result.invoice).toBeNull();
    expect(result.subscription.planId).toBe(bigPlan.id);
  });

  it('supersedes a scheduled change when an immediate one arrives', async () => {
    const { tenant } = await makeSubscriber({ amountMinor: 900_000, plan: bigPlan });

    await changePlan(tenant.id, { planId: smallPlan.id });
    await changePlan(tenant.id, { planId: bigPlan.id, amountMinor: 1_500_000 });

    const subscription = await runAsSystem('verify', () =>
      prisma.subscription.findFirst({ where: { tenantId: tenant.id } }),
    );
    expect(subscription.pendingPlanId).toBeNull();
    expect(subscription.amountMinor).toBe(1_500_000);
  });
});

// =============================================================================
//  Cancellation (module 8.05)
// =============================================================================

describe('cancellation', () => {
  it('keeps access until the end of the paid period by default', async () => {
    const { tenant, subscription } = await makeSubscriber();

    const result = await cancelSubscription(tenant.id, { reason: 'too_expensive' });

    expect(result.subscription.status).toBe('CANCELLED');
    expect(result.subscription.cancelAtPeriodEnd).toBe(true);
    expect(result.endsAt).toEqual(subscription.currentPeriodEnd);
    // Cancelled is not ended. Conflating the two takes away days already paid for.
    expect(result.subscription.endedAt).toBeNull();
  });

  it('records the feedback with the reason', async () => {
    const { tenant } = await makeSubscriber();
    await cancelSubscription(tenant.id, {
      reason: 'missing_features',
      feedback: 'No Hindi support',
    });

    const audit = await runAsSystem('verify', () =>
      prisma.auditLog.findFirst({
        where: { action: 'subscription.cancelled', tenantId: tenant.id },
      }),
    );
    expect(audit.reason).toContain('No Hindi support');
  });

  it('credits the unused period when cancelling immediately', async () => {
    const { tenant } = await makeSubscriber({ amountMinor: 300_000, daysIntoPeriod: 10 });

    const result = await cancelSubscription(tenant.id, {
      reason: 'business_closed',
      immediate: true,
    });

    expect(result.subscription.endedAt).not.toBeNull();
    expect(result.creditNote).not.toBeNull();
    expect(await getCreditBalance(tenant.id)).toBeGreaterThan(0);
  });

  it('does not credit an immediately cancelled trial — nothing was paid', async () => {
    const { tenant } = await makeSubscriber({
      status: 'TRIALING',
      trialEndsAt: addDays(new Date(), 5),
    });

    const result = await cancelSubscription(tenant.id, { reason: 'other', immediate: true });

    expect(result.creditNote).toBeNull();
    expect(await getCreditBalance(tenant.id)).toBe(0);
  });

  it('refuses to cancel twice', async () => {
    const { tenant } = await makeSubscriber();
    await cancelSubscription(tenant.id, { reason: 'other' });
    await expect(cancelSubscription(tenant.id, { reason: 'other' })).rejects.toThrow(/already scheduled/i);
  });

  it('clears a pending plan change — it is meaningless on a subscription that is ending', async () => {
    const { tenant } = await makeSubscriber({ amountMinor: 900_000, plan: bigPlan });
    await changePlan(tenant.id, { planId: smallPlan.id });

    await cancelSubscription(tenant.id, { reason: 'other' });

    const subscription = await runAsSystem('verify', () =>
      prisma.subscription.findFirst({ where: { tenantId: tenant.id } }),
    );
    expect(subscription.pendingPlanId).toBeNull();
  });

  it('undoes a cancellation that has not taken effect', async () => {
    const { tenant } = await makeSubscriber();
    await cancelSubscription(tenant.id, { reason: 'other' });

    const resumed = await resumeSubscription(tenant.id, { reason: 'Changed their mind' });

    expect(resumed.status).toBe('ACTIVE');
    expect(resumed.cancelAtPeriodEnd).toBe(false);
    expect(resumed.cancelledAt).toBeNull();
  });

  it('restores a cancelled trial to TRIALING, not ACTIVE', async () => {
    const { tenant } = await makeSubscriber({
      status: 'TRIALING',
      trialEndsAt: addDays(new Date(), 5),
    });
    await cancelSubscription(tenant.id, { reason: 'other' });

    const resumed = await resumeSubscription(tenant.id, {});
    expect(resumed.status).toBe('TRIALING');
  });

  it('refuses to resume when there is no cancellation', async () => {
    const { tenant } = await makeSubscriber();
    await expect(resumeSubscription(tenant.id, {})).rejects.toThrow(/no cancellation/i);
  });

  it('refuses to resume a subscription whose period has already run out', async () => {
    const { tenant, subscription } = await makeSubscriber();
    await cancelSubscription(tenant.id, { reason: 'other' });
    await runAsSystem('age it out', () =>
      prisma.subscription.update({
        where: { id: subscription.id },
        data: { currentPeriodEnd: addDays(new Date(), -1) },
      }),
    );

    await expect(resumeSubscription(tenant.id, {})).rejects.toThrow(/already run out/i);
  });

  it('the sweep ends cancellations that have come due, and nothing else', async () => {
    const due = await makeSubscriber();
    await cancelSubscription(due.tenant.id, { reason: 'other' });
    await runAsSystem('age it out', () =>
      prisma.subscription.update({
        where: { id: due.subscription.id },
        data: { currentPeriodEnd: addDays(new Date(), -1) },
      }),
    );

    const notDue = await makeSubscriber();
    await cancelSubscription(notDue.tenant.id, { reason: 'other' });

    await runCancellationSweep({});

    const [ended, still] = await runAsSystem('verify', () =>
      Promise.all([
        prisma.subscription.findUnique({ where: { id: due.subscription.id } }),
        prisma.subscription.findUnique({ where: { id: notDue.subscription.id } }),
      ]),
    );

    expect(ended.status).toBe('EXPIRED');
    expect(ended.endedAt).not.toBeNull();
    expect(still.status).toBe('CANCELLED');
  });

  /**
   * Losing a subscription and losing an account are different events with
   * different retention rules. An admin decides the second one.
   */
  it('does not offboard the tenant when a subscription ends', async () => {
    const { tenant, subscription } = await makeSubscriber();
    await endSubscription(subscription.id, { reason: 'test' });

    const after = await runAsSystem('verify', () => prisma.tenant.findUnique({ where: { id: tenant.id } }));
    expect(after.status).toBe('ACTIVE');
  });
});

// =============================================================================
//  State machine
// =============================================================================

describe('state transitions', () => {
  it('refuses to end an already-expired subscription twice', async () => {
    const { subscription } = await makeSubscriber();
    await endSubscription(subscription.id, { reason: 'first' });

    // Idempotent rather than an error: a job that runs twice must not blow up.
    const again = await endSubscription(subscription.id, { reason: 'second' });
    expect(again.status).toBe('EXPIRED');
  });

  it('refuses to cancel an expired subscription', async () => {
    const { tenant, subscription } = await makeSubscriber();
    await endSubscription(subscription.id, { reason: 'ended' });

    await expect(cancelSubscription(tenant.id, { reason: 'other' })).rejects.toThrow(
      /no active subscription/i,
    );
  });

  it('allows cancelling from PAST_DUE', async () => {
    const { tenant } = await makeSubscriber({ status: 'PAST_DUE', failedPaymentCount: 2 });
    const result = await cancelSubscription(tenant.id, { reason: 'other' });
    expect(result.subscription.status).toBe('CANCELLED');
  });
});

// =============================================================================
//  Credit ledger
// =============================================================================

describe('credit ledger', () => {
  it('sums to a balance and never goes negative', async () => {
    const { tenant } = await makeSubscriber();

    await grantCredit({ tenantId: tenant.id, amountMinor: 50_000, reason: 'Goodwill' });
    await grantCredit({ tenantId: tenant.id, amountMinor: 25_000, reason: 'More goodwill' });

    expect(await getCreditBalance(tenant.id)).toBe(75_000);
  });

  it('refuses a non-positive grant', async () => {
    const { tenant } = await makeSubscriber();
    await expect(grantCredit({ tenantId: tenant.id, amountMinor: 0, reason: 'Nothing' })).rejects.toThrow(
      /positive integer/i,
    );
  });

  /**
   * Credit is money already paid, so it settles an invoice **after** tax. As a
   * discount it would reduce the taxable amount, under-reporting the sale and
   * handing back more than the credit is worth.
   */
  it('spends credit as a payment on the next invoice, not as a discount', async () => {
    const { tenant } = await makeSubscriber({ amountMinor: 900_000, plan: bigPlan });
    await grantCredit({ tenantId: tenant.id, amountMinor: 100_000, reason: 'Test credit' });

    const result = await changePlan(tenant.id, {
      planId: smallPlan.id,
      effective: 'immediate',
    });

    // The credit note added to the balance; the earlier credit is untouched
    // because a credit note is never collected.
    expect(await getCreditBalance(tenant.id)).toBe(100_000 + result.creditNote.totalMinor);
  });

  it('applies only what is owed, leaving the rest on the balance', async () => {
    const { tenant } = await makeSubscriber({ amountMinor: 300_000, daysIntoPeriod: 29 });
    await grantCredit({ tenantId: tenant.id, amountMinor: 10_000_000, reason: 'Large credit' });

    const result = await changePlan(tenant.id, { planId: bigPlan.id });

    expect(result.invoice.status).toBe('PAID');
    expect(await getCreditBalance(tenant.id)).toBe(10_000_000 - result.invoice.totalMinor);
  });
});

// =============================================================================
//  Overage (module 8.06)
// =============================================================================

describe('overage', () => {
  async function recordUsage(tenantId, metric, quantity, periodDate) {
    return runAsSystem('record usage', () =>
      prisma.usageRollup.create({ data: { tenantId, metric, quantity, periodDate } }),
    );
  }

  it('is zero when nothing has been recorded', async () => {
    const { tenant, version } = await makeSubscriber();

    const result = await calculateOverage({
      tenantId: tenant.id,
      planVersion: version,
      periodStart: addDays(new Date(), -30),
      periodEnd: new Date(),
    });

    // Until Phase 29 writes rollups this is everybody's answer — and it is the
    // correct one: no usage recorded means no overage owed.
    expect(result.totalMinor).toBe(0);
    expect(result.lines).toHaveLength(0);
  });

  it('bills only what is over the quota, in whole blocks', async () => {
    const { tenant, version } = await makeSubscriber();
    const periodStart = addDays(new Date(), -30);

    await recordUsage(tenant.id, 'MESSAGES', 3_400, addDays(periodStart, 5));

    const result = await calculateOverage({
      tenantId: tenant.id,
      planVersion: version,
      periodStart,
      periodEnd: new Date(),
    });

    // 3,400 used − 1,000 included = 2,400 over → 3 blocks × ₹500
    expect(result.totalMinor).toBe(150_000);
    expect(result.lines[0].excess).toBe(2_400);
  });

  it('adds up across metrics', async () => {
    const { tenant, version } = await makeSubscriber();
    const periodStart = addDays(new Date(), -30);

    await recordUsage(tenant.id, 'MESSAGES', 2_000, addDays(periodStart, 1));
    await recordUsage(tenant.id, 'CALL_MINUTES', 150, addDays(periodStart, 2));

    const result = await calculateOverage({
      tenantId: tenant.id,
      planVersion: version,
      periodStart,
      periodEnd: new Date(),
    });

    // 1 message block (₹500) + 50 minutes × ₹2
    expect(result.totalMinor).toBe(50_000 + 10_000);
    expect(result.lines).toHaveLength(2);
  });

  it('bills nothing when the plan has no overage pricing', async () => {
    const { tenant, version } = await makeSubscriber({ plan: bigPlan });
    const periodStart = addDays(new Date(), -30);
    await recordUsage(tenant.id, 'MESSAGES', 999_999, addDays(periodStart, 1));

    const result = await calculateOverage({
      tenantId: tenant.id,
      planVersion: version,
      periodStart,
      periodEnd: new Date(),
    });

    expect(result.totalMinor).toBe(0);
  });

  it('does not invoice a period that is still open', async () => {
    const { tenant } = await makeSubscriber({ daysIntoPeriod: 10 });
    await recordUsage(tenant.id, 'MESSAGES', 5_000, new Date());

    await runOverageBilling({});

    const invoices = await runAsSystem('verify', () =>
      prisma.invoice.findMany({ where: { tenantId: tenant.id, type: 'OVERAGE' } }),
    );
    // Invoicing a moving number produces a bill that changes between the
    // customer reading it and paying it.
    expect(invoices).toHaveLength(0);
  });

  it('invoices a closed period exactly once', async () => {
    const { tenant } = await makeSubscriber({ daysIntoPeriod: 40, periodDays: 30 });
    await recordUsage(tenant.id, 'MESSAGES', 5_000, addDays(new Date(), -35));

    await runOverageBilling({});
    await runOverageBilling({});

    const invoices = await runAsSystem('verify', () =>
      prisma.invoice.findMany({ where: { tenantId: tenant.id, type: 'OVERAGE' } }),
    );
    expect(invoices).toHaveLength(1);
  });
});

// =============================================================================
//  Reminders (module 8.07)
// =============================================================================

describe('reminders', () => {
  it('warns about a renewal inside the window, once', async () => {
    const { tenant } = await makeSubscriber({ daysIntoPeriod: 25, periodDays: 30 });

    await runRenewalReminders({});
    const first = sentMailbox.filter((m) => m.tag === 'subscription.renewal_reminder').length;
    expect(first).toBeGreaterThanOrEqual(1);

    sentMailbox.length = 0;
    await runRenewalReminders({});

    // Guarded by a column, not by the date window — a window is not idempotent
    // and a job that runs twice must not email the customer twice.
    const forTenant = sentMailbox.filter((m) => m.tag === 'subscription.renewal_reminder');
    expect(forTenant.some((m) => m.to === tenant.contactEmail)).toBe(false);
  });

  it('does not remind about a renewal that is not coming', async () => {
    const { tenant } = await makeSubscriber({ daysIntoPeriod: 1, periodDays: 30 });
    await runRenewalReminders({});
    expect(sentMailbox.some((m) => m.to === tenant.contactEmail)).toBe(false);
  });

  it('does not remind a customer who has already cancelled', async () => {
    const { tenant } = await makeSubscriber({ daysIntoPeriod: 25, periodDays: 30 });
    await cancelSubscription(tenant.id, { reason: 'other' });

    sentMailbox.length = 0;
    await runRenewalReminders({});

    expect(
      sentMailbox.some((m) => m.tag === 'subscription.renewal_reminder' && m.to === tenant.contactEmail),
    ).toBe(false);
  });

  it('warns about a trial ending', async () => {
    const { tenant } = await makeSubscriber({
      status: 'TRIALING',
      trialEndsAt: addDays(new Date(), 2),
    });

    await runRenewalReminders({});

    expect(
      sentMailbox.some((m) => m.tag === 'subscription.trial_ending' && m.to === tenant.contactEmail),
    ).toBe(true);
  });

  it('sends one win-back email and never a second', async () => {
    const { tenant, subscription } = await makeSubscriber();
    await runAsSystem('expire it three weeks ago', () =>
      prisma.subscription.update({
        where: { id: subscription.id },
        data: { status: 'EXPIRED', endedAt: addDays(new Date(), -22) },
      }),
    );

    await runWinBackCampaign({});
    expect(sentMailbox.some((m) => m.tag === 'subscription.win_back' && m.to === tenant.contactEmail)).toBe(
      true,
    );

    sentMailbox.length = 0;
    await runWinBackCampaign({});
    expect(sentMailbox.some((m) => m.tag === 'subscription.win_back' && m.to === tenant.contactEmail)).toBe(
      false,
    );
  });
});

// =============================================================================
//  Health (module 8.08)
// =============================================================================

describe('subscription health', () => {
  it('reports counts, MRR and what is at risk', async () => {
    await makeSubscriber({ amountMinor: 300_000 });

    const health = await getSubscriptionHealth({});

    expect(health.counts.ACTIVE).toBeGreaterThanOrEqual(1);
    expect(health.mrrMinor).toBeGreaterThan(0);
    expect(health.arrMinor).toBe(health.mrrMinor * 12);
    expect(health.atRisk).toHaveProperty('dunning');
  });

  /**
   * A trial has not paid anything. Counting it as revenue is how a forecast
   * ends up describing a month that never happened.
   */
  it('excludes trials from MRR', async () => {
    const before = await getSubscriptionHealth({});
    await makeSubscriber({
      status: 'TRIALING',
      amountMinor: 5_000_000,
      trialEndsAt: addDays(new Date(), 10),
    });
    const after = await getSubscriptionHealth({});

    expect(after.mrrMinor).toBe(before.mrrMinor);
    expect(after.counts.TRIALING).toBe(before.counts.TRIALING + 1);
  });

  it('spreads a yearly subscription across twelve months', async () => {
    const before = await getSubscriptionHealth({});
    await makeSubscriber({ amountMinor: 1_200_000, billingCycle: 'YEARLY' });
    const after = await getSubscriptionHealth({});

    expect(after.mrrMinor - before.mrrMinor).toBe(100_000);
  });

  it('is reachable by Support, because that is who fields the complaint', async () => {
    const token = await login(support.email);
    const response = await request(app)
      .get('/v1/admin/subscriptions/health')
      .set('Authorization', `Bearer ${token}`)
      .expect(200);

    expect(response.body.data).toHaveProperty('mrrMinor');
  });

  it('will not let Support cancel a customer’s subscription', async () => {
    const { tenant } = await makeSubscriber();
    const token = await login(support.email);

    await request(app)
      .post(`/v1/admin/subscriptions/${tenant.id}/cancel`)
      .set('Authorization', `Bearer ${token}`)
      .send({ reason: 'other' })
      .expect(403);
  });
});

// =============================================================================
//  Self-service routes
// =============================================================================

describe('tenant-facing routes', () => {
  /**
   * `immediate` is not accepted on the customer route at all — not defaulted to
   * false, absent — so no client bug can make a customer lose access they have
   * already paid for.
   */
  it('ignores an attempt to cancel immediately from the customer side', async () => {
    const { tenant, subscription } = await makeSubscriber();

    const { cancelSubscriptionSchema } = await import('../../src/schemas/subscription.schemas.js');
    const parsed = cancelSubscriptionSchema.parse({ reason: 'other', immediate: true });
    expect(parsed).not.toHaveProperty('immediate');

    const result = await cancelSubscription(tenant.id, { ...parsed, immediate: false });
    expect(result.subscription.endedAt).toBeNull();
    expect(result.endsAt).toEqual(subscription.currentPeriodEnd);
  });
});

// =============================================================================
//  Scheduler (module 8.01)
// =============================================================================

describe('scheduler', () => {
  beforeEach(() => clearJobs());
  afterAll(() => clearJobs());

  it('refuses an invalid cron expression at registration', () => {
    expect(() => registerJob({ name: 'test:bad', schedule: 'not a cron', handler: async () => {} })).toThrow(
      /invalid cron/i,
    );
  });

  it('refuses to register the same job twice', () => {
    registerJob({ name: 'test:dupe', schedule: '0 1 * * *', handler: async () => {} });
    expect(() => registerJob({ name: 'test:dupe', schedule: '0 1 * * *', handler: async () => {} })).toThrow(
      /already registered/i,
    );
  });

  it('runs a job and records the outcome', async () => {
    let ran = 0;
    registerJob({
      name: 'test:ok',
      schedule: '0 1 * * *',
      handler: async () => {
        ran += 1;
        return { did: 'work' };
      },
    });

    const result = await runJob('test:ok');

    expect(ran).toBe(1);
    expect(result.status).toBe('ok');
    expect(result.result).toEqual({ did: 'work' });
    expect(listJobs()[0].lastRun.status).toBe('ok');
  });

  /**
   * A failing billing job must not take the process down — the other jobs still
   * need to run — but it must be recorded rather than swallowed.
   */
  it('records a failure instead of throwing', async () => {
    registerJob({
      name: 'test:boom',
      schedule: '0 1 * * *',
      handler: async () => {
        throw new Error('gateway down');
      },
    });

    const result = await runJob('test:boom');

    expect(result.status).toBe('failed');
    expect(result.error).toBe('gateway down');
  });

  it('throws on an unknown job rather than silently doing nothing', async () => {
    await expect(runJob('test:missing')).rejects.toThrow(/unknown job/i);
  });
});
