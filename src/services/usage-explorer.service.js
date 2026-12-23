import { Prisma } from '@prisma/client';

import { METERS, meterFor } from '../config/meters.js';
import { ValidationError } from '../lib/errors.js';
import { prisma } from '../lib/prisma.js';
import { runAsSystem } from '../lib/tenant-scope.js';
import { PERIOD_METRICS, entitlementsWithUsage } from './entitlement.service.js';
import { NO_AGENT } from './usage-hourly.service.js';
import { overageEstimate } from './usage-overview.service.js';

/**
 * The usage explorer (Phase 48.11): any counter, grouped by agent, feature,
 * channel, person or API key, by hour, day or month, over any range up to 13
 * months — compared with the range before it.
 *
 * Agent and feature come from the hourly totals. Channel, person and API key
 * are only on the raw rows, so those groupings read the ledger and are limited
 * to 92 days. Every input is checked against the catalogue: no free-form
 * columns ever reach SQL.
 */

export const GROUPS = ['none', 'agent', 'feature', 'channel', 'person', 'api_key'];
const RAW_GROUPS = new Set(['channel', 'person', 'api_key']);
const MAX_GROUPS = 6;
const DAY = 86_400_000;
const MAX_RANGE_DAYS = 400;
const RAW_RANGE_DAYS = 92;

/**
 * @param {string} tenantId
 * @param {{ metric: string, groupBy?: string, granularity?: 'hour'|'day'|'month', from: Date, to: Date }} query
 */
export async function exploreUsage(tenantId, { metric, groupBy = 'none', granularity, from, to }) {
  const meter = meterFor(metric);
  const problems = [];
  if (!meter || meter.kind !== 'counter') problems.push({ field: 'metric', message: 'Choose a usage metric.' });
  if (!GROUPS.includes(groupBy)) problems.push({ field: 'groupBy', message: 'Choose how to group.' });
  const days = (to - from) / DAY;
  if (!(days > 0)) problems.push({ field: 'from', message: 'The range must end after it starts.' });
  if (days > MAX_RANGE_DAYS) problems.push({ field: 'from', message: 'Choose a range of up to 13 months.' });
  if (RAW_GROUPS.has(groupBy) && days > RAW_RANGE_DAYS) {
    problems.push({ field: 'groupBy', message: 'Grouping by channel, person or API key covers up to 92 days.' });
  }
  if (problems.length) throw new ValidationError(problems, problems[0].message);

  const bucket = granularity ?? (days <= 7 ? 'hour' : days <= 92 ? 'day' : 'month');
  if (bucket === 'hour' && days > 7) throw new ValidationError([{ field: 'granularity', message: 'Hourly detail covers up to 7 days.' }], 'Hourly detail covers up to 7 days.');

  const previousFrom = new Date(from.getTime() - (to - from));
  const [rows, previous, charges] = await Promise.all([
    grouped(tenantId, { metric, groupBy, bucket, from, to }),
    grouped(tenantId, { metric, groupBy, bucket: null, from: previousFrom, to: from }),
    monthCharges(tenantId, metric),
  ]);

  // Totals per group decide which six are shown; the rest become "Other".
  const totals = new Map();
  for (const row of rows) totals.set(row.group, (totals.get(row.group) ?? 0) + row.quantity);
  const ranked = [...totals.entries()].sort((a, b) => b[1] - a[1]);
  const kept = new Set(ranked.slice(0, MAX_GROUPS).map(([group]) => group));
  const fold = (group) => (kept.has(group) ? group : 'other');

  const names = await groupNames(tenantId, groupBy, [...totals.keys()]);
  const previousByGroup = new Map();
  for (const row of previous) previousByGroup.set(fold(row.group), (previousByGroup.get(fold(row.group)) ?? 0) + row.quantity);

  const series = new Map();
  for (const row of rows) {
    const key = fold(row.group);
    const bucketMap = series.get(row.bucket) ?? {};
    bucketMap[key] = (bucketMap[key] ?? 0) + row.quantity;
    series.set(row.bucket, bucketMap);
  }

  const grandTotal = ranked.reduce((sum, [, value]) => sum + value, 0);
  const groupRows = new Map();
  for (const [group, value] of ranked) {
    const key = fold(group);
    groupRows.set(key, (groupRows.get(key) ?? 0) + value);
  }

  return {
    // What can be explored, for the picker.
    meters: METERS.filter((item) => item.kind === 'counter').map(({ key, label, unit, help }) => ({ key, label, unit, help })),
    metric: { key: meter.key, label: meter.label, unit: meter.unit },
    groupBy,
    granularity: bucket,
    range: { from, to },
    total: grandTotal,
    previousTotal: [...previousByGroup.values()].reduce((sum, value) => sum + value, 0),
    groups: [...groupRows.entries()].map(([key, value]) => ({
      key,
      label: key === 'other' ? 'Other' : (names.get(key) ?? key),
      quantity: value,
      share: grandTotal ? value / grandTotal : 0,
      previous: previousByGroup.get(key) ?? 0,
    })),
    points: fillBuckets(series, bucket, from, to),
    charges,
  };
}

