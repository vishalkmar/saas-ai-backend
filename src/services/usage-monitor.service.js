import { costOf, costRates } from '../config/cost-model.js';
import { env } from '../config/env.js';
import { overageFor } from '../lib/billing-period.js';
import { NotFoundError } from '../lib/errors.js';
import { prisma } from '../lib/prisma.js';
import { runAsSystem } from '../lib/tenant-scope.js';
import { PERIOD_METRICS, limitsOfVersion } from './entitlement.service.js';
import { monthlyValueOf } from './revenue.service.js';
import { activeSubscriptions, startOfDay, startOfMonth, usageAgainstQuotas } from './usage-rollup.service.js';
import { usagePeriodFor } from './usage-period.service.js';

const DAY_MS = 86_400_000;

/**
 * What the usage screens show (modules 29.05, 29.06).
 *
 * ## Two audiences, two different numbers
 *
 * - **The Admin monitor** shows what each tenant **costs us** against what
 *   they **pay us**. Cost comes from the rollups; revenue is the
 *   subscription's monthly value plus overage accrued so far.
 * - **The tenant's screen** shows what they have **used** against what their
 *   plan includes, and what overage that adds up to. It never shows our cost
 *   — that is the platform's margin, not the customer's business.
 *
 * ## "Projected" margin
 *
 * Mid-month, a month's subscription fee has been earned in full but only half
 * the month's cost has happened, so a raw month-to-date margin looks better
 * every day until the 1st. The monitor projects cost to the end of the month
 * at the rate so far (`costSoFar ÷ days elapsed × days in month`) and computes
 * margin against that. It is a run-rate, labelled as one, and it is what the
 * margin alert fires on. `docs/cost-model.md` has the reasoning.
 */

/**
 * @param {object} [options]
 * @param {Date} [options.now]
 * @param {number} [options.days]  length of the daily cost series
 */
export async function getPlatformUsage({ now = new Date(), days = 30 } = {}) {
  const monthStart = startOfMonth(now);
  const seriesStart = new Date(startOfDay(now).getTime() - (days - 1) * DAY_MS);
  const { elapsedDays, daysInMonth } = monthProgress(now);

  const [subscriptions, monthRollups, seriesRollups] = await Promise.all([
    activeSubscriptions(),
    runAsSystem('read this month’s rollups', () =>
      prisma.usageRollup.findMany({
        where: { periodDate: { gte: monthStart } },
        select: { tenantId: true, periodDate: true, metric: true, quantity: true, costMinor: true },
      }),
    ),
    runAsSystem('read the daily cost series', () =>
      prisma.usageRollup.groupBy({
        by: ['periodDate'],
        where: { periodDate: { gte: seriesStart } },
        _sum: { costMinor: true },
        orderBy: { periodDate: 'asc' },
      }),
    ),
  ]);

  const byTenant = new Map();
  for (const row of monthRollups) {
    const entry = byTenant.get(row.tenantId) ?? {
      costMinor: 0,
      quantities: {},
      storageMb: 0,
      storageDay: null,
    };
    entry.costMinor += row.costMinor;
    if (row.metric === 'STORAGE_MB') {
      // A gauge: the latest day's reading, never a sum.
      if (!entry.storageDay || row.periodDate > entry.storageDay) {
        entry.storageMb = row.quantity;
        entry.storageDay = row.periodDate;
      }
    } else {
      entry.quantities[row.metric] = (entry.quantities[row.metric] ?? 0) + row.quantity;
    }
    byTenant.set(row.tenantId, entry);
  }

  const tenantIds = new Set([...subscriptions.map((s) => s.tenantId), ...byTenant.keys()]);
  const names = await tenantNames([...tenantIds]);

  const tenants = [...tenantIds].map((tenantId) => {
    const subscription = subscriptions.find((s) => s.tenantId === tenantId) ?? null;
    const usage = byTenant.get(tenantId) ?? { costMinor: 0, quantities: {}, storageMb: 0 };

    const subscriptionMinor = subscription ? monthlyValueOf(subscription) : 0;
    const overageMinor = subscription ? accruedOverage(subscription, usage.quantities) : 0;
    const revenueMinor = subscriptionMinor + overageMinor;
    const projectedCostMinor = Math.round((usage.costMinor / elapsedDays) * daysInMonth);

    return {
      tenantId,
      name: names.get(tenantId) ?? 'Unknown workspace',
      planName: subscription?.plan.name ?? null,
      status: subscription?.status ?? null,
      revenueMinor,
      subscriptionMinor,
      overageMinor,
      costMinor: usage.costMinor,
      projectedCostMinor,
      marginPct: revenueMinor > 0 ? round1(((revenueMinor - projectedCostMinor) / revenueMinor) * 100) : null,
      belowThreshold:
        revenueMinor > 0 && ((revenueMinor - projectedCostMinor) / revenueMinor) * 100 < env.MARGIN_ALERT_PCT,
      usage: {
        messages: usage.quantities.MESSAGES ?? 0,
        tokens: (usage.quantities.TOKENS_IN ?? 0) + (usage.quantities.TOKENS_OUT ?? 0),
        callMinutes: usage.quantities.CALL_MINUTES ?? 0,
        reports: usage.quantities.REPORTS_GENERATED ?? 0,
        storageMb: usage.storageMb,
      },
    };
  });

  // Lowest margin first: the screen exists to find the problem customers.
  tenants.sort((a, b) => (a.marginPct ?? Infinity) - (b.marginPct ?? Infinity) || b.costMinor - a.costMinor);

  const revenueMinor = sum(tenants, 'revenueMinor');
  const projectedCostMinor = sum(tenants, 'projectedCostMinor');

  return {
    month: monthStart.toISOString().slice(0, 7),
    elapsedDays: round1(elapsedDays),
    daysInMonth,
    thresholdPct: env.MARGIN_ALERT_PCT,
    totals: {
      revenueMinor,
      costMinor: sum(tenants, 'costMinor'),
      projectedCostMinor,
      marginPct: revenueMinor > 0 ? round1(((revenueMinor - projectedCostMinor) / revenueMinor) * 100) : null,
      tenantsBelowThreshold: tenants.filter((t) => t.belowThreshold).length,
    },
    series: fillDays(
      seriesStart,
      days,
      seriesRollups.map((r) => [r.periodDate, r._sum.costMinor ?? 0]),
    ),
    tenants,
    lastRollupAt: await lastRollupAt(),
  };
}

