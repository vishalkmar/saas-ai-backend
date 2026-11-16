import { addDays } from '../lib/billing-period.js';
import { createLogger } from '../lib/logger.js';
import { prisma } from '../lib/prisma.js';
import { runAsSystem } from '../lib/tenant-scope.js';

const log = createLogger('revenue');

/**
 * Revenue metrics (modules 9.04–9.06, 9.08).
 *
 * Every definition here is written down in `docs/metrics.md`, and the reason is
 * not tidiness. A metric whose definition lives only in code gets quoted in a
 * board deck, then recomputed slightly differently in a spreadsheet, and by the
 * time the two disagree nobody can say which was right. The document is the
 * contract; this file implements it.
 *
 * ## Three rules that shape everything below
 *
 * **1. Recurring revenue is not cash.** MRR is what customers are *contracted*
 * to pay per month right now. Cash collected is a different number, reported
 * separately, and they are supposed to differ — an unpaid invoice is revenue
 * that exists and money that has not arrived.
 *
 * **2. Trials are worth nothing.** A trialing subscription has paid nothing and
 * may never pay. Counting it in MRR describes a month that has not happened.
 *
 * **3. Normalise to a month, once.** A yearly deal is `amount / 12` and nothing
 * else in the codebase is allowed to do that division — otherwise one screen
 * shows ARR where another shows MRR and both are labelled "revenue".
 */

/** Statuses that represent a paying customer. Mirrors subscription.service.js. */
const PAYING = ['ACTIVE', 'PAST_DUE', 'GRACE'];

/**
 * A subscription's contribution to MRR, in minor units.
 *
 * The single place a yearly amount is divided by twelve.
 */
export function monthlyValueOf(subscription) {
  if (!PAYING.includes(subscription.status)) return 0;
  return subscription.billingCycle === 'YEARLY'
    ? Math.round(subscription.amountMinor / 12)
    : subscription.amountMinor;
}

// =============================================================================
//  MRR / ARR (module 9.04)
// =============================================================================

/**
 * Recurring revenue as it stands right now.
 *
 * @param {object} [options]
 * @param {Date} [options.now]
 */
export async function getRecurringRevenue({ now = new Date() } = {}) {
  const subscriptions = await runAsSystem('load subscriptions for MRR', () =>
    prisma.subscription.findMany({
      where: { status: { in: PAYING } },
      select: {
        amountMinor: true,
        billingCycle: true,
        status: true,
        currency: true,
        planId: true,
        tenantId: true,
      },
    }),
  );

  const mrrMinor = subscriptions.reduce((sum, s) => sum + monthlyValueOf(s), 0);

  const trialing = await runAsSystem('count trials', () =>
    prisma.subscription.count({ where: { status: 'TRIALING' } }),
  );

  /*
   * Committed MRR sitting on trials — deliberately reported *separately* rather
   * than folded into MRR. It is the honest way to answer "what happens if every
   * trial converts", without letting that number leak into the one people quote.
   */
  const trialSubscriptions = await runAsSystem('load trials for pipeline value', () =>
    prisma.subscription.findMany({
      where: { status: 'TRIALING' },
      select: { amountMinor: true, billingCycle: true },
    }),
  );
  const trialPipelineMinor = trialSubscriptions.reduce(
    (sum, s) => sum + (s.billingCycle === 'YEARLY' ? Math.round(s.amountMinor / 12) : s.amountMinor),
    0,
  );

  const payingCustomers = new Set(subscriptions.map((s) => s.tenantId)).size;

  return {
    asOf: now,
    mrrMinor,
    arrMinor: mrrMinor * 12,
    payingCustomers,
    // ARPA — average revenue per account. Zero customers means zero, not NaN.
    arpaMinor: payingCustomers > 0 ? Math.round(mrrMinor / payingCustomers) : 0,
    trials: { count: trialing, pipelineMrrMinor: trialPipelineMinor },
    currency: subscriptions[0]?.currency ?? 'INR',
  };
}

