import { Prisma } from '@prisma/client';

import { costOf, costRates } from '../config/cost-model.js';
import { env } from '../config/env.js';
import { createLogger } from '../lib/logger.js';
import { prisma } from '../lib/prisma.js';
import { runAsSystem } from '../lib/tenant-scope.js';
import { emitEvent } from './notification.service.js';
import { entitlementsWithUsage } from './entitlement.service.js';
import { versionColumns } from './plan.service.js';
import { windowTotals } from './usage-hourly.service.js';
import { usagePeriodFor } from './usage-period.service.js';

const log = createLogger('usage-rollup');

const DAY_MS = 86_400_000;

/**
 * Daily rollups, quota warnings and margin alerts (modules 29.02, 29.03, 29.07).
 *
 * ## Rollups are recomputed, not incremented
 *
 * Each run recomputes whole days — today and yesterday by default — from the
 * raw usage records and **replaces** those days' rollups in one transaction.
 * Incrementing would double-count the first time a run is retried, and could
 * never correct a rate that turned out to be wrong. Recomputing is idempotent
 * by construction: run it twice, get the same rows.
 *
 * Days older than the window are left alone, so a past day keeps the rates it
 * was costed at. Recompute further back with `days` on purpose, never by
 * accident.
 *
 * ## Cost is priced per model, then rounded once
 *
 * Raw records carry tokens and the model that used them. A day's cost is
 * `Σ tokens × that model's rate`, summed per tenant and metric, and rounded to
 * whole paise only at the end. Rounding per call would round every call to
 * zero.
 *
 * ## Storage is a snapshot
 *
 * `STORAGE_MB` is a gauge, not a counter: the rollup for a day is what the
 * tenant was storing when that day was last rolled up. It is written for the
 * current day only — a past day's storage cannot be reconstructed — and is
 * never summed across days.
 */

/** UTC midnight. */
export function startOfDay(date) {
  return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
}

export function startOfMonth(date) {
  return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1));
}

/**
 * @param {object} [options]
 * @param {Date} [options.now]
 * @param {number} [options.days]  how many days, ending today, to recompute
 */
export async function runUsageRollup({ now = new Date(), days = 2 } = {}) {
  const today = startOfDay(now);
  const from = new Date(today.getTime() - (days - 1) * DAY_MS);
  const to = new Date(today.getTime() + DAY_MS);
  const rates = costRates();

  const records = await runAsSystem(
    'read usage for the rollup',
    () =>
      prisma.$queryRaw`
      SELECT tenant_id::text AS "tenantId",
             date_trunc('day', occurred_at) AS "day",
             metric::text AS "metric",
             model,
             SUM(quantity)::bigint AS "quantity"
        FROM usage_records
       WHERE occurred_at >= ${from} AND occurred_at < ${to}
         AND metric <> 'STORAGE_MB'
       GROUP BY 1, 2, 3, 4`,
  );

  /** @type {Map<string, { tenantId: string, periodDate: Date, metric: string, quantity: number, cost: number }>} */
  const rows = new Map();

  for (const record of records) {
    const periodDate = startOfDay(new Date(record.day));
    const key = `${record.tenantId}|${periodDate.toISOString()}|${record.metric}`;
    const quantity = Number(record.quantity);

    const row = rows.get(key) ?? {
      tenantId: record.tenantId,
      periodDate,
      metric: record.metric,
      quantity: 0,
      cost: 0,
    };
    row.quantity += quantity;
    row.cost += costOf(record.metric, quantity, record.model, rates);
    rows.set(key, row);
  }

  const storage = await storageSnapshot();

  const data = [...rows.values()].map((row) => ({
    tenantId: row.tenantId,
    periodDate: row.periodDate,
    metric: row.metric,
    // Int column. A day's tokens for one tenant fits comfortably; the clamp is
    // here so a runaway loop produces a wrong number rather than a failed job.
    quantity: Math.min(row.quantity, 2_147_483_647),
    costMinor: Math.round(row.cost),
  }));

  await runAsSystem('replace usage rollups', () =>
    prisma.$transaction([
      prisma.usageRollup.deleteMany({
        where: { periodDate: { gte: from, lt: to }, metric: { not: 'STORAGE_MB' } },
      }),
      prisma.usageRollup.createMany({ data }),
      // Today's storage snapshot replaces whatever the last run wrote for today.
      prisma.usageRollup.deleteMany({ where: { periodDate: today, metric: 'STORAGE_MB' } }),
      prisma.usageRollup.createMany({
        data: storage.map((s) => ({
          tenantId: s.tenantId,
          periodDate: today,
          metric: 'STORAGE_MB',
          quantity: s.megabytes,
          costMinor: Math.round(costOf('STORAGE_MB', s.megabytes, null, rates)),
        })),
      }),
    ]),
  );

  log.info({ from, to, rows: data.length, storageTenants: storage.length }, 'Usage rolled up');
  return { from, to, rows: data.length, storageTenants: storage.length };
}

