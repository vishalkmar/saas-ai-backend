import { meterFor } from '../config/meters.js';
import { NotFoundError, ValidationError } from '../lib/errors.js';
import { prisma } from '../lib/prisma.js';
import { runAsSystem } from '../lib/tenant-scope.js';
import { storageBreakdown } from './storage-query.service.js';
import { NO_AGENT } from './usage-hourly.service.js';
import { currentUsagePeriod } from './usage-period.service.js';

/**
 * Per-agent usage and the activity log (Phase 48.12).
 *
 * Agents: this usage month's metered totals for every agent — including
 * deleted ones, whose history is still real — beside what each stores.
 * Activity: the usage events themselves, newest first, filterable, paged by
 * cursor so a page never repeats or skips a row while new usage arrives.
 * Customers are never named: an end customer shows as "a customer".
 */

const AGENT_METRICS = ['MESSAGES', 'API_CALLS', 'CALL_MINUTES', 'TOKENS_IN', 'TOKENS_OUT', 'EMBEDDINGS', 'BOT_SESSIONS'];

/** @param {string} tenantId */
export async function agentsUsage(tenantId, { now = new Date() } = {}) {
  const period = await currentUsagePeriod(tenantId, now);
  const [agents, rows, storage] = await Promise.all([
    runAsSystem('agents', () =>
      prisma.agent.findMany({ where: { tenantId }, select: { id: true, name: true, purpose: true, deletedAt: true, createdAt: true } }),
    ),
    runAsSystem('usage by agent', () =>
      prisma.usageRollupHourly.groupBy({
        by: ['agentId', 'metric'],
        where: { tenantId, metric: { in: AGENT_METRICS }, bucketStart: { gte: period.start, lt: period.end } },
        _sum: { quantity: true },
      }),
    ),
    storageBreakdown(tenantId),
  ]);

  const byAgent = new Map();
  for (const row of rows) {
    const entry = byAgent.get(row.agentId) ?? {};
    entry[row.metric] = Number(row._sum.quantity ?? 0n);
    byAgent.set(row.agentId, entry);
  }
  const storageOf = new Map(storage.byAgent.map((row) => [row.agentId ?? NO_AGENT, row.bytes]));

  const list = agents
    .map((agent) => ({
      id: agent.id,
      name: agent.name,
      purpose: agent.purpose,
      deleted: Boolean(agent.deletedAt),
      usage: byAgent.get(agent.id) ?? {},
      storageBytes: storageOf.get(agent.id) ?? 0,
    }))
    .filter((agent) => !agent.deleted || Object.keys(agent.usage).length || agent.storageBytes);
  const unattributed = byAgent.get(NO_AGENT);
  if (unattributed || storageOf.get(NO_AGENT)) {
    list.push({ id: null, name: 'Not tied to an agent', purpose: null, deleted: false, usage: unattributed ?? {}, storageBytes: storageOf.get(NO_AGENT) ?? 0 });
  }
  return { period, metrics: AGENT_METRICS.map((key) => ({ key, label: meterFor(key).label, unit: meterFor(key).unit })), agents: list };
}

/** One agent: this month's totals, messages per day, and what it stores. */
export async function agentUsage(tenantId, agentId, { now = new Date() } = {}) {
  const agent = await runAsSystem('one agent', () =>
    prisma.agent.findFirst({ where: { id: agentId, tenantId }, select: { id: true, name: true, purpose: true, deletedAt: true } }),
  );
  if (!agent) throw new NotFoundError('Agent');

  const period = await currentUsagePeriod(tenantId, now);
  const [totals, daily, storage, sources] = await Promise.all([
    runAsSystem('agent totals', () =>
      prisma.usageRollupHourly.groupBy({
        by: ['metric', 'feature'],
        where: { tenantId, agentId, bucketStart: { gte: period.start, lt: period.end } },
        _sum: { quantity: true },
      }),
    ),
    runAsSystem('agent daily', () =>
      prisma.$queryRaw`
        SELECT to_char(date_trunc('day', bucket_start), 'YYYY-MM-DD') AS day, SUM(quantity)::bigint AS quantity
          FROM usage_rollups_hourly
         WHERE tenant_id = ${tenantId}::uuid AND agent_id = ${agentId}::uuid AND metric = 'MESSAGES'
           AND bucket_start >= ${utc(period.start)}::timestamp AND bucket_start < ${utc(period.end)}::timestamp
         GROUP BY 1 ORDER BY 1`,
    ),
    storageBreakdown(tenantId, { agentId }),
    runAsSystem('agent sources', () =>
      prisma.dataSource.groupBy({ by: ['type'], where: { tenantId, agentId, deletedAt: null }, _count: { _all: true } }),
    ),
  ]);

  const byMetric = {};
  const byFeature = {};
  for (const row of totals) {
    const quantity = Number(row._sum.quantity ?? 0n);
    byMetric[row.metric] = (byMetric[row.metric] ?? 0) + quantity;
    if (row.metric === 'MESSAGES' || row.metric === 'TOKENS_IN') byFeature[row.feature] = (byFeature[row.feature] ?? 0) + quantity;
  }
  return {
    agent: { id: agent.id, name: agent.name, purpose: agent.purpose, deleted: Boolean(agent.deletedAt) },
    period,
    totals: byMetric,
    byFeature,
    daily: daily.map((row) => ({ day: row.day, value: Number(row.quantity) })),
    storage,
    sources: Object.fromEntries(sources.map((row) => [row.type, row._count._all])),
  };
}

const PAGE = 50;

