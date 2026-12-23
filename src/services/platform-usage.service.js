import { createLogger } from '../lib/logger.js';
import { prisma } from '../lib/prisma.js';
import { storage } from '../lib/storage.js';
import { runAsSystem } from '../lib/tenant-scope.js';
import { listPlans } from './plan.service.js';
import { workspaceLimitsForStaff } from './quota-request.service.js';
import { storageBreakdown } from './storage-query.service.js';
import { usageOverview } from './usage-overview.service.js';

const log = createLogger('platform-usage');

/**
 * The staff view of usage across every workspace (Phase 48.17): plans and
 * revenue, platform totals, every workspace's last 30 days with its storage
 * and cost, the top consumers, sudden growth, and stored files no record
 * accounts for. All from the hourly totals, the daily cost rollups and the
 * storage inventory — never a scan of raw usage.
 */

const DAY = 86_400_000;
const ANOMALY_FACTOR = 3;
const ANOMALY_FLOOR = 100;

function monthlyAmount(subscription) {
  if (!subscription) return 0;
  return subscription.billingCycle === 'YEARLY' ? Math.round(subscription.amountMinor / 12) : subscription.amountMinor;
}

export async function platformOverview({ now = new Date() } = {}) {
  const since = new Date(now.getTime() - 30 * DAY);
  const yesterday = new Date(now.getTime() - DAY);
  const weekBefore = new Date(now.getTime() - 8 * DAY);

  const [plans, tenants, usage, storageRows, cost, recent, baseline] = await runAsSystem('platform usage', () =>
    Promise.all([
      listPlans({ includeInactive: true }),
      prisma.tenant.findMany({
        where: { deletedAt: null },
        select: {
          id: true,
          name: true,
          slug: true,
          status: true,
          signupSource: true,
          subscriptions: {
            where: { status: { in: ['TRIALING', 'ACTIVE', 'PAST_DUE', 'GRACE'] } },
            orderBy: { createdAt: 'desc' },
            take: 1,
            select: { amountMinor: true, billingCycle: true, plan: { select: { name: true, key: true } } },
          },
        },
      }),
      prisma.usageRollupHourly.groupBy({
        by: ['tenantId', 'metric'],
        where: { metric: { in: ['MESSAGES', 'API_CALLS', 'CALL_MINUTES'] }, bucketStart: { gte: since } },
        _sum: { quantity: true },
      }),
      prisma.storageObject.groupBy({ by: ['tenantId'], where: { deletedAt: null }, _sum: { bytes: true } }),
      prisma.usageRollup.groupBy({ by: ['tenantId'], where: { periodDate: { gte: since } }, _sum: { costMinor: true } }),
      prisma.usageRollupHourly.groupBy({
        by: ['tenantId'],
        where: { metric: 'MESSAGES', bucketStart: { gte: yesterday } },
        _sum: { quantity: true },
      }),
      prisma.usageRollupHourly.groupBy({
        by: ['tenantId'],
        where: { metric: 'MESSAGES', bucketStart: { gte: weekBefore, lt: yesterday } },
        _sum: { quantity: true },
      }),
    ]),
  );

  const metric = new Map();
  for (const row of usage) metric.set(`${row.tenantId}|${row.metric}`, Number(row._sum.quantity ?? 0n));
  const stored = new Map(storageRows.map((row) => [row.tenantId, Number(row._sum.bytes ?? 0n)]));
  const spent = new Map(cost.map((row) => [row.tenantId, row._sum.costMinor ?? 0]));
  const lastDay = new Map(recent.map((row) => [row.tenantId, Number(row._sum.quantity ?? 0n)]));
  const week = new Map(baseline.map((row) => [row.tenantId, Number(row._sum.quantity ?? 0n)]));

  const workspaces = tenants.map((tenant) => {
    const subscription = tenant.subscriptions[0];
    const revenueMinor = monthlyAmount(subscription);
    const dayAverage = (week.get(tenant.id) ?? 0) / 7;
    const today = lastDay.get(tenant.id) ?? 0;
    const costMinor = spent.get(tenant.id) ?? 0;
    return {
      id: tenant.id,
      name: tenant.name,
      slug: tenant.slug,
      status: tenant.status,
      signupSource: tenant.signupSource ?? 'contract',
      plan: subscription?.plan ?? null,
      revenueMinor,
      costMinor,
      marginMinor: revenueMinor - costMinor,
      messages: metric.get(`${tenant.id}|MESSAGES`) ?? 0,
      apiCalls: metric.get(`${tenant.id}|API_CALLS`) ?? 0,
      callMinutes: metric.get(`${tenant.id}|CALL_MINUTES`) ?? 0,
      storageBytes: stored.get(tenant.id) ?? 0,
      // Sudden growth: the last 24 hours against the daily average of the week before.
      anomaly: today >= ANOMALY_FLOOR && today > ANOMALY_FACTOR * dayAverage ? { messagesToday: today, dailyAverage: Math.round(dayAverage) } : null,
    };
  });

  const sum = (key) => workspaces.reduce((total, workspace) => total + workspace[key], 0);
  const top = (key) =>
    [...workspaces]
      .filter((workspace) => workspace[key] > 0)
      .sort((a, b) => b[key] - a[key])
      .slice(0, 5)
      .map((workspace) => ({ id: workspace.id, name: workspace.name, value: workspace[key] }));

  return {
    totals: {
      workspaces: workspaces.length,
      paying: workspaces.filter((workspace) => workspace.revenueMinor > 0).length,
      mrrMinor: sum('revenueMinor'),
      costMinor: sum('costMinor'),
      storageBytes: sum('storageBytes'),
      messages: sum('messages'),
      apiCalls: sum('apiCalls'),
      anomalies: workspaces.filter((workspace) => workspace.anomaly).length,
    },
    plans: plans.map((plan) => ({ id: plan.id, key: plan.key, name: plan.name, subscribers: plan.subscribers, mrrMinor: plan.mrrMinor, isActive: plan.isActive })),
    top: { storageBytes: top('storageBytes'), messages: top('messages'), apiCalls: top('apiCalls'), costMinor: top('costMinor') },
    workspaces: workspaces.sort((a, b) => b.revenueMinor - a.revenueMinor || b.messages - a.messages),
  };
}