/** What every tenant is storing right now, in whole megabytes, rounded up. */
export async function storageSnapshot(tenantId = null) {
  const rows = await runAsSystem(
    'measure storage',
    () =>
      prisma.$queryRaw`
      SELECT tenant_id::text AS "tenantId", COALESCE(SUM(bytes), 0)::bigint AS "bytes"
        FROM storage_objects -- Phase 48.2: everything stored, not only uploads
       WHERE deleted_at IS NULL
         ${tenantId ? Prisma.sql`AND tenant_id = ${tenantId}::uuid` : Prisma.empty}
       GROUP BY 1`,
  );

  return rows
    .map((row) => ({ tenantId: row.tenantId, megabytes: Math.ceil(Number(row.bytes) / 1_048_576) }))
    .filter((row) => row.megabytes > 0);
}

// =============================================================================
//  Quotas (module 29.03)
// =============================================================================

/**
 * The quotas usage is compared against, and how each is counted.
 *
 * `period: 'billing'` resets with the usage month (`usage-period.service.js`):
 * the billing period on a monthly plan, each month of a yearly one. Since Phase
 * 48.1 reports count over the same window. Storage is a level, never resets.
 */
export const METERS = [
  {
    metric: 'MESSAGES',
    quotaKey: 'monthlyMessageQuota',
    label: 'messages',
    period: 'billing',
    priceKey: 'overagePer1kMessagesMinor',
    overageUnit: '1,000 messages',
    blockSize: 1000,
  },
  {
    metric: 'CALL_MINUTES',
    quotaKey: 'monthlyCallMinutes',
    label: 'call minutes',
    period: 'billing',
    priceKey: 'overagePerCallMinuteMinor',
    overageUnit: 'minute',
    blockSize: 1,
  },
  { metric: 'REPORTS_GENERATED', quotaKey: 'monthlyReportQuota', label: 'reports', period: 'billing' },
  { metric: 'STORAGE_MB', quotaKey: 'storageMbQuota', label: 'storage', period: 'level' },
];

/**
 * How much of each quota a subscription has used, counted live.
 *
 * Live from the raw records rather than from the rollups, so the warning and
 * the tenant's usage screen agree with the enforcement in
 * `assertMessageAllowance`, which cannot wait an hour for a rollup.
 *
 * @param {object} subscription  with `planVersion`
 * @param {Date} now
 */
export async function usageAgainstQuotas(subscription, now = new Date()) {
  const period = usagePeriodFor(subscription.currentPeriodStart, now);

  const [counted, storage] = await Promise.all([
    runAsSystem('count usage this usage month', () =>
      windowTotals(subscription.tenantId, ['MESSAGES', 'CALL_MINUTES', 'REPORTS_GENERATED'], period.start, period.end),
    ),
    storageSnapshot(subscription.tenantId),
  ]);

  const used = { ...counted };
  used.STORAGE_MB = storage[0]?.megabytes ?? 0;

  // Phase 48.18: from the version's limits, not its old columns.
  const columns = versionColumns(subscription.planVersion);
  return METERS.map((meter) => {
    const included = columns.quotas[meter.quotaKey] ?? 0;
    const pricePerBlockMinor = meter.priceKey ? (columns[meter.priceKey] ?? 0) : 0;
    const value = used[meter.metric] ?? 0;

    return {
      ...meter,
      used: value,
      included,
      unlimited: included <= 0,
      percentUsed: included > 0 ? Math.floor((value / included) * 100) : null,
      overagePriced: pricePerBlockMinor > 0,
      pricePerBlockMinor,
      periodStart: meter.period === 'billing' ? period.start : null,
    };
  });
}

/**
 * Warn at `QUOTA_WARNING_PCT`, and again when a quota is passed — once each
 * per quota per period.
 *
 * "Once" is enforced by looking for the event already emitted, keyed on the
 * metric, the period and the threshold. The notification table is the record of
 * what a customer has been told; keeping a second record of it would be a
 * second thing to get out of step.
 */
