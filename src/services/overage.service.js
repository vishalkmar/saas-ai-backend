import { overageFor } from '../lib/billing-period.js';
import { createLogger } from '../lib/logger.js';
import { prisma } from '../lib/prisma.js';
import { runAsSystem } from '../lib/tenant-scope.js';
import { applyCreditToInvoice } from './credit.service.js';
import { createInvoice } from './invoice.service.js';
import { limitsOfVersion } from './entitlement.service.js';
import { limitFor } from '../config/limits.js';

const log = createLogger('overage');

/**
 * Billing for usage beyond the plan's quota (module 8.06).
 *
 * ## What is metered, and what it costs
 *
 * Only two things: messages and voice minutes. Both are priced on the plan
 * version (`overagePer1kMessagesMinor`, `overagePerCallMinuteMinor`), and a plan
 * that leaves those at zero simply has no overage — the quota is a ceiling, not
 * a meter. That is the sane default: a customer should not be able to run up a
 * bill they never agreed to because a job loop went wrong.
 *
 * Storage and documents are quotas that are **enforced**, not billed. Charging
 * for them would mean silently growing a bill for data sitting still, which
 * customers rightly hate.
 *
 * ## Where the numbers come from
 *
 * `UsageRollup`, the daily per-metric aggregate. Not `UsageRecord` — summing
 * millions of raw rows for every tenant every month is the kind of query that
 * works fine until it does not. The rollups are written hourly by Phase 29's
 * `usage:rollup` job, whose 00:05 run finalises yesterday before this job runs
 * at 01:00.
 */

/** How each metered thing is priced. Blocks are what appears on the invoice. */
const METERS = [
  {
    metric: 'MESSAGES',
    quotaKey: 'monthlyMessageQuota',
    priceKey: 'overagePer1kMessagesMinor',
    blockSize: 1000,
    label: 'Messages',
    unit: 'per 1,000 messages',
  },
  {
    metric: 'CALL_MINUTES',
    quotaKey: 'monthlyCallMinutes',
    priceKey: 'overagePerCallMinuteMinor',
    blockSize: 1,
    label: 'Voice minutes',
    unit: 'per minute',
  },
];

/**
 * What a tenant owes for overage across one period. Read-only — safe to call
 * from a dashboard, and used by the job below to decide whether to invoice.
 *
 * @param {object} params
 * @param {string} params.tenantId
 * @param {object} params.planVersion
 * @param {Date} params.periodStart
 * @param {Date} params.periodEnd
 */
export async function calculateOverage({ tenantId, planVersion: given, periodStart, periodEnd }) {
  // A saved version read without its limit rows: load them (48.18), rather
  // than fall back to what its dropped columns defaulted to.
  const planVersion =
    given?.id && !given.limits
      ? ((await runAsSystem('load plan limits for overage', () => prisma.planVersion.findUnique({ where: { id: given.id }, include: { limits: true } }))) ?? given)
      : given;
  // Phase 48.15: every limit the version bills past (`mode: OVERAGE`), from its
  // limits — rows, or its old columns translated — not two hard-coded meters.
  const limits = limitsOfVersion(planVersion);
  const billed = Object.entries(limits).filter(([, limit]) => limit.mode === 'OVERAGE' && !limit.unlimited && limit.overagePriceMinor > 0);
  if (billed.length === 0) return { tenantId, periodStart, periodEnd, usage: {}, lines: [], totalMinor: 0 };

  const rollups = await runAsSystem('sum usage for an overage calculation', () =>
    prisma.usageRollup.groupBy({
      by: ['metric'],
      where: { tenantId, periodDate: { gte: periodStart, lt: periodEnd } },
      _sum: { quantity: true },
    }),
  );
  const usage = Object.fromEntries(rollups.map((row) => [row.metric, row._sum.quantity ?? 0]));

  const lines = [];
  let totalMinor = 0;

  for (const [key, limit] of billed) {
    const definition = limitFor(key);
    let used;
    let unitWords;
    if (key === 'storage_bytes') {
      // Storage is billed in average bytes held over the period (a GB-month when the unit is a GB).
      used = await averageStorage(tenantId, periodStart, periodEnd);
      unitWords = `${formatBlock(limit.overageUnit, 'bytes')} a month`;
    } else if (PERIOD_METRIC[key]) {
      used = usage[PERIOD_METRIC[key]] ?? 0;
      unitWords = limit.overageUnit > 1 ? `${limit.overageUnit.toLocaleString('en-IN')} ${definition.unit}` : definition.unit.replace(/s$/, '');
    } else {
      // Counts of things (agents, bots…) are refused at creation, not billed.
      continue;
    }

    const result = overageFor({ used, included: limit.value, blockSize: limit.overageUnit, pricePerBlockMinor: limit.overagePriceMinor });
    if (result.amountMinor <= 0) continue;

    lines.push({
      metric: PERIOD_METRIC[key] ?? 'STORAGE_MB',
      limitKey: key,
      description: `${definition.label} over the plan — ${formatUsed(result.excess, definition.unit)} over the ${formatUsed(limit.value, definition.unit)} included (per ${unitWords})`,
      quantity: result.blocks,
      unitAmountMinor: limit.overagePriceMinor,
      amountMinor: result.amountMinor,
      used,
      included: limit.value,
      excess: result.excess,
    });
    totalMinor += result.amountMinor;
  }

  return { tenantId, periodStart, periodEnd, usage, lines, totalMinor };
}

