import { QuotaExceededError } from '../lib/errors.js';
import { createLogger } from '../lib/logger.js';
import { setMeterSink } from '../lib/metering.js';
import { prisma } from '../lib/prisma.js';
import { runAsSystem } from '../lib/tenant-scope.js';
import { resolvePlanForTenant } from './plan.service.js';

const log = createLogger('usage');

/**
 * Writing down what a tenant used (module 21.08).
 *
 * ## Why this is one small function and not a service with opinions
 *
 * `UsageRecord` has been in the schema since Phase 1 and read since Phase 9 —
 * the overage calculation, the invoices and the quota warnings all query it.
 * Nothing wrote to it until now. Voice is the first metered thing to ship, so
 * the writer lands here, deliberately generic: every later phase that meters
 * something (messages in 22, tokens in 29) calls the same function rather than
 * inventing its own shape.
 *
 * ## `periodDate` is the billing month, not the day
 *
 * Every consumer groups by month, and the index is on
 * `(tenantId, periodDate, metric)`. Storing the day would make that index far
 * larger and every read a range scan for no benefit — nothing bills by the day.
 *
 * ## Failures are logged, not thrown
 *
 * A metering write must never fail the thing it is measuring. Losing a minute
 * of billing costs a rupee; failing a call because the meter could not be
 * written costs a customer. The log line is loud enough to notice, and the
 * conversation row still carries the duration, so the number is recoverable.
 */

/**
 * @param {object} params
 * @param {string} params.tenantId
 * @param {string} params.metric        a `UsageMetric`
 * @param {number} params.quantity
 * @param {string} params.unit
 * @param {string} [params.agentId]
 * @param {string} [params.conversationId]
 * @param {number} [params.costMinor]   what it cost *us*, when that is known
 * @param {string} [params.model]
 * @param {Date}   [params.occurredAt]
 * @param {object} [params.meta]
 */
export async function recordUsage({
  tenantId,
  metric,
  quantity,
  unit,
  agentId,
  conversationId,
  costMinor = 0,
  model,
  occurredAt = new Date(),
  meta,
}) {
  if (!Number.isFinite(quantity) || quantity <= 0) {
    // Zero is not worth a row, and a negative one would quietly credit a
    // customer for usage that happened.
    return null;
  }

  try {
    return await runAsSystem('record usage', () =>
      prisma.usageRecord.create({
        data: {
          tenantId,
          agentId: agentId ?? null,
          conversationId: conversationId ?? null,
          metric,
          quantity: Math.round(quantity),
          unit,
          costMinor,
          model: model ?? null,
          occurredAt,
          periodDate: startOfMonth(occurredAt),
          meta: meta ?? undefined,
        },
      }),
    );
  } catch (error) {
    log.error({ err: error, tenantId, metric, quantity }, 'Failed to record usage');
    return null;
  }
}

/**
 * What a tenant has used this period, by metric.
 *
 * @param {string} tenantId
 * @param {Date} [when]  any date inside the period of interest
 */
export async function usageThisPeriod(tenantId, when = new Date()) {
  const rows = await runAsSystem('read usage', () =>
    prisma.usageRecord.groupBy({
      by: ['metric'],
      where: { tenantId, periodDate: startOfMonth(when) },
      _sum: { quantity: true },
    }),
  );

  return Object.fromEntries(rows.map((row) => [row.metric, row._sum.quantity ?? 0]));
}

/**
 * The first day of the month, in UTC.
 *
 * UTC rather than local, because a server that moves timezone must not
 * reclassify usage that has already been invoiced.
 */
function startOfMonth(date) {
  return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1));
}

// =============================================================================
//  Model calls (module 29.01)
// =============================================================================

/**
 * What `lib/metering.js` hands over for every model call and embedding batch.
 *
 * Tokens are recorded raw, with the model that used them. Their cost is
 * **not** stored on the row: a single call costs a fraction of a paisa, which
 * an integer column would round to zero every time. The rollup prices a day's
 * tokens per model in one go — see `usage-rollup.service.js`.
 */
async function writeMeteredCall(event) {
  const occurredAt = new Date();
  const base = {
    tenantId: event.tenantId,
    model: event.model ?? null,
    occurredAt,
    periodDate: startOfMonth(occurredAt),
    costMinor: 0,
  };

  const rows =
    event.kind === 'embedding'
      ? [{ ...base, metric: 'EMBEDDINGS', quantity: Math.round(event.tokens ?? 0), unit: 'tokens' }]
      : [
          { ...base, metric: 'TOKENS_IN', quantity: Math.round(event.tokensIn ?? 0), unit: 'tokens' },
          { ...base, metric: 'TOKENS_OUT', quantity: Math.round(event.tokensOut ?? 0), unit: 'tokens' },
        ];

  const data = rows.filter((row) => row.quantity > 0);
  if (data.length === 0) return;

  await runAsSystem('record model usage', () => prisma.usageRecord.createMany({ data }));
}

setMeterSink(writeMeteredCall);

// =============================================================================
//  The message allowance (quota `monthlyMessageQuota`, enforced in Phase 29)
// =============================================================================

/**
 * Stop answering once a plan's messages are used up — but only on a plan that
 * does not price overage.
 *
 * A plan with an overage rate has said what going over costs, so going over is
 * allowed and billed (Phase 8). A plan without one has a ceiling, and the
 * quota warning email says so in as many words: "the limit simply applies".
 * Billing a customer for usage they never agreed a price for is the one thing
 * this must not do.
 *
 * Counted live from the usage records of the current billing period, not from
 * the rollups: an hourly rollup would let a busy widget run an hour past the
 * limit. The count is one indexed query on `(tenant_id, occurred_at)`.
 *
 * Playground conversations are never blocked and never counted: they are the
 * customer testing their own agent, not serving their customers.
 *
 * @param {string} tenantId
 * @param {{ now?: Date }} [options]
 */
export async function assertMessageAllowance(tenantId, { now = new Date() } = {}) {
  const plan = await resolvePlanForTenant(tenantId);
  if (!plan) return;

  const included = plan.quotas?.monthlyMessageQuota ?? 0;
  if (included <= 0 || (plan.pricing?.overagePer1kMessagesMinor ?? 0) > 0) return;

  const since = plan.period?.start ?? startOfMonth(now);
  const used = await messagesSince(tenantId, since);

  if (used >= included) throw new QuotaExceededError('monthlyMessageQuota', included, used);
}

/** @param {string} tenantId @param {Date} since */
export async function messagesSince(tenantId, since) {
  const result = await runAsSystem('count messages this period', () =>
    prisma.usageRecord.aggregate({
      where: { tenantId, metric: 'MESSAGES', occurredAt: { gte: since } },
      _sum: { quantity: true },
    }),
  );
  return result._sum.quantity ?? 0;
}