export async function runQuotaChecks({ now = new Date() } = {}) {
  const subscriptions = await activeSubscriptions();
  const results = { tenants: subscriptions.length, warnings: 0, exceeded: 0 };

  for (const subscription of subscriptions) {
    // Phase 48.5: every monthly allowance and storage, at each limit's own
    // alert levels (80% and 100% unless the plan says otherwise). Limits on how
    // many things exist are refused at creation with a clear message instead:
    // a one-agent plan sits at 100% for good, and saying so monthly is noise.
    const { limits, period } = await entitlementsWithUsage(subscription.tenantId, { now });

    for (const limit of limits) {
      if (limit.unlimited || limit.used === null || limit.value <= 0) continue;
      if (limit.kind !== 'period' && limit.key !== 'storage_bytes') continue;

      const percent = Math.floor((limit.used / limit.value) * 100);
      const level = [...(limit.alertPercents ?? [80, 100])].sort((a, b) => b - a).find((step) => percent >= step);
      if (!level) continue;

      const exceeded = level >= 100;
      const type = exceeded ? 'usage.quota_exceeded' : 'usage.quota_warning';
      const metric = ALERT_METRICS[limit.key] ?? limit.key;
      const periodKey = limit.kind === 'period' ? period.start.toISOString().slice(0, 10) : 'level';
      const dedupeKey = `${metric}:${periodKey}:${level}`;

      if (await alreadyEmitted(type, subscription.tenantId, dedupeKey)) continue;

      await emitEvent(
        type,
        {
          dedupeKey,
          tenantId: subscription.tenantId,
          tenantName: subscription.tenant.name,
          planName: subscription.plan.name,
          metric,
          limitKey: limit.key,
          metricLabel: limit.label.toLowerCase(),
          percentUsed: Math.min(percent, 999),
          used: limit.used,
          included: limit.value,
          overagePriced: limit.mode === 'OVERAGE',
          overageRateMinor: limit.overagePriceMinor,
          overageUnit: limit.overageUnit,
          currency: subscription.currency,
          usageUrl: `${env.APP_PUBLIC_URL}/app/usage`,
        },
        { tenantId: subscription.tenantId },
      );

      if (exceeded) results.exceeded += 1;
      else results.warnings += 1;
    }
  }

  return results;
}

/** Alert names kept from before 48.5, so existing dedupe keys and webhooks still match. */
const ALERT_METRICS = {
  messages_per_period: 'MESSAGES',
  call_minutes_per_period: 'CALL_MINUTES',
  reports_per_period: 'REPORTS_GENERATED',
  storage_bytes: 'STORAGE_MB',
  api_calls_per_period: 'API_CALLS',
  embedding_tokens_per_period: 'EMBEDDINGS',
  pages_crawled_per_period: 'PAGES_CRAWLED',
};

// =============================================================================
//  Margin (module 29.07)
// =============================================================================

/**
 * Tell the Admin team about tenants whose projected margin this month is below
 * `MARGIN_ALERT_PCT` — once per tenant per month.
 *
 * Takes the monitor's own numbers, so an alert and the screen it links to can
 * never disagree about why it fired.
 *
 * @param {object} [options]
 * @param {Date} [options.now]
 * @param {(options: object) => Promise<{ tenants: Array<object> }>} options.monitor
 */
export async function runMarginChecks({ now = new Date(), monitor }) {
  const { tenants } = await monitor({ now });
  const month = startOfMonth(now).toISOString().slice(0, 7);
  let alerted = 0;

  for (const tenant of tenants) {
    // No revenue is a trial or a lapsed account, not a margin. The monitor
    // shows those separately; alerting on every trial would bury the real ones.
    if (tenant.marginPct === null || tenant.marginPct >= env.MARGIN_ALERT_PCT) continue;

    const dedupeKey = `margin:${month}`;
    if (await alreadyEmitted('usage.margin_low', tenant.tenantId, dedupeKey)) continue;

    await emitEvent(
      'usage.margin_low',
      {
        dedupeKey,
        tenantId: tenant.tenantId,
        tenantName: tenant.name,
        marginPct: tenant.marginPct,
        thresholdPct: env.MARGIN_ALERT_PCT,
        revenueMinor: tenant.revenueMinor,
        projectedCostMinor: tenant.projectedCostMinor,
        month,
      },
      { tenantId: tenant.tenantId },
    );
    alerted += 1;
  }

  return { examined: tenants.length, alerted };
}

// =============================================================================

export async function activeSubscriptions() {
  return runAsSystem('load active subscriptions for usage', () =>
    prisma.subscription.findMany({
      where: { status: { in: ['TRIALING', 'ACTIVE', 'PAST_DUE', 'GRACE'] }, tenant: { status: 'ACTIVE' } },
      include: {
        planVersion: { include: { limits: true } },
        plan: { select: { name: true } },
        tenant: { select: { id: true, name: true } },
      },
    }),
  );
}

async function alreadyEmitted(type, tenantId, dedupeKey) {
  const existing = await runAsSystem('check for a sent usage notice', () =>
    prisma.notificationEvent.findFirst({
      where: { type, tenantId, payload: { path: ['dedupeKey'], equals: dedupeKey } },
      select: { id: true },
    }),
  );
  return Boolean(existing);
}
