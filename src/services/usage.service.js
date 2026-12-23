import { UsageMetric } from '@prisma/client';

import { QuotaExceededError } from '../lib/errors.js';
import { setMeterSink } from '../lib/metering.js';
import { runAsSystem } from '../lib/tenant-scope.js';
import { recordMeter, recordMeters } from './metering.service.js';
import { windowTotals } from './usage-hourly.service.js';
import { currentUsagePeriod } from './usage-period.service.js';
import { getLimit } from './entitlement.service.js';

/**
 * Record one metered event.
 *
 * Kept as the name every caller already uses; since Phase 48.1 it is
 * `recordMeter` (`metering.service.js`), which adds the dimensions — feature,
 * channel, who, which resource — and the idempotency key. Never throws.
 *
 * @param {import('./metering.service.js').UsageEvent} event
 */
export function recordUsage(event) {
  return recordMeter(event);
}

const ALL_METRICS = Object.values(UsageMetric);

/**
 * Usage per metric in the tenant's current usage month (see
 * `usage-period.service.js`): the same window the allowances are checked over.
 *
 * @param {string} tenantId
 * @param {Date} [when]
 */
export async function usageThisPeriod(tenantId, when = new Date()) {
  const period = await currentUsagePeriod(tenantId, when);
  const totals = await runAsSystem('read usage', () => windowTotals(tenantId, ALL_METRICS, period.start, period.end));
  return Object.fromEntries(Object.entries(totals).filter(([, quantity]) => quantity > 0));
}

// =============================================================================
//  Model calls (module 29.01)
// =============================================================================

/**
 * What `lib/metering.js` hands over for every model call. The surrounding
 * metering context says whose agent, which feature and which resource it was.
 */
async function writeMeteredCall(event) {
  const base = {
    tenantId: event.tenantId,
    agentId: event.agentId,
    feature: event.feature,
    channel: event.channel,
    actorType: event.actorType,
    actorId: event.actorId,
    resourceType: event.resourceType,
    resourceId: event.resourceId,
    model: event.model ?? null,
  };

  await recordMeters(
    event.kind === 'embedding'
      ? [{ ...base, metric: 'EMBEDDINGS', quantity: event.tokens ?? 0 }]
      : [
          { ...base, metric: 'TOKENS_IN', quantity: event.tokensIn ?? 0 },
          { ...base, metric: 'TOKENS_OUT', quantity: event.tokensOut ?? 0 },
        ],
  );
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
 * Counted live from the usage records of the current usage month, not from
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
  // Phase 48.4: the effective limit. Unlimited, or priced overage, never stops.
  const limit = await getLimit(tenantId, 'messages_per_period');
  if (limit.unlimited || limit.mode !== 'HARD') return;
  const included = limit.value;

  const { start } = await currentUsagePeriod(tenantId, now);
  const used = await messagesSince(tenantId, start);

  if (used >= included) throw new QuotaExceededError('monthlyMessageQuota', included, used);
}

/** @param {string} tenantId @param {Date} since */
export async function messagesSince(tenantId, since) {
  const totals = await runAsSystem('count messages this period', () =>
    windowTotals(tenantId, ['MESSAGES'], since, new Date(Date.now() + 86_400_000)),
  );
  return totals.MESSAGES;
}
