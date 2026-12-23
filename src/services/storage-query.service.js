import { Prisma } from '@prisma/client';

import { prisma } from '../lib/prisma.js';
import { runAsSystem } from '../lib/tenant-scope.js';

/**
 * Reading the storage inventory for dashboards (Phase 48.3; the Storage page in
 * 48.10 is built on these). Every query is bounded by tenant and index, and
 * returns plain numbers — bytes as `number`, which is exact up to 8 PB.
 */

const toNumber = (value) => Number(value ?? 0);

/**
 * Totals by category, content type, agent and person.
 *
 * @param {string} tenantId
 * @param {{ agentId?: string }} [options]
 */
export async function storageBreakdown(tenantId, { agentId } = {}) {
  const where = { tenantId, deletedAt: null, ...(agentId ? { agentId } : {}) };
  const [byCategory, byClass, byAgent, byPerson] = await runAsSystem('storage breakdown', () =>
    Promise.all(
      [['category'], ['contentClass'], ['agentId'], ['createdByType', 'createdById']].map((by) =>
        prisma.storageObject.groupBy({ by, where, _sum: { bytes: true }, _count: { _all: true } }),
      ),
    ),
  );

  const agentIds = byAgent.map((row) => row.agentId).filter(Boolean);
  const memberIds = byPerson.filter((row) => row.createdByType === 'MEMBER' && row.createdById).map((row) => row.createdById);
  const keyIds = byPerson.filter((row) => row.createdByType === 'API_KEY' && row.createdById).map((row) => row.createdById);
  const [agents, members, keys] = await runAsSystem('storage names', () =>
    Promise.all([
      prisma.agent.findMany({ where: { tenantId, id: { in: agentIds } }, select: { id: true, name: true, deletedAt: true } }),
      prisma.tenantUser.findMany({ where: { tenantId, id: { in: memberIds } }, select: { id: true, firstName: true, lastName: true } }),
      prisma.apiKey.findMany({ where: { tenantId, id: { in: keyIds } }, select: { id: true, name: true } }),
    ]),
  );
  const agentName = new Map(agents.map((agent) => [agent.id, agent]));
  const personName = new Map([
    ...members.map((member) => [member.id, `${member.firstName} ${member.lastName}`.trim()]),
    ...keys.map((key) => [key.id, `API key: ${key.name}`]),
  ]);

  const line = (row) => ({ bytes: toNumber(row._sum.bytes), objects: row._count._all });
  const sorted = (list) => list.sort((a, b) => b.bytes - a.bytes);
  const totalBytes = byCategory.reduce((sum, row) => sum + toNumber(row._sum.bytes), 0);

  return {
    totalBytes,
    objects: byCategory.reduce((sum, row) => sum + row._count._all, 0),
    byCategory: sorted(byCategory.map((row) => ({ category: row.category, ...line(row) }))),
    byContentClass: sorted(byClass.map((row) => ({ contentClass: row.contentClass, ...line(row) }))),
    byAgent: sorted(
      byAgent.map((row) => ({
        agentId: row.agentId,
        name: row.agentId ? (agentName.get(row.agentId)?.name ?? 'Deleted agent') : 'Not tied to an agent',
        deleted: Boolean(row.agentId && (agentName.get(row.agentId)?.deletedAt || !agentName.has(row.agentId))),
        ...line(row),
      })),
    ),
    byPerson: sorted(
      byPerson.map((row) => ({
        type: row.createdByType ?? 'SYSTEM',
        id: row.createdById,
        name:
          personName.get(row.createdById) ??
          { SYSTEM: 'Automatic (training, syncs)', END_USER: 'Your customers', MEMBER: 'Former team member', API_KEY: 'Revoked API key' }[
            row.createdByType ?? 'SYSTEM'
          ],
        ...line(row),
      })),
    ),
  };
}

/**
 * Storage at the end of each day, by category: the growth chart.
 *
 * @param {string} tenantId
 * @param {{ days?: number, agentId?: string }} [options]
 */
export async function storageGrowth(tenantId, { days = 30, agentId } = {}) {
  const span = Math.min(Math.max(Math.round(days), 1), 730);
  const rows = await runAsSystem('storage growth', () =>
    prisma.$queryRaw`
      SELECT to_char(snapshot_date, 'YYYY-MM-DD') AS day, category::text AS category,
             SUM(bytes)::bigint AS bytes, bool_or(approximate) AS approximate
        FROM storage_snapshots
       WHERE tenant_id = ${tenantId}::uuid
         AND snapshot_date >= current_date - ${span}::int
         ${agentId ? Prisma.sql`AND agent_id = ${agentId}::uuid` : Prisma.empty}
       GROUP BY 1, 2
       ORDER BY 1`,
  );

  const days_ = new Map();
  for (const row of rows) {
    const entry = days_.get(row.day) ?? { day: row.day, totalBytes: 0, approximate: false, byCategory: {} };
    entry.byCategory[row.category] = toNumber(row.bytes);
    entry.totalBytes += toNumber(row.bytes);
    entry.approximate ||= row.approximate;
    days_.set(row.day, entry);
  }
  return [...days_.values()];
}

/**
 * The biggest things stored, with what owns them and who added them.
 *
 * @param {string} tenantId
 * @param {{ limit?: number, agentId?: string, category?: string }} [options]
 */
export async function largestItems(tenantId, { limit = 20, agentId, category } = {}) {
  const rows = await runAsSystem('largest stored items', () =>
    prisma.storageObject.findMany({
      where: { tenantId, deletedAt: null, ...(agentId ? { agentId } : {}), ...(category ? { category } : {}) },
      orderBy: { bytes: 'desc' },
      take: Math.min(Math.max(limit, 1), 100),
    }),
  );
  return rows.map(present);
}

/**
 * What was added and removed lately, newest first: the storage timeline.
 *
 * @param {string} tenantId
 * @param {{ limit?: number }} [options]
 */
export async function recentStorageChanges(tenantId, { limit = 20 } = {}) {
  const take = Math.min(Math.max(limit, 1), 100);
  const [added, removed] = await runAsSystem('recent storage changes', () =>
    Promise.all([
      prisma.storageObject.findMany({ where: { tenantId }, orderBy: { createdAt: 'desc' }, take }),
      prisma.storageObject.findMany({ where: { tenantId, deletedAt: { not: null } }, orderBy: { deletedAt: 'desc' }, take }),
    ]),
  );
  return [
    ...added.map((row) => ({ change: 'added', at: row.createdAt, ...present(row) })),
    ...removed.map((row) => ({ change: 'removed', at: row.deletedAt, ...present(row) })),
  ]
    .sort((a, b) => b.at - a.at)
    .slice(0, take);
}

function present(row) {
  return {
    id: row.id,
    name: row.name,
    category: row.category,
    contentClass: row.contentClass,
    bytes: toNumber(row.bytes),
    agentId: row.agentId,
    ownerType: row.ownerType,
    ownerId: row.ownerId,
    createdByType: row.createdByType,
    createdById: row.createdById,
    createdAt: row.createdAt,
    deletedAt: row.deletedAt,
  };
}

