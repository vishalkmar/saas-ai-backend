import { channelName, featureForChannel, meterFor, USAGE_ACTORS, USAGE_FEATURES } from '../config/meters.js';
import { createLogger } from '../lib/logger.js';
import { meteringContext } from '../lib/metering.js';
import { prisma } from '../lib/prisma.js';
import { runAsSystem } from '../lib/tenant-scope.js';
import { currentUsagePeriod } from './usage-period.service.js';

const log = createLogger('metering');

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_KEY = 200;

/**
 * One metered event (Phase 48.1).
 *
 * @typedef {object} UsageEvent
 * @property {string} tenantId
 * @property {string} metric          a key from `config/meters.js`
 * @property {number} quantity
 * @property {string} [unit]          defaults to the meter's unit
 * @property {string} [agentId]
 * @property {string} [conversationId]
 * @property {string} [feature]       defaults from the channel, then the meter
 * @property {string} [channel]
 * @property {string} [actorType]
 * @property {string} [actorId]
 * @property {string} [resourceType]
 * @property {string} [resourceId]
 * @property {string} [idempotencyKey] the same key twice records once
 * @property {number} [costMinor]
 * @property {string} [model]
 * @property {Date}   [occurredAt]
 * @property {object} [meta]          ids and flags only: never message text or contact details
 */

/**
 * Turn an event into a row, or `null` when there is nothing worth writing.
 *
 * @param {UsageEvent} event
 */
async function toRow(input) {
  const event = withContext(input);
  const meter = meterFor(event.metric);
  if (!meter) {
    log.error({ metric: event.metric }, 'Usage for a metric that is not in the catalogue was dropped');
    return null;
  }
  // Zero is not worth a row, and a negative one would quietly credit a
  // customer for usage that happened.
  if (!event.tenantId || !Number.isFinite(event.quantity) || event.quantity <= 0) return null;

  const occurredAt = event.occurredAt ?? new Date();
  const channel = channelName(event.channel);
  const feature = USAGE_FEATURES.includes(event.feature)
    ? event.feature
    : channel
      ? featureForChannel(channel)
      : meter.feature;
  const period = await currentUsagePeriod(event.tenantId, occurredAt);

  return {
    tenantId: event.tenantId,
    agentId: uuidOrNull(event.agentId),
    conversationId: uuidOrNull(event.conversationId),
    metric: meter.key,
    quantity: Math.round(event.quantity),
    unit: event.unit ?? meter.unit,
    costMinor: Math.round(event.costMinor ?? 0),
    model: event.model ?? null,
    occurredAt,
    periodDate: new Date(Date.UTC(occurredAt.getUTCFullYear(), occurredAt.getUTCMonth(), 1)),
    periodStart: period.start,
    feature,
    channel,
    actorType: USAGE_ACTORS.includes(event.actorType) ? event.actorType : null,
    actorId: uuidOrNull(event.actorId),
    resourceType: event.resourceType ? String(event.resourceType).slice(0, 60) : null,
    resourceId: uuidOrNull(event.resourceId),
    idempotencyKey: event.idempotencyKey ? String(event.idempotencyKey).slice(0, MAX_KEY) : null,
    meta: event.meta ?? undefined,
  };
}

/**
 * Record one metered event.
 *
 * Never throws: losing a usage row must not fail the chat, call or upload it
 * measured. Returns the row, or `null` when nothing was written — including
 * when the idempotency key was recorded already, which is the point of it.
 *
 * @param {UsageEvent} event
 */
export async function recordMeter(event) {
  try {
    const row = await toRow(event);
    if (!row) return null;

    if (row.idempotencyKey) {
      // ON CONFLICT DO NOTHING: a retried job, a redelivered webhook, a second
      // server running the same sweep — all record once.
      const { count } = await runAsSystem('record usage once', () =>
        prisma.usageRecord.createMany({ data: [row], skipDuplicates: true }),
      );
      return count === 1 ? row : null;
    }

    return await runAsSystem('record usage', () => prisma.usageRecord.create({ data: row }));
  } catch (error) {
    log.error({ err: error, tenantId: event.tenantId, metric: event.metric }, 'Failed to record usage');
    return null;
  }
}

/**
 * Record several events that happened together (a model call's input and
 * output tokens). Same rules as `recordMeter`; one insert.
 *
 * @param {UsageEvent[]} events
 */
export async function recordMeters(events) {
  try {
    const rows = (await Promise.all(events.map(toRow))).filter(Boolean);
    if (rows.length === 0) return 0;
    const { count } = await runAsSystem('record usage', () =>
      prisma.usageRecord.createMany({ data: rows, skipDuplicates: true }),
    );
    return count;
  } catch (error) {
    log.error({ err: error, tenantId: events[0]?.tenantId }, 'Failed to record usage');
    return 0;
  }
}

const FROM_CONTEXT = ['agentId', 'feature', 'channel', 'actorType', 'actorId', 'resourceType', 'resourceId'];

/**
 * Fill what the caller did not say from the metering context — but only for the
 * same tenant, so a context left over from other work can never label this row.
 */
function withContext(event) {
  const context = meteringContext();
  if (!context.tenantId || context.tenantId !== event.tenantId) return event;
  const filled = { ...event };
  for (const key of FROM_CONTEXT) if (filled[key] == null && context[key] != null) filled[key] = context[key];
  // An actor id belongs to its actor type; never pair one with another's type.
  if (event.actorType && event.actorType !== context.actorType && event.actorId == null) filled.actorId = null;
  return filled;
}

function uuidOrNull(value) {
  return typeof value === 'string' && UUID.test(value) ? value : null;
}