/**
 * What this metric costs the customer this usage month (Phase 48.18): the
 * allowance it counts against, how much of it is used, and the over-plan
 * charge so far. Null when no monthly allowance counts this metric. The
 * stored cost_minor is the platform's own model cost and is never shown here.
 */
async function monthCharges(tenantId, metric) {
  const key = Object.entries(PERIOD_METRICS).find(([, value]) => value === metric)?.[0];
  if (!key) return null;
  const entitlements = await entitlementsWithUsage(tenantId);
  const limit = entitlements.limits.find((item) => item.key === key);
  if (!limit) return null;
  const line = overageEstimate([limit]).lines[0] ?? null;
  return {
    limitKey: key,
    label: limit.label,
    used: limit.used ?? 0,
    value: limit.value,
    unlimited: Boolean(limit.unlimited),
    mode: limit.mode,
    overagePriceMinor: limit.overagePriceMinor ?? 0,
    overageUnit: limit.overageUnit ?? 1,
    overageMinor: line?.amountMinor ?? 0,
    currency: entitlements.subscription?.currency ?? 'INR',
    periodEnd: entitlements.period.end,
  };
}

async function grouped(tenantId, { metric, groupBy, bucket, from, to }) {
  const trunc = bucket ? Prisma.raw(`'${bucket}'`) : null;
  if (!RAW_GROUPS.has(groupBy)) {
    const groupColumn =
      groupBy === 'agent' ? Prisma.sql`agent_id::text` : groupBy === 'feature' ? Prisma.sql`feature::text` : Prisma.sql`'all'`;
    const rows = await runAsSystem('explore usage (rollups)', () =>
      prisma.$queryRaw`
        SELECT ${trunc ? Prisma.sql`to_char(date_trunc(${trunc}, bucket_start), 'YYYY-MM-DD"T"HH24:00')` : Prisma.sql`'all'`} AS bucket,
               ${groupColumn} AS "group", SUM(quantity)::bigint AS quantity
          FROM usage_rollups_hourly
         WHERE tenant_id = ${tenantId}::uuid AND metric = ${metric}::"UsageMetric"
           AND bucket_start >= ${utc(from)}::timestamp AND bucket_start < ${utc(to)}::timestamp
         GROUP BY 1, 2`,
    );
    return rows.map((row) => ({ bucket: row.bucket, group: row.group, quantity: Number(row.quantity) }));
  }

  const groupColumn =
    groupBy === 'channel'
      ? Prisma.sql`COALESCE(channel, 'none')`
      : groupBy === 'api_key'
        ? Prisma.sql`CASE WHEN actor_type = 'API_KEY' THEN actor_id::text ELSE 'none' END`
        : Prisma.sql`CASE WHEN actor_type IN ('MEMBER', 'API_KEY') THEN actor_type::text || ':' || actor_id::text ELSE COALESCE(actor_type::text, 'SYSTEM') END`;
  const rows = await runAsSystem('explore usage (ledger)', () =>
    prisma.$queryRaw`
      SELECT ${trunc ? Prisma.sql`to_char(date_trunc(${trunc}, occurred_at), 'YYYY-MM-DD"T"HH24:00')` : Prisma.sql`'all'`} AS bucket,
             ${groupColumn} AS "group", SUM(quantity)::bigint AS quantity
        FROM usage_records
       WHERE tenant_id = ${tenantId}::uuid AND metric = ${metric}::"UsageMetric"
         AND occurred_at >= ${utc(from)}::timestamp AND occurred_at < ${utc(to)}::timestamp
       GROUP BY 1, 2`,
  );
  return rows.map((row) => ({ bucket: row.bucket, group: row.group, quantity: Number(row.quantity) }));
}