/**
 * The usage events, newest first.
 *
 * @param {string} tenantId
 * @param {{ cursor?: string, limit?: number, metric?: string, feature?: string, agentId?: string, actorType?: string, actorId?: string, from?: Date, to?: Date }} filters
 */
export async function usageActivity(tenantId, filters = {}) {
  const take = Math.min(Math.max(filters.limit ?? PAGE, 1), 200);
  if (filters.metric && !meterFor(filters.metric)) throw new ValidationError([{ field: 'metric', message: 'Unknown metric.' }], 'Unknown metric.');

  let after = null;
  if (filters.cursor) {
    const [at, id] = Buffer.from(filters.cursor, 'base64url').toString('utf8').split('|');
    if (!at || !id || Number.isNaN(Date.parse(at))) throw new ValidationError([{ field: 'cursor', message: 'Start again from the first page.' }], 'That page link has expired.');
    after = { at: new Date(at), id };
  }

  const rows = await runAsSystem('usage activity', () =>
    prisma.usageRecord.findMany({
      where: {
        tenantId,
        ...(filters.metric ? { metric: filters.metric } : {}),
        ...(filters.feature ? { feature: filters.feature } : {}),
        ...(filters.agentId ? { agentId: filters.agentId } : {}),
        ...(filters.actorType ? { actorType: filters.actorType } : {}),
        ...(filters.actorId ? { actorId: filters.actorId } : {}),
        ...(filters.from || filters.to ? { occurredAt: { ...(filters.from ? { gte: filters.from } : {}), ...(filters.to ? { lt: filters.to } : {}) } } : {}),
        ...(after ? { OR: [{ occurredAt: { lt: after.at } }, { occurredAt: after.at, id: { lt: after.id } }] } : {}),
      },
      orderBy: [{ occurredAt: 'desc' }, { id: 'desc' }],
      take: take + 1,
      select: {
        id: true,
        occurredAt: true,
        metric: true,
        quantity: true,
        unit: true,
        feature: true,
        channel: true,
        agentId: true,
        actorType: true,
        actorId: true,
        resourceType: true,
        resourceId: true,
      },
    }),
  );

  const page = rows.slice(0, take);
  const names = await namesFor(tenantId, page);
  const last = page.at(-1);
  return {
    data: page.map((row) => ({
      id: row.id,
      at: row.occurredAt,
      metric: row.metric,
      metricLabel: meterFor(row.metric)?.label ?? row.metric,
      quantity: row.quantity,
      unit: row.unit,
      feature: row.feature,
      channel: row.channel,
      agent: row.agentId ? { id: row.agentId, name: names.agents.get(row.agentId) ?? 'Deleted agent' } : null,
      who: who(row, names),
      resource: row.resourceType ? { type: row.resourceType, id: row.resourceId } : null,
    })),
    nextCursor: rows.length > take && last ? Buffer.from(`${last.occurredAt.toISOString()}|${last.id}`).toString('base64url') : null,
  };
}

function who(row, names) {
  if (row.actorType === 'MEMBER') return { type: 'MEMBER', name: names.members.get(row.actorId) ?? 'Former team member' };
  if (row.actorType === 'API_KEY') return { type: 'API_KEY', name: `API key: ${names.keys.get(row.actorId) ?? 'revoked'}` };
  if (row.actorType === 'END_USER') return { type: 'END_USER', name: 'A customer' };
  return { type: 'SYSTEM', name: 'Automatic' };
}

async function namesFor(tenantId, rows) {
  const ids = (type) => [...new Set(rows.filter((row) => row.actorType === type && row.actorId).map((row) => row.actorId))];
  const agentIds = [...new Set(rows.map((row) => row.agentId).filter(Boolean))];
  const [agents, members, keys] = await runAsSystem('activity names', () =>
    Promise.all([
      prisma.agent.findMany({ where: { tenantId, id: { in: agentIds } }, select: { id: true, name: true } }),
      prisma.tenantUser.findMany({ where: { tenantId, id: { in: ids('MEMBER') } }, select: { id: true, firstName: true, lastName: true } }),
      prisma.apiKey.findMany({ where: { tenantId, id: { in: ids('API_KEY') } }, select: { id: true, name: true } }),
    ]),
  );
  return {
    agents: new Map(agents.map((agent) => [agent.id, agent.name])),
    members: new Map(members.map((member) => [member.id, `${member.firstName} ${member.lastName}`.trim()])),
    keys: new Map(keys.map((key) => [key.id, key.name])),
  };
}

/** The activity rows as CSV, formula-safe, capped. */
export async function activityCsv(tenantId, filters) {
  const safe = (value) => {
    const text = String(value ?? '');
    const guarded = /^[=+\-@\t\r]/.test(text) ? `'${text}` : text;
    return /[",\n]/.test(guarded) ? `"${guarded.replace(/"/g, '""')}"` : guarded;
  };
  const lines = [['When (UTC)', 'Metric', 'Quantity', 'Unit', 'Feature', 'Channel', 'Agent', 'Who'].join(',')];
  let cursor;
  for (let pages = 0; pages < 500; pages += 1) {
    const page = await usageActivity(tenantId, { ...filters, cursor, limit: 200 });
    for (const row of page.data) {
      lines.push([row.at.toISOString(), row.metricLabel, row.quantity, row.unit, row.feature, row.channel ?? '', row.agent?.name ?? '', row.who.name].map(safe).join(','));
    }
    if (!page.nextCursor || lines.length > 100_000) break;
    cursor = page.nextCursor;
  }
  return `${lines.join('\n')}\n`;
}

function utc(date) {
  return date.toISOString().replace('T', ' ').replace('Z', '');
}