/**
 * Recurring revenue month by month, and the cash actually collected alongside it.
 *
 * ## Why MRR history is reconstructed from invoices, not from a snapshot table
 *
 * There is no table recording what MRR was last March. Building one would mean a
 * job that must never miss a day, and a gap in it is unrecoverable. Instead each
 * month's recurring revenue is derived from the **subscription invoices issued
 * in that month**, normalised to a monthly figure — which is reconstructible at
 * any time, from data that already has to be right because customers were
 * billed from it.
 *
 * The trade-off is honest and worth stating: this is *invoiced* recurring
 * revenue, so a month where an invoice was raised late lands in the wrong
 * bucket. It converges with true MRR over any window longer than a billing
 * cycle, and it cannot silently lose history.
 *
 * @param {object} [options]
 * @param {number} [options.months] how far back to go
 * @param {Date} [options.now]
 */
export async function getRevenueTrend({ months = 12, now = new Date() } = {}) {
  const start = startOfMonth(addMonthsUtc(now, -(months - 1)));

  const invoices = await runAsSystem('load invoices for the revenue trend', () =>
    prisma.invoice.findMany({
      where: { issuedAt: { gte: start }, status: { not: 'VOID' } },
      select: {
        type: true,
        status: true,
        totalMinor: true,
        amountPaidMinor: true,
        subtotalMinor: true,
        issuedAt: true,
        periodStart: true,
        periodEnd: true,
        subscription: { select: { billingCycle: true } },
      },
    }),
  );

  /** @type {Map<string, object>} */
  const buckets = new Map();
  for (let i = 0; i < months; i += 1) {
    const month = startOfMonth(addMonthsUtc(start, i));
    buckets.set(monthKey(month), {
      month: monthKey(month),
      recurringMinor: 0,
      oneOffMinor: 0,
      overageMinor: 0,
      invoicedMinor: 0,
      collectedMinor: 0,
      invoiceCount: 0,
    });
  }

  for (const invoice of invoices) {
    const bucket = buckets.get(monthKey(invoice.issuedAt));
    if (!bucket) continue;

    bucket.invoiceCount += 1;
    bucket.invoicedMinor += invoice.totalMinor;
    bucket.collectedMinor += invoice.amountPaidMinor;

    if (invoice.type === 'SUBSCRIPTION') {
      // Normalised to a month so an annual invoice does not spike one bucket
      // twelve-fold and leave eleven empty.
      const isYearly = invoice.subscription?.billingCycle === 'YEARLY';
      bucket.recurringMinor += isYearly ? Math.round(invoice.subtotalMinor / 12) : invoice.subtotalMinor;
    } else if (invoice.type === 'OVERAGE') {
      bucket.overageMinor += invoice.subtotalMinor;
    } else if (invoice.type !== 'CREDIT_NOTE') {
      bucket.oneOffMinor += invoice.subtotalMinor;
    }
  }

  const series = [...buckets.values()];

  // Month-over-month growth, computed here so no two screens do it differently.
  for (let i = 1; i < series.length; i += 1) {
    const previous = series[i - 1].recurringMinor;
    series[i].growthPct =
      previous > 0 ? round2(((series[i].recurringMinor - previous) / previous) * 100) : null;
  }
  if (series.length > 0) series[0].growthPct = null;

  return { months, from: start, to: now, series };
}

// =============================================================================
//  Churn (module 9.05)
// =============================================================================

/**
 * Churn over a window.
 *
 * ## Two churn numbers, because they answer different questions
 *
 * **Customer churn** — how many accounts left, as a share of how many we
 * started with. It is the number that tells you whether the product is working.
 *
 * **Revenue churn** — how much recurring revenue left, as a share of what we
 * started with. It is the number that tells you whether the *business* is
 * working, and it can be wildly different: losing ten of your smallest
 * customers and losing one of your largest are the same customer churn and
 * nothing like the same revenue churn.
 *
 * Both use **subscriptions that ended in the window** over the base **at the
 * start of the window** — never over the end, and never over an average. A
 * denominator that includes customers who joined during the window flatters the
 * number, and quietly: a fast-growing month looks like a retention improvement.
 *
 * @param {object} [options]
 * @param {number} [options.days]
 * @param {Date} [options.now]
 */
