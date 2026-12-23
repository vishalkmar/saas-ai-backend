import { env } from '../config/env.js';
import { limitFor } from '../config/limits.js';
import { meterFor } from '../config/meters.js';
import { NotFoundError, ValidationError } from '../lib/errors.js';
import { createLogger } from '../lib/logger.js';
import { prisma } from '../lib/prisma.js';
import { runAsSystem } from '../lib/tenant-scope.js';
import { entitlementsWithUsage } from './entitlement.service.js';
import { emitEvent } from './notification.service.js';
import { overageEstimate } from './usage-overview.service.js';
import { currentUsagePeriod } from './usage-period.service.js';

const log = createLogger('alarms');

/**
 * Alarms and budgets (Phase 48.14).
 *
 * An alarm watches one number:
 * - `metric`: a usage counter over the last hour, the last 24 hours, or this
 *   usage month (optionally for one agent);
 * - `limit`: how full a limit is, in percent;
 * - `budget`: this month's estimated charges, in paise.
 *
 * Every five minutes the evaluator compares each with its threshold. A change
 * of state is written to the history and, into ALARM, notified once — never
 * again while it stays there. Hour and day windows read the hourly totals,
 * so they can trail live usage by up to about 20 minutes.
 */

export const MAX_ALARMS = 20;
const SOURCES = ['metric', 'limit', 'budget'];
const WINDOWS = ['HOUR', 'DAY', 'PERIOD'];

/** @param {string} tenantId */
export async function listAlarms(tenantId) {
  await ensureDefaultAlarms(tenantId);
  const [alarms, history] = await runAsSystem('list alarms', () =>
    Promise.all([
      prisma.alarm.findMany({ where: { tenantId, deletedAt: null }, orderBy: [{ state: 'asc' }, { createdAt: 'asc' }] }),
      prisma.alarmEvent.findMany({ where: { tenantId }, orderBy: { at: 'desc' }, take: 50, include: { alarm: { select: { name: true } } } }),
    ]),
  );
  return {
    alarms: alarms.map(present),
    history: history.map((event) => ({
      id: event.id,
      alarmId: event.alarmId,
      alarmName: event.alarm.name,
      fromState: event.fromState,
      toState: event.toState,
      value: event.value,
      threshold: event.threshold,
      at: event.at,
    })),
    max: MAX_ALARMS,
  };
}

/** Storage and messages at 80%: every workspace starts with these, once. */
async function ensureDefaultAlarms(tenantId) {
  const ever = await runAsSystem('alarms ever', () => prisma.alarm.count({ where: { tenantId } }));
  if (ever > 0) return;
  await runAsSystem('default alarms', () =>
    prisma.alarm.createMany({
      data: [
        { tenantId, name: 'Storage 80% full', source: 'limit', limitKey: 'storage_bytes', window: 'PERIOD', comparator: 'ABOVE', threshold: 80, isDefault: true },
        { tenantId, name: 'Messages 80% used', source: 'limit', limitKey: 'messages_per_period', window: 'PERIOD', comparator: 'ABOVE', threshold: 80, isDefault: true },
      ],
    }),
  );
}

/**
 * @param {string} tenantId
 * @param {object} input
 * @param {{ userId?: string }} [actor]
 */
export async function createAlarm(tenantId, input, { userId } = {}) {
  const data = checked(input);
  const count = await runAsSystem('count alarms', () => prisma.alarm.count({ where: { tenantId, deletedAt: null } }));
  if (count >= MAX_ALARMS) {
    throw new ValidationError([{ field: 'name', message: `A workspace can have ${MAX_ALARMS} alarms.` }], `A workspace can have ${MAX_ALARMS} alarms.`);
  }
  const alarm = await runAsSystem('create an alarm', () => prisma.alarm.create({ data: { ...data, tenantId, createdById: userId ?? null } }));
  return present(alarm);
}

export async function updateAlarm(tenantId, id, patch) {
  const alarm = await own(tenantId, id);
  const data = checked({ ...alarm, ...patch });
  const changedRule = ['source', 'metric', 'limitKey', 'agentId', 'window', 'comparator', 'threshold'].some((key) => data[key] !== alarm[key]);
  const updated = await runAsSystem('update an alarm', () =>
    prisma.alarm.update({
      where: { id: alarm.id },
      // A new rule starts from "not known yet", so its first evaluation notifies if it is already crossed.
      data: { ...data, ...(changedRule ? { state: 'INSUFFICIENT_DATA', lastValue: null } : {}) },
    }),
  );
  return present(updated);
}

