import { overageFor } from '../lib/billing-period.js';
import { createLogger } from '../lib/logger.js';
import { prisma } from '../lib/prisma.js';
import { runAsSystem } from '../lib/tenant-scope.js';
import { applyCreditToInvoice } from './credit.service.js';
import { createInvoice } from './invoice.service.js';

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
 * works fine until it does not. **Phase 29 owns writing the rollups**; until it
 * lands, this returns zero for everybody, which is correct rather than merely
 * convenient: no usage recorded means no overage owed.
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
export async function calculateOverage({ tenantId, planVersion, periodStart, periodEnd }) {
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

  for (const meter of METERS) {
    const used = usage[meter.metric] ?? 0;
    const included = planVersion[meter.quotaKey] ?? 0;
    const pricePerBlockMinor = planVersion[meter.priceKey] ?? 0;

    const result = overageFor({
      used,
      included,
      blockSize: meter.blockSize,
      pricePerBlockMinor,
    });

    if (result.amountMinor <= 0) continue;

    lines.push({
      metric: meter.metric,
      description: `${meter.label} overage — ${result.excess.toLocaleString('en-IN')} over the ${included.toLocaleString('en-IN')} included (${meter.unit})`,
      quantity: result.blocks,
      unitAmountMinor: pricePerBlockMinor,
      amountMinor: result.amountMinor,
      used,
      included,
      excess: result.excess,
    });

    totalMinor += result.amountMinor;
  }

  return { tenantId, periodStart, periodEnd, usage, lines, totalMinor };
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
        planVersion: true,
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
        metadata: { metric: line.metric, used: line.used, included: line.included },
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
