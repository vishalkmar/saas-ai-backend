import { prisma } from '../lib/prisma.js';
import { runAsSystem } from '../lib/tenant-scope.js';
import { entitlementsWithUsage } from './entitlement.service.js';
import { storageBreakdown } from './storage-query.service.js';
import { usagePeriodFor } from './usage-period.service.js';

/**
 * The Usage & Billing overview (Phase 48.9): the plan, the headline numbers,
 * what is close to a limit, storage at a glance, and this month's messages
 * against last month's — one request, read from the hourly totals.
 */

const KPIS = ['messages_per_period', 'storage_bytes', 'api_calls_per_period', 'call_minutes_per_period'];

/** @param {string} tenantId */
export async function usageOverview(tenantId, { now = new Date() } = {}) {
  const entitlements = await entitlementsWithUsage(tenantId, { now });
  const byKey = Object.fromEntries(entitlements.limits.map((limit) => [limit.key, limit]));
  const period = entitlements.period;
  const previous = usagePeriodFor(period.start, new Date(period.start.getTime() - 1));

  const [storage, trend, addOns] = await Promise.all([
    storageBreakdown(tenantId),
    dailyTotals(tenantId, 'MESSAGES', previous.start, period.end),
    runAsSystem('add-ons for the estimate', () =>
      prisma.tenantAddOn.findMany({ where: { tenantId, startsAt: { lte: now }, OR: [{ endsAt: null }, { endsAt: { gt: now } }] }, include: { addOn: true } }),
    ),
  ]);
  const addOnsMinor = addOns.reduce((sum, row) => sum + row.addOn.priceMinor * row.quantity, 0);

  const overage = overageEstimate(entitlements.limits);
  const planMinor = entitlements.subscription?.amountMinor ?? 0;
  const monthlyPlanMinor = entitlements.subscription?.billingCycle === 'YEARLY' ? Math.round(planMinor / 12) : planMinor;

  return {
    plan: entitlements.plan,
    subscription: entitlements.subscription,
    fallback: entitlements.fallback,
    period,
    kpis: KPIS.map((key) => pick(byKey[key])),
    estimate: {
      currency: entitlements.subscription?.currency ?? 'INR',
      planMinor: monthlyPlanMinor,
      addOnsMinor,
      overageMinor: overage.totalMinor,
      totalMinor: monthlyPlanMinor + addOnsMinor + overage.totalMinor,
      lines: overage.lines,
    },
    closeToLimit: entitlements.limits
      .filter((limit) => limit.percentUsed !== null && limit.percentUsed > 0)
      .sort((a, b) => b.percentUsed - a.percentUsed)
      .slice(0, 3)
      .map(pick),
    storage: { totalBytes: storage.totalBytes, limit: pick(byKey.storage_bytes), byCategory: storage.byCategory },
    trend: {
      metric: 'MESSAGES',
      current: series(trend, period.start, period.end, now),
      previous: series(trend, previous.start, previous.end, previous.end),
    },
  };
}

function pick(limit) {
  if (!limit) return null;
  const { key, label, unit, kind, group, value, unlimited, mode, used, remaining, percentUsed, over, overagePriceMinor, overageUnit, source } = limit;
  return { key, label, unit, kind, group, value, unlimited, mode, used, remaining, percentUsed, over, overagePriceMinor, overageUnit, source };
}

/** What going over billed limits would cost if the month ended now. */
export function overageEstimate(limits) {
  const lines = [];
  for (const limit of limits) {
    if (limit.mode !== 'OVERAGE' || limit.unlimited || limit.used === null || limit.used <= limit.value) continue;
    const excess = limit.used - limit.value;
    const blocks = Math.ceil(excess / Math.max(1, limit.overageUnit));
    lines.push({ key: limit.key, label: limit.label, excess, blocks, unit: limit.overageUnit, priceMinor: limit.overagePriceMinor, amountMinor: blocks * limit.overagePriceMinor });
  }
  return { lines, totalMinor: lines.reduce((sum, line) => sum + line.amountMinor, 0) };
}

/** Daily totals of one metric from the hourly rollups, UTC days. */
export async function dailyTotals(tenantId, metric, from, to) {
  const rows = await runAsSystem('daily usage', () =>
    prisma.$queryRaw`
      SELECT to_char(date_trunc('day', bucket_start), 'YYYY-MM-DD') AS day, SUM(quantity)::bigint AS quantity
        FROM usage_rollups_hourly
       WHERE tenant_id = ${tenantId}::uuid AND metric = ${metric}::"UsageMetric"
         AND bucket_start >= ${utc(from)}::timestamp AND bucket_start < ${utc(to)}::timestamp
       GROUP BY 1`,
  );
  return new Map(rows.map((row) => [row.day, Number(row.quantity)]));
}

/** Every day from `start` up to `until` (inclusive of its day), zero where nothing happened. */
function series(byDay, start, end, until) {
  const points = [];
  const last = Math.min(end.getTime() - 1, until.getTime());
  for (let at = Date.UTC(start.getUTCFullYear(), start.getUTCMonth(), start.getUTCDate()); at <= last; at += 86_400_000) {
    const day = new Date(at).toISOString().slice(0, 10);
    points.push({ day, value: byDay.get(day) ?? 0 });
  }
  return points;
}

function utc(date) {
  return date.toISOString().replace('T', ' ').replace('Z', '');
}