export async function deleteAlarm(tenantId, id) {
  const alarm = await own(tenantId, id);
  await runAsSystem('delete an alarm', () => prisma.alarm.update({ where: { id: alarm.id }, data: { deletedAt: new Date(), enabled: false } }));
  return { id, deleted: true };
}

async function own(tenantId, id) {
  const alarm = await runAsSystem('read an alarm', () => prisma.alarm.findFirst({ where: { id, tenantId, deletedAt: null } }));
  if (!alarm) throw new NotFoundError('Alarm');
  return alarm;
}

function checked(input) {
  const problems = [];
  const source = input.source;
  if (!SOURCES.includes(source)) problems.push({ field: 'source', message: 'Choose what to watch.' });
  if (source === 'metric' && (!meterFor(input.metric) || meterFor(input.metric).kind !== 'counter')) problems.push({ field: 'metric', message: 'Choose a usage metric.' });
  if (source === 'limit' && !limitFor(input.limitKey)) problems.push({ field: 'limitKey', message: 'Choose a limit.' });
  if (!WINDOWS.includes(input.window ?? 'DAY')) problems.push({ field: 'window', message: 'Choose a window.' });
  if (!['ABOVE', 'BELOW'].includes(input.comparator ?? 'ABOVE')) problems.push({ field: 'comparator', message: 'Choose above or below.' });
  if (!Number.isFinite(Number(input.threshold)) || Number(input.threshold) < 0) problems.push({ field: 'threshold', message: 'Enter 0 or more.' });
  if (source === 'limit' && Number(input.threshold) > 1000) problems.push({ field: 'threshold', message: 'A limit alarm is a percentage.' });
  if (!String(input.name ?? '').trim()) problems.push({ field: 'name', message: 'Name the alarm.' });
  if (problems.length) throw new ValidationError(problems, problems[0].message);
  return {
    name: String(input.name).trim().slice(0, 80),
    source,
    metric: source === 'metric' ? input.metric : null,
    limitKey: source === 'limit' ? input.limitKey : null,
    agentId: source === 'metric' ? (input.agentId ?? null) : null,
    window: source === 'metric' ? (input.window ?? 'DAY') : 'PERIOD',
    comparator: input.comparator ?? 'ABOVE',
    threshold: Number(input.threshold),
    enabled: input.enabled ?? true,
  };
}

function present(alarm) {
  return {
    id: alarm.id,
    name: alarm.name,
    source: alarm.source,
    metric: alarm.metric,
    metricLabel: alarm.metric ? meterFor(alarm.metric)?.label : null,
    limitKey: alarm.limitKey,
    limitLabel: alarm.limitKey ? limitFor(alarm.limitKey)?.label : null,
    agentId: alarm.agentId,
    window: alarm.window,
    comparator: alarm.comparator,
    threshold: alarm.threshold,
    state: alarm.state,
    enabled: alarm.enabled,
    isDefault: alarm.isDefault,
    lastValue: alarm.lastValue,
    lastEvaluatedAt: alarm.lastEvaluatedAt,
    lastChangedAt: alarm.lastChangedAt,
  };
}

// =============================================================================
//  Evaluation
// =============================================================================

/**
 * What an alarm watches, now.
 *
 * @param {object} alarm
 * @param {{ now?: Date, cache?: Map<string, object> }} [options]
 * @returns {Promise<number|null>} null when there is nothing to compare yet
 */
export async function alarmValue(alarm, { now = new Date(), cache = new Map() } = {}) {
  if (alarm.source === 'metric') {
    const from =
      alarm.window === 'HOUR'
        ? new Date(now.getTime() - 3_600_000)
        : alarm.window === 'DAY'
          ? new Date(now.getTime() - 86_400_000)
          : (await currentUsagePeriod(alarm.tenantId, now)).start;
    const result = await runAsSystem('alarm metric', () =>
      prisma.usageRollupHourly.aggregate({
        where: {
          tenantId: alarm.tenantId,
          metric: alarm.metric,
          bucketStart: { gte: from, lte: now },
          ...(alarm.agentId ? { agentId: alarm.agentId } : {}),
        },
        _sum: { quantity: true },
      }),
    );
    return Number(result._sum.quantity ?? 0n);
  }

  let entitlements = cache.get(alarm.tenantId);
  if (!entitlements) {
    entitlements = await entitlementsWithUsage(alarm.tenantId, { now });
    cache.set(alarm.tenantId, entitlements);
  }
  if (alarm.source === 'limit') {
    const limit = entitlements.limits.find((item) => item.key === alarm.limitKey);
    if (!limit || limit.unlimited || limit.percentUsed === null) return null;
    return limit.percentUsed;
  }
  // budget: the plan's monthly price plus what is over the plan so far.
  const plan = entitlements.subscription?.amountMinor ?? 0;
  const monthly = entitlements.subscription?.billingCycle === 'YEARLY' ? Math.round(plan / 12) : plan;
  return monthly + overageEstimate(entitlements.limits).totalMinor;
}

