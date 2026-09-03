import { createLogger } from '../lib/logger.js';
import { prisma } from '../lib/prisma.js';
import { runAsSystem } from '../lib/tenant-scope.js';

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