/** Which daily rollup metric backs each monthly limit. */
const PERIOD_METRIC = {
  messages_per_period: 'MESSAGES',
  call_minutes_per_period: 'CALL_MINUTES',
  api_calls_per_period: 'API_CALLS',
  reports_per_period: 'REPORTS_GENERATED',
  embedding_tokens_per_period: 'EMBEDDINGS',
  pages_crawled_per_period: 'PAGES_CRAWLED',
};

/** Average stored bytes per day over a period, from the daily snapshots. */
async function averageStorage(tenantId, from, to) {
  const rows = await runAsSystem('average storage', () =>
    prisma.storageSnapshot.groupBy({
      by: ['snapshotDate'],
      where: { tenantId, snapshotDate: { gte: from, lt: to } },
      _sum: { bytes: true },
    }),
  );
  if (rows.length === 0) return 0;
  const days = Math.max(1, Math.round((to - from) / 86_400_000));
  const total = rows.reduce((sum, row) => sum + Number(row._sum.bytes ?? 0n), 0);
  // Days without a snapshot count as empty: storage is billed on what was measured.
  return Math.round(total / days);
}

const MB = 1_048_576;
function formatUsed(value, unit) {
  if (unit === 'bytes') return value >= 1024 * MB ? `${(value / (1024 * MB)).toFixed(1)} GB` : `${Math.round(value / MB)} MB`;
  return Math.round(value).toLocaleString('en-IN');
}
function formatBlock(value, unit) {
  return unit === 'bytes' ? formatUsed(value, unit) : String(value);
}

/**
 * Raise overage invoices for periods that have just closed.
 *
 * Runs **after** the period ends, never during it: usage is only final once the
 * period is over, and invoicing a moving number produces a bill that changes
 * between the customer reading it and paying it.
 *
 * Idempotent on `(subscriptionId, periodStart)` with `type: 'OVERAGE'`, so a
 * second run of the same day cannot double-bill.
 */
export async function runOverageBilling({ now = new Date(), dryRun = false } = {}) {
  const subscriptions = await runAsSystem('find subscriptions with a closed period', () =>
    prisma.subscription.findMany({
      where: {
        status: { in: ['ACTIVE', 'PAST_DUE', 'GRACE', 'CANCELLED'] },
        currentPeriodStart: { lte: now },
      },
      include: {
        planVersion: { include: { limits: true } },
        plan: { select: { key: true, name: true } },
        tenant: { select: { id: true, slug: true, status: true } },
      },
    }),
  );

  const candidates = subscriptions.filter((s) => s.tenant.status === 'ACTIVE');
  const raised = [];
  const wouldRaise = [];

  for (const subscription of candidates) {
    // The period that has just closed is the one *before* the current one. A
    // subscription whose period is still open has nothing final to bill.
    const periodStart = subscription.currentPeriodStart;
    const periodEnd = subscription.currentPeriodEnd;
    if (periodEnd > now) continue;

    const overage = await calculateOverage({
      tenantId: subscription.tenantId,
      planVersion: subscription.planVersion,
      periodStart,
      periodEnd,
    });

    if (overage.totalMinor <= 0) continue;

    const existing = await runAsSystem('check for an existing overage invoice', () =>
      prisma.invoice.findFirst({
        where: {
          subscriptionId: subscription.id,
          type: 'OVERAGE',
          periodStart,
          status: { not: 'VOID' },
        },
      }),
    );
    if (existing) continue;

    if (dryRun) {
      wouldRaise.push({
        tenant: subscription.tenant.slug,
        totalMinor: overage.totalMinor,
        lines: overage.lines.length,
      });
      continue;
    }

    const invoice = await createInvoice({
      tenantId: subscription.tenantId,
      subscriptionId: subscription.id,
      type: 'OVERAGE',
      currency: subscription.currency,
      periodStart,
      periodEnd,
      notes: `Usage above the ${subscription.plan.name} plan allowance`,
      lineItems: overage.lines.map((line) => ({
        description: line.description,
        quantity: line.quantity,
        unitAmountMinor: line.unitAmountMinor,
        metadata: { metric: line.metric, limitKey: line.limitKey, used: line.used, included: line.included },
      })),
    });

    await applyCreditToInvoice(invoice);

    raised.push({
      tenant: subscription.tenant.slug,
      invoiceNumber: invoice.number,
      totalMinor: invoice.totalMinor,
    });
  }

  if (dryRun) return { dryRun: true, wouldRaise: wouldRaise.length, invoices: wouldRaise };

  if (raised.length > 0) log.info({ count: raised.length }, 'Overage invoices raised');
  return { raised: raised.length, invoices: raised };
}

export { METERS };