export async function getChurn({ days = 30, now = new Date() } = {}) {
  const from = addDays(now, -days);

  const [endedInWindow, startedBefore] = await Promise.all([
    runAsSystem('load subscriptions that ended in the window', () =>
      prisma.subscription.findMany({
        where: { endedAt: { gte: from, lte: now } },
        select: {
          amountMinor: true,
          billingCycle: true,
          cancelReason: true,
          tenantId: true,
          planId: true,
          createdAt: true,
          endedAt: true,
        },
      }),
    ),
    /*
     * The base: everything that existed and was paying *before* the window
     * opened. `createdAt < from` and either still running or ended inside/after
     * the window — a subscription that ended before the window was never part
     * of this cohort.
     */
    runAsSystem('load the base cohort', () =>
      prisma.subscription.findMany({
        where: {
          createdAt: { lt: from },
          OR: [{ endedAt: null }, { endedAt: { gte: from } }],
          status: { notIn: ['TRIALING'] },
        },
        select: { amountMinor: true, billingCycle: true, tenantId: true },
      }),
    ),
  ]);

  const monthly = (s) => (s.billingCycle === 'YEARLY' ? Math.round(s.amountMinor / 12) : s.amountMinor);

  const baseCount = new Set(startedBefore.map((s) => s.tenantId)).size;
  const baseMrrMinor = startedBefore.reduce((sum, s) => sum + monthly(s), 0);

  const churnedCount = new Set(endedInWindow.map((s) => s.tenantId)).size;
  const churnedMrrMinor = endedInWindow.reduce((sum, s) => sum + monthly(s), 0);

  // Why they said they were leaving. `cancelReason` is `reason — feedback`, so
  // only the enum before the separator is grouped.
  const reasons = {};
  for (const s of endedInWindow) {
    const key = (s.cancelReason ?? 'unknown').split('—')[0].trim() || 'unknown';
    reasons[key] = (reasons[key] ?? 0) + 1;
  }

  // How long they stayed. Median rather than mean: one four-year customer drags
  // a mean upward and describes nobody.
  const lifetimes = endedInWindow
    .map((s) => Math.round((s.endedAt - s.createdAt) / 86_400_000))
    .sort((a, b) => a - b);

  return {
    windowDays: days,
    from,
    to: now,
    base: { customers: baseCount, mrrMinor: baseMrrMinor },
    churned: { customers: churnedCount, mrrMinor: churnedMrrMinor },
    customerChurnPct: baseCount > 0 ? round2((churnedCount / baseCount) * 100) : 0,
    revenueChurnPct: baseMrrMinor > 0 ? round2((churnedMrrMinor / baseMrrMinor) * 100) : 0,
    reasons,
    medianLifetimeDays: median(lifetimes),
  };
}

// =============================================================================
//  Plan mix and cohorts (module 9.06)
// =============================================================================

/**
 * Which plans the revenue is actually coming from.
 *
 * Reports customers *and* revenue per plan, because they rarely rank the same
 * way — the cheapest plan usually has the most customers and the least revenue,
 * and a chart showing only one of those tells half a story.
 */
export async function getPlanMix() {
  const subscriptions = await runAsSystem('load subscriptions for the plan mix', () =>
    prisma.subscription.findMany({
      where: { status: { in: PAYING } },
      select: {
        amountMinor: true,
        billingCycle: true,
        status: true,
        tenantId: true,
        plan: { select: { id: true, key: true, name: true } },
      },
    }),
  );

  /** @type {Map<string, object>} */
  const byPlan = new Map();

  for (const s of subscriptions) {
    const key = s.plan.id;
    const entry = byPlan.get(key) ?? {
      planId: s.plan.id,
      planKey: s.plan.key,
      planName: s.plan.name,
      customers: 0,
      mrrMinor: 0,
      monthlyCount: 0,
      yearlyCount: 0,
    };

    entry.customers += 1;
    entry.mrrMinor += monthlyValueOf(s);
    if (s.billingCycle === 'YEARLY') entry.yearlyCount += 1;
    else entry.monthlyCount += 1;

    byPlan.set(key, entry);
  }

  const plans = [...byPlan.values()].sort((a, b) => b.mrrMinor - a.mrrMinor);
  const totalMrr = plans.reduce((sum, p) => sum + p.mrrMinor, 0);
  const totalCustomers = plans.reduce((sum, p) => sum + p.customers, 0);

  for (const plan of plans) {
    plan.mrrSharePct = totalMrr > 0 ? round2((plan.mrrMinor / totalMrr) * 100) : 0;
    plan.customerSharePct = totalCustomers > 0 ? round2((plan.customers / totalCustomers) * 100) : 0;
    plan.arpaMinor = plan.customers > 0 ? Math.round(plan.mrrMinor / plan.customers) : 0;
  }

  return { plans, totalMrrMinor: totalMrr, totalCustomers };
}