const FEATURE_LABELS = {
  CHAT: 'Chat',
  BOT: 'Bots',
  TRAINING: 'Training',
  CALLING: 'Calling',
  API: 'API',
  REPORTS: 'Reports',
  INBOX: 'Inbox',
  INTEGRATION: 'Integrations',
  SYSTEM: 'System',
};

async function groupNames(tenantId, groupBy, keys) {
  const names = new Map();
  if (groupBy === 'none') names.set('all', 'All');
  if (groupBy === 'feature') for (const key of keys) names.set(key, FEATURE_LABELS[key] ?? key);
  if (groupBy === 'channel') for (const key of keys) names.set(key, key === 'none' ? 'No channel' : key[0].toUpperCase() + key.slice(1));
  if (groupBy === 'agent') {
    const ids = keys.filter((key) => key !== NO_AGENT);
    const agents = await runAsSystem('agent names', () =>
      prisma.agent.findMany({ where: { tenantId, id: { in: ids } }, select: { id: true, name: true, deletedAt: true } }),
    );
    for (const agent of agents) names.set(agent.id, agent.deletedAt ? `${agent.name} (deleted)` : agent.name);
    names.set(NO_AGENT, 'Not tied to an agent');
  }
  if (groupBy === 'api_key' || groupBy === 'person') {
    const keyIds = keys.map((key) => (groupBy === 'api_key' ? key : key.startsWith('API_KEY:') ? key.slice(8) : null)).filter((id) => id && id !== 'none');
    const memberIds = groupBy === 'person' ? keys.filter((key) => key.startsWith('MEMBER:')).map((key) => key.slice(7)) : [];
    const [apiKeys, members] = await runAsSystem('who names', () =>
      Promise.all([
        prisma.apiKey.findMany({ where: { tenantId, id: { in: keyIds } }, select: { id: true, name: true } }),
        prisma.tenantUser.findMany({ where: { tenantId, id: { in: memberIds } }, select: { id: true, firstName: true, lastName: true } }),
      ]),
    );
    for (const key of apiKeys) names.set(groupBy === 'api_key' ? key.id : `API_KEY:${key.id}`, `API key: ${key.name}`);
    for (const member of members) names.set(`MEMBER:${member.id}`, `${member.firstName} ${member.lastName}`.trim());
    names.set('none', 'Not through an API key');
    names.set('END_USER', 'Your customers');
    names.set('SYSTEM', 'Automatic');
  }
  return names;
}

function fillBuckets(series, bucket, from, to) {
  const points = [];
  const step = (date) => {
    const next = new Date(date);
    if (bucket === 'hour') next.setUTCHours(next.getUTCHours() + 1);
    else if (bucket === 'day') next.setUTCDate(next.getUTCDate() + 1);
    else next.setUTCMonth(next.getUTCMonth() + 1);
    return next;
  };
  let at = new Date(from);
  if (bucket === 'hour') at.setUTCMinutes(0, 0, 0);
  else at = new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), bucket === 'day' ? at.getUTCDate() : 1));
  for (let guard = 0; at < to && guard < 1000; guard += 1) {
    const key = `${at.toISOString().slice(0, 13)}:00`;
    points.push({ bucket: key, values: series.get(key) ?? {} });
    at = step(at);
  }
  return points;
}

/**
 * The explorer's rows as CSV. A cell that a spreadsheet would run as a formula
 * (starting = + - @ or a tab) is prefixed with an apostrophe.
 */
export function explorerCsv(result) {
  const safe = (value) => {
    const text = String(value ?? '');
    const guarded = /^[=+\-@\t\r]/.test(text) ? `'${text}` : text;
    return /[",\n]/.test(guarded) ? `"${guarded.replace(/"/g, '""')}"` : guarded;
  };
  const groups = result.groups;
  const header = ['Period', ...groups.map((group) => group.label), 'Total'];
  const lines = [header.map(safe).join(',')];
  for (const point of result.points.slice(0, 100_000)) {
    const values = groups.map((group) => point.values[group.key] ?? 0);
    lines.push([point.bucket, ...values, values.reduce((sum, value) => sum + value, 0)].map(safe).join(','));
  }
  return `${lines.join('\n')}\n`;
}

function utc(date) {
  return date.toISOString().replace('T', ' ').replace('Z', '');
}