/**
 * Evaluate every enabled alarm; notify on entering ALARM.
 *
 * @param {{ now?: Date, tenantId?: string }} [options]
 */
export async function evaluateAlarms({ now = new Date(), tenantId } = {}) {
  const alarms = await runAsSystem('alarms to evaluate', () =>
    prisma.alarm.findMany({ where: { enabled: true, deletedAt: null, ...(tenantId ? { tenantId } : {}) } }),
  );
  const cache = new Map();
  const result = { evaluated: 0, changed: 0, notified: 0 };

  for (const alarm of alarms) {
    let value;
    try {
      value = await alarmValue(alarm, { now, cache });
    } catch (error) {
      log.warn({ err: error, alarmId: alarm.id }, 'Could not evaluate an alarm');
      continue;
    }
    result.evaluated += 1;
    const state = value === null ? 'INSUFFICIENT_DATA' : (alarm.comparator === 'BELOW' ? value < alarm.threshold : value > alarm.threshold) ? 'ALARM' : 'OK';

    if (state === alarm.state) {
      await runAsSystem('stamp an alarm', () =>
        prisma.alarm.update({ where: { id: alarm.id }, data: { lastValue: value, lastEvaluatedAt: now } }),
      );
      continue;
    }

    // Claimed with the old state, so two evaluators cannot both notify.
    const claimed = await runAsSystem('change an alarm', () =>
      prisma.alarm.updateMany({
        where: { id: alarm.id, state: alarm.state },
        data: { state, lastValue: value, lastEvaluatedAt: now, lastChangedAt: now },
      }),
    );
    if (claimed.count !== 1) continue;
    result.changed += 1;
    await runAsSystem('alarm history', () =>
      prisma.alarmEvent.create({
        data: { alarmId: alarm.id, tenantId: alarm.tenantId, fromState: alarm.state, toState: state, value: value ?? 0, threshold: alarm.threshold },
      }),
    );

    if (state === 'ALARM') {
      result.notified += 1;
      await emitEvent(
        'usage.alarm',
        {
          dedupeKey: `alarm:${alarm.id}:${now.toISOString()}`,
          tenantId: alarm.tenantId,
          alarmId: alarm.id,
          alarmName: alarm.name,
          valueText: describe(alarm, value),
          thresholdText: describe(alarm, alarm.threshold),
          comparator: alarm.comparator === 'BELOW' ? 'below' : 'above',
          monitoringUrl: `${env.APP_PUBLIC_URL}/app/usage/monitoring`,
        },
        { tenantId: alarm.tenantId },
      ).catch((error) => log.error({ err: error, alarmId: alarm.id }, 'Could not send an alarm'));
    }
  }
  return result;
}

function describe(alarm, value) {
  if (alarm.source === 'limit') return `${Math.round(value)}%`;
  if (alarm.source === 'budget') return `₹${(value / 100).toLocaleString('en-IN', { maximumFractionDigits: 0 })}`;
  return `${Math.round(value).toLocaleString('en-IN')} ${meterFor(alarm.metric)?.unit ?? ''}`.trim();
}

/** The last 30 days of an alarm's number, for the preview chart, by day. */
export async function alarmPreview(tenantId, input) {
  const data = checked({ name: 'preview', ...input });
  if (data.source !== 'metric') return { points: [], threshold: data.threshold };
  const rows = await runAsSystem('alarm preview', () =>
    prisma.$queryRaw`
      SELECT to_char(date_trunc('day', bucket_start), 'YYYY-MM-DD') AS day, SUM(quantity)::bigint AS quantity
        FROM usage_rollups_hourly
       WHERE tenant_id = ${tenantId}::uuid AND metric = ${data.metric}::"UsageMetric"
         AND bucket_start >= now() - interval '30 days'
       GROUP BY 1 ORDER BY 1`,
  );
  return { points: rows.map((row) => ({ day: row.day, value: Number(row.quantity) })), threshold: data.threshold };
}