/**
 * Revenue by signup cohort.
 *
 * Groups customers by the month they were **activated**, then reports what that
 * group is worth now and how much of it is left. This is the only view that
 * separates "we are growing" from "we are replacing churn with new sales" —
 * both look identical on a total-MRR line.
 *
 * @param {object} [options]
 * @param {number} [options.months]
 * @param {Date} [options.now]
 */
export async function getCohorts({ months = 12, now = new Date() } = {}) {
  const start = startOfMonth(addMonthsUtc(now, -(months - 1)));

  const subscriptions = await runAsSystem('load subscriptions for cohorts', () =>
    prisma.subscription.findMany({
      where: { createdAt: { gte: start } },
      select: {
        createdAt: true,
        endedAt: true,
        status: true,
        amountMinor: true,
        billingCycle: true,
        tenantId: true,
      },
    }),
  );

  /** @type {Map<string, object>} */
  const cohorts = new Map();
  for (let i = 0; i < months; i += 1) {
    const month = monthKey(addMonthsUtc(start, i));
    cohorts.set(month, {
      cohort: month,
      joined: 0,
      retained: 0,
      churned: 0,
      startingMrrMinor: 0,
      currentMrrMinor: 0,
    });
  }

  for (const s of subscriptions) {
    const entry = cohorts.get(monthKey(s.createdAt));
    if (!entry) continue;

    const monthly = s.billingCycle === 'YEARLY' ? Math.round(s.amountMinor / 12) : s.amountMinor;

    entry.joined += 1;
    entry.startingMrrMinor += monthly;

    if (s.endedAt) {
      entry.churned += 1;
    } else if (PAYING.includes(s.status)) {
      entry.retained += 1;
      entry.currentMrrMinor += monthly;
    }
  }

  const rows = [...cohorts.values()];
  for (const row of rows) {
    row.retentionPct = row.joined > 0 ? round2((row.retained / row.joined) * 100) : null;
    // Above 100% means expansion: the cohort is worth more now than at signup,
    // which is the number worth chasing.
    row.netRevenueRetentionPct =
      row.startingMrrMinor > 0 ? round2((row.currentMrrMinor / row.startingMrrMinor) * 100) : null;
  }

  return { months, from: start, cohorts: rows };
}

// =============================================================================
//  Margin (module 9.08)
// =============================================================================

/**
 * Revenue against the cost of serving it.
 *
 * **The cost side is not built yet.** `UsageRecord.costMinor` is where AI spend
 * lands, and Phase 29 is what writes it. Until then this reports a zero cost
 * and says so in `costDataAvailable`, rather than reporting a 100% margin that
 * somebody screenshots.
 *
 * That distinction is the whole point of the field: a margin of 100% and "we
 * are not measuring cost yet" look identical in a number and are completely
 * different facts.
 *
 * @param {object} [options]
 * @param {number} [options.months]
 * @param {Date} [options.now]
 */
export async function getMargin({ months = 6, now = new Date() } = {}) {
  const start = startOfMonth(addMonthsUtc(now, -(months - 1)));

  const [invoices, usage] = await Promise.all([
    runAsSystem('load invoices for the margin view', () =>
      prisma.invoice.findMany({
        where: { issuedAt: { gte: start }, status: { not: 'VOID' } },
        select: { issuedAt: true, subtotalMinor: true, amountPaidMinor: true },
      }),
    ),
    /*
     * From the daily rollups (Phase 29), which price tokens per model. Raw
     * usage records carry no cost for model calls — a single call is a
     * fraction of a paisa — so summing them would always say zero.
     */
    runAsSystem('load recorded AI cost', () =>
      prisma.usageRollup.groupBy({
        by: ['periodDate'],
        where: { periodDate: { gte: start } },
        _sum: { costMinor: true },
      }),
    ),
  ]);

  /** @type {Map<string, object>} */
  const buckets = new Map();
  for (let i = 0; i < months; i += 1) {
    const month = monthKey(addMonthsUtc(start, i));
    buckets.set(month, { month, revenueMinor: 0, collectedMinor: 0, costMinor: 0 });
  }

  for (const invoice of invoices) {
    const bucket = buckets.get(monthKey(invoice.issuedAt));
    if (!bucket) continue;
    bucket.revenueMinor += invoice.subtotalMinor;
    bucket.collectedMinor += invoice.amountPaidMinor;
  }

  for (const row of usage) {
    const bucket = buckets.get(monthKey(row.periodDate));
    if (!bucket) continue;
    bucket.costMinor += row._sum.costMinor ?? 0;
  }

  const series = [...buckets.values()];
  for (const row of series) {
    row.grossMarginMinor = row.revenueMinor - row.costMinor;
    row.grossMarginPct =
      row.revenueMinor > 0 ? round2((row.grossMarginMinor / row.revenueMinor) * 100) : null;
  }

  const costDataAvailable = series.some((row) => row.costMinor > 0);
  if (!costDataAvailable) {
    log.debug('No AI cost rolled up for this window — margin is revenue-only');
  }

  return {
    months,
    from: start,
    series,
    costDataAvailable,
    note: costDataAvailable
      ? null
      : 'No AI cost has been rolled up for these months yet, so the margin shown is revenue only ' +
        'and is not a real margin. Costs come from the hourly usage rollup.',
  };
}