/** One tenant's cost, by metric and by model, for the Admin drill-down. */
export async function getTenantCost(tenantId, { now = new Date(), days = 30 } = {}) {
  const tenant = await runAsSystem('load a tenant for its cost', () =>
    prisma.tenant.findFirst({ where: { id: tenantId, deletedAt: null }, select: { id: true, name: true } }),
  );
  if (!tenant) throw new NotFoundError('Tenant');

  const monthStart = startOfMonth(now);
  const seriesStart = new Date(startOfDay(now).getTime() - (days - 1) * DAY_MS);
  const rates = costRates();

  const [byMetric, byModel, series] = await Promise.all([
    runAsSystem('tenant cost by metric', () =>
      prisma.usageRollup.groupBy({
        by: ['metric'],
        where: { tenantId, periodDate: { gte: monthStart } },
        _sum: { quantity: true, costMinor: true },
      }),
    ),
    // From the raw records — the rollup has no model column — but for one
    // tenant and one month, on the (tenant_id, occurred_at) index.
    runAsSystem('tenant tokens by model', () =>
      prisma.usageRecord.groupBy({
        by: ['model', 'metric'],
        where: {
          tenantId,
          occurredAt: { gte: monthStart },
          metric: { in: ['TOKENS_IN', 'TOKENS_OUT', 'EMBEDDINGS'] },
        },
        _sum: { quantity: true },
      }),
    ),
    runAsSystem('tenant daily cost', () =>
      prisma.usageRollup.groupBy({
        by: ['periodDate'],
        where: { tenantId, periodDate: { gte: seriesStart } },
        _sum: { costMinor: true },
        orderBy: { periodDate: 'asc' },
      }),
    ),
  ]);

  const models = new Map();
  for (const row of byModel) {
    const key = row.model ?? 'unknown';
    const entry = models.get(key) ?? {
      model: key,
      tokensIn: 0,
      tokensOut: 0,
      embeddingTokens: 0,
      costMinor: 0,
    };
    const quantity = row._sum.quantity ?? 0;
    if (row.metric === 'TOKENS_IN') entry.tokensIn += quantity;
    else if (row.metric === 'TOKENS_OUT') entry.tokensOut += quantity;
    else entry.embeddingTokens += quantity;
    entry.costMinor += costOf(row.metric, quantity, row.model, rates);
    models.set(key, entry);
  }

  return {
    tenant,
    month: monthStart.toISOString().slice(0, 7),
    byMetric: byMetric
      .map((row) => ({
        metric: row.metric,
        quantity: row._sum.quantity ?? 0,
        costMinor: row._sum.costMinor ?? 0,
      }))
      .sort((a, b) => b.costMinor - a.costMinor),
    byModel: [...models.values()]
      .map((m) => ({ ...m, costMinor: Math.round(m.costMinor) }))
      .sort((a, b) => b.costMinor - a.costMinor),
    series: fillDays(
      seriesStart,
      days,
      series.map((r) => [r.periodDate, r._sum.costMinor ?? 0]),
    ),
  };
}

/**
 * The tenant's own usage screen (module 29.06). Usage against the plan and
 * overage so far — never the platform's cost.
 */