/** The platform table as CSV for finance, formula-safe. */
export function platformCsv(overview) {
  const safe = (value) => {
    const text = String(value ?? '');
    const guarded = /^[=+\-@\t\r]/.test(text) ? `'${text}` : text;
    return /[",\n]/.test(guarded) ? `"${guarded.replace(/"/g, '""')}"` : guarded;
  };
  const header = ['Workspace', 'Slug', 'Status', 'Joined via', 'Plan', 'Revenue / month (₹)', 'AI cost, 30 days (₹)', 'Margin (₹)', 'Messages, 30 days', 'API calls, 30 days', 'Call minutes, 30 days', 'Storage (MB)'];
  const rows = overview.workspaces.map((workspace) => [
    workspace.name,
    workspace.slug,
    workspace.status,
    workspace.signupSource,
    workspace.plan?.name ?? '',
    (workspace.revenueMinor / 100).toFixed(2),
    (workspace.costMinor / 100).toFixed(2),
    (workspace.marginMinor / 100).toFixed(2),
    workspace.messages,
    workspace.apiCalls,
    workspace.callMinutes,
    (workspace.storageBytes / 1_048_576).toFixed(1),
  ]);
  return `${[header, ...rows].map((row) => row.map(safe).join(',')).join('\n')}\n`;
}

/** One workspace as staff see it: its overview, every limit with overrides, its storage. */
export async function workspaceUsageForStaff(tenantId) {
  const [overview, limits, storageView] = await Promise.all([
    usageOverview(tenantId),
    workspaceLimitsForStaff(tenantId),
    storageBreakdown(tenantId),
  ]);
  return { overview, limits, storage: storageView };
}

// -----------------------------------------------------------------------------
//  Stored files no record accounts for (found by the 48.3 scan)
// -----------------------------------------------------------------------------

export async function listOrphans({ limit = 200 } = {}) {
  const [rows, total] = await runAsSystem('storage orphans', () =>
    Promise.all([
      prisma.storageOrphan.findMany({ where: { removedAt: null }, orderBy: { bytes: 'desc' }, take: limit }),
      prisma.storageOrphan.aggregate({ where: { removedAt: null }, _sum: { bytes: true }, _count: { _all: true } }),
    ]),
  );
  const tenantIds = [...new Set(rows.map((row) => row.tenantId).filter(Boolean))];
  const tenants = await runAsSystem('orphan workspaces', () => prisma.tenant.findMany({ where: { id: { in: tenantIds } }, select: { id: true, name: true } }));
  const name = new Map(tenants.map((tenant) => [tenant.id, tenant.name]));
  return {
    count: total._count._all,
    bytes: Number(total._sum.bytes ?? 0n),
    items: rows.map((row) => ({
      id: row.id,
      provider: row.provider,
      key: row.key,
      bytes: Number(row.bytes),
      tenantId: row.tenantId,
      tenantName: row.tenantId ? (name.get(row.tenantId) ?? 'Workspace no longer exists') : null,
      firstSeen: row.firstSeen,
      lastSeen: row.lastSeen,
    })),
  };
}

/** Delete one unaccounted file, after staff confirmed it in the console. */
export async function deleteOrphan(id) {
  const row = await runAsSystem('one orphan', () => prisma.storageOrphan.findUnique({ where: { id } }));
  if (!row || row.removedAt) return { id, removed: false };
  // Checked again at delete time: a record may have claimed the file since the scan.
  const claimed = await runAsSystem('is the file claimed now', () =>
    prisma.storageObject.findFirst({ where: { storageKey: row.key, deletedAt: null }, select: { id: true } }),
  );
  if (claimed) {
    await runAsSystem('orphan claimed', () => prisma.storageOrphan.update({ where: { id }, data: { removedAt: new Date() } }));
    return { id, removed: false, reason: 'A record now uses this file.' };
  }
  const driver = storage();
  // Found by a scan of another store (e.g. Cloudinary while this server runs local): not ours to delete here.
  if ((driver.name === 'cloudinary' ? 'cloudinary' : 'local') !== row.provider) {
    return { id, removed: false, reason: `This file is in ${row.provider} storage; delete it from a server using that store.` };
  }
  try {
    await driver.remove(row.key);
  } catch (error) {
    // Only "already gone" counts as removed; any other failure leaves the row for another try.
    if (error?.code !== 'ENOENT' && error?.statusCode !== 404 && error?.status !== 404) {
      log.warn({ err: error, key: row.key }, 'The file could not be removed');
      return { id, removed: false, reason: 'The file could not be removed. Try again later.' };
    }
  }
  await runAsSystem('orphan removed', () => prisma.storageOrphan.update({ where: { id }, data: { removedAt: new Date() } }));
  return { id, removed: true, bytes: Number(row.bytes) };
}