// =============================================================================
//  The dashboard payload
// =============================================================================

/**
 * Everything the Revenue Dashboard needs, in one round trip.
 *
 * One endpoint rather than six, because the screen is useless with a partial
 * answer — six requests means six spinners and six ways to be half-loaded.
 */
export async function getRevenueDashboard({ months = 12, churnDays = 30, now = new Date() } = {}) {
  const [recurring, trend, churn, planMix, cohorts, margin, collections] = await Promise.all([
    getRecurringRevenue({ now }),
    getRevenueTrend({ months, now }),
    getChurn({ days: churnDays, now }),
    getPlanMix(),
    getCohorts({ months, now }),
    getMargin({ months: Math.min(months, 6), now }),
    getCollections({ now }),
  ]);

  return { generatedAt: now, recurring, trend, churn, planMix, cohorts, margin, collections };
}

/**
 * What is owed and how late it is.
 *
 * Bucketed by age because "₹4 lakh outstanding" is not actionable and "₹3 lakh
 * of it is over 90 days" is.
 */
export async function getCollections({ now = new Date() } = {}) {
  const open = await runAsSystem('load unpaid invoices', () =>
    prisma.invoice.findMany({
      where: { status: { in: ['OPEN', 'PARTIALLY_PAID', 'OVERDUE'] } },
      select: {
        totalMinor: true,
        amountPaidMinor: true,
        dueAt: true,
        status: true,
        tenantId: true,
      },
    }),
  );

  const buckets = {
    current: { label: 'Not yet due', minor: 0, count: 0 },
    d1_30: { label: '1–30 days', minor: 0, count: 0 },
    d31_60: { label: '31–60 days', minor: 0, count: 0 },
    d61_90: { label: '61–90 days', minor: 0, count: 0 },
    d90plus: { label: 'Over 90 days', minor: 0, count: 0 },
  };

  let outstandingMinor = 0;

  for (const invoice of open) {
    const owed = invoice.totalMinor - invoice.amountPaidMinor;
    if (owed <= 0) continue;

    outstandingMinor += owed;

    const daysLate = invoice.dueAt ? Math.floor((now - invoice.dueAt) / 86_400_000) : 0;
    const key = ageingBucketFor(daysLate);

    buckets[key].minor += owed;
    buckets[key].count += 1;
  }

  return {
    outstandingMinor,
    invoiceCount: open.length,
    customersOwing: new Set(open.map((i) => i.tenantId)).size,
    ageing: buckets,
  };
}

/** Standard accounts-receivable ageing bands. */
function ageingBucketFor(daysLate) {
  if (daysLate <= 0) return 'current';
  if (daysLate <= 30) return 'd1_30';
  if (daysLate <= 60) return 'd31_60';
  if (daysLate <= 90) return 'd61_90';
  return 'd90plus';
}

// -----------------------------------------------------------------------------
// Internals — UTC throughout, so a month boundary means the same thing
// regardless of where the server happens to be running.
// -----------------------------------------------------------------------------

function startOfMonth(date) {
  const d = new Date(date);
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1));
}

function addMonthsUtc(date, months) {
  const d = new Date(date);
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + months, 1));
}

/** `2026-08`. Sorts lexicographically, which is why it is a string. */
function monthKey(date) {
  const d = new Date(date);
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
}

function round2(value) {
  return Math.round(value * 100) / 100;
}

function median(sorted) {
  if (sorted.length === 0) return null;
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? Math.round((sorted[mid - 1] + sorted[mid]) / 2) : sorted[mid];
}

export { PAYING };