export async function getTenantUsage(tenantId, { now = new Date(), days = 30 } = {}) {
  const subscription = await runAsSystem('load the tenant’s subscription for usage', () =>
    prisma.subscription.findFirst({
      where: { tenantId, status: { in: ['TRIALING', 'ACTIVE', 'PAST_DUE', 'GRACE'] } },
      orderBy: { createdAt: 'desc' },
      include: {
        planVersion: { include: { limits: true } },
        plan: { select: { name: true } },
        tenant: { select: { id: true, name: true } },
      },
    }),
  );

  if (!subscription) {
    return { plan: null, period: null, meters: [], overage: { totalMinor: 0, lines: [] }, series: [] };
  }

  const meters = await usageAgainstQuotas(subscription, now);
  const seriesStart = new Date(startOfDay(now).getTime() - (days - 1) * DAY_MS);

  const daily = await runAsSystem('tenant daily messages', () =>
    prisma.usageRollup.findMany({
      where: { tenantId, periodDate: { gte: seriesStart }, metric: { in: ['MESSAGES', 'CALL_MINUTES'] } },
      select: { periodDate: true, metric: true, quantity: true },
    }),
  );

  const lines = meters
    .filter((m) => m.overagePriced)
    .map((m) => {
      const result = overageFor({
        used: m.used,
        included: m.included,
        blockSize: m.blockSize,
        pricePerBlockMinor: m.pricePerBlockMinor,
      });
      return {
        metric: m.metric,
        label: m.label,
        excess: result.excess,
        blocks: result.blocks,
        amountMinor: result.amountMinor,
      };
    })
    .filter((line) => line.amountMinor > 0);

  return {
    plan: { name: subscription.plan.name, currency: subscription.currency },
    // The usage month the meters count over (Phase 48.1).
    period: usagePeriodFor(subscription.currentPeriodStart, now),
    meters: meters.map((m) => ({
      metric: m.metric,
      label: m.label,
      used: m.used,
      included: m.included,
      unlimited: m.unlimited,
      percentUsed: m.percentUsed,
      period: m.period,
      overagePriced: m.overagePriced,
      pricePerBlockMinor: m.pricePerBlockMinor,
      overageUnit: m.overageUnit ?? null,
      // What happens at the limit, said plainly next to the bar.
      atLimit: m.unlimited ? null : limitBehaviour(m),
    })),
    overage: { totalMinor: lines.reduce((total, line) => total + line.amountMinor, 0), lines },
    series: ['MESSAGES', 'CALL_MINUTES'].map((metric) => ({
      metric,
      points: fillDays(
        seriesStart,
        days,
        daily.filter((d) => d.metric === metric).map((d) => [d.periodDate, d.quantity]),
      ).map((p) => ({ day: p.day, value: p.costMinor })),
    })),
  };
}

// =============================================================================

function limitBehaviour(meter) {
  if (meter.overagePriced) return 'billed';
  if (meter.metric === 'MESSAGES') return 'blocked';
  if (meter.metric === 'REPORTS_GENERATED' || meter.metric === 'STORAGE_MB') return 'blocked';
  // Call minutes without an overage price: Phase 21 does not stop a call
  // mid-sentence, so this one is a warning rather than a wall.
  return 'warned';
}

function accruedOverage(subscription, quantities) {
  // Phase 48.18: every limit the version bills past (as invoices do), from its
  // limits rather than the two old columns.
  let total = 0;
  for (const [key, limit] of Object.entries(limitsOfVersion(subscription.planVersion))) {
    const metric = PERIOD_METRICS[key];
    if (!metric || limit.mode !== 'OVERAGE' || limit.unlimited || !(limit.overagePriceMinor > 0)) continue;
    total += overageFor({
      used: quantities[metric] ?? 0,
      included: limit.value,
      blockSize: Math.max(1, limit.overageUnit ?? 1),
      pricePerBlockMinor: limit.overagePriceMinor,
    }).amountMinor;
  }
  return total;
}

function monthProgress(now) {
  const monthStart = startOfMonth(now);
  const next = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1));
  const daysInMonth = Math.round((next - monthStart) / DAY_MS);
  // At least one day, so the first hours of a month do not project a single
  // early-morning call into a month of cost.
  const elapsedDays = Math.max(1, (now - monthStart) / DAY_MS);
  return { elapsedDays, daysInMonth };
}

async function tenantNames(ids) {
  if (ids.length === 0) return new Map();
  const rows = await runAsSystem('name tenants for the usage monitor', () =>
    prisma.tenant.findMany({ where: { id: { in: ids } }, select: { id: true, name: true } }),
  );
  return new Map(rows.map((r) => [r.id, r.name]));
}

async function lastRollupAt() {
  const latest = await runAsSystem('when the rollup last ran', () =>
    prisma.usageRollup.findFirst({ orderBy: { updatedAt: 'desc' }, select: { updatedAt: true } }),
  );
  return latest?.updatedAt ?? null;
}

/** A point for every day, including the days with nothing in them. */
function fillDays(start, days, pairs) {
  const values = new Map(
    pairs.map(([day, value]) => [startOfDay(new Date(day)).toISOString().slice(0, 10), value]),
  );
  return Array.from({ length: days }, (_, i) => {
    const day = new Date(start.getTime() + i * DAY_MS).toISOString().slice(0, 10);
    return { day, costMinor: values.get(day) ?? 0 };
  });
}

const sum = (rows, key) => rows.reduce((total, row) => total + (row[key] ?? 0), 0);
const round1 = (n) => Math.round(n * 10) / 10;
