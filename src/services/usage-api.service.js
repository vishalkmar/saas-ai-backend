import { prisma } from '../lib/prisma.js';
import { runAsSystem } from '../lib/tenant-scope.js';
import { monthlyRoom } from './quota.service.js';

/**
 * The API usage page (Phase 48.13): calls this month against the plan, and
 * from the last 7 days of request logs — errors, latency, the busiest minute,
 * calls by day and status, by key, by route, and the latest requests.
 */
export async function apiUsage(tenantId, { now = new Date() } = {}) {
  const since = new Date(now.getTime() - 7 * 86_400_000);
  const room = await monthlyRoom(tenantId, 'api_calls_per_period');

  const [[totals], [peak], daily, byKey, byRoute, recent, keys, monthByKey] = await runAsSystem('API usage', () =>
    Promise.all([
      prisma.$queryRaw`
        SELECT COUNT(*)::int AS calls,
               COUNT(*) FILTER (WHERE status >= 500)::int AS server_errors,
               COUNT(*) FILTER (WHERE status >= 400 AND status < 500)::int AS client_errors,
               COALESCE(percentile_cont(0.95) WITHIN GROUP (ORDER BY duration_ms), 0)::int AS p95
          FROM api_request_logs WHERE tenant_id = ${tenantId}::uuid AND at >= ${utc(since)}::timestamp`,
      prisma.$queryRaw`
        SELECT COALESCE(MAX(n), 0)::int AS per_minute FROM (
          SELECT COUNT(*) AS n FROM api_request_logs
           WHERE tenant_id = ${tenantId}::uuid AND at >= ${utc(since)}::timestamp
           GROUP BY date_trunc('minute', at)) m`,
      prisma.$queryRaw`
        SELECT to_char(date_trunc('day', at), 'YYYY-MM-DD') AS day,
               COUNT(*) FILTER (WHERE status < 400)::int AS ok,
               COUNT(*) FILTER (WHERE status >= 400 AND status < 500)::int AS client,
               COUNT(*) FILTER (WHERE status >= 500)::int AS server
          FROM api_request_logs WHERE tenant_id = ${tenantId}::uuid AND at >= ${utc(since)}::timestamp
         GROUP BY 1 ORDER BY 1`,
      prisma.$queryRaw`
        SELECT api_key_id::text AS "apiKeyId", COUNT(*)::int AS calls,
               COUNT(*) FILTER (WHERE status >= 400)::int AS errors, MAX(at) AS "lastAt"
          FROM api_request_logs WHERE tenant_id = ${tenantId}::uuid AND at >= ${utc(since)}::timestamp
         GROUP BY 1 ORDER BY 2 DESC LIMIT 50`,
      prisma.$queryRaw`
        SELECT method || ' ' || route AS route, COUNT(*)::int AS calls,
               COUNT(*) FILTER (WHERE status >= 400)::int AS errors,
               COALESCE(percentile_cont(0.95) WITHIN GROUP (ORDER BY duration_ms), 0)::int AS p95
          FROM api_request_logs WHERE tenant_id = ${tenantId}::uuid AND at >= ${utc(since)}::timestamp
         GROUP BY 1 ORDER BY 2 DESC LIMIT 20`,
      prisma.apiRequestLog.findMany({ where: { tenantId }, orderBy: { at: 'desc' }, take: 50 }),
      prisma.apiKey.findMany({ where: { tenantId }, select: { id: true, name: true, type: true, revokedAt: true, lastUsedAt: true } }),
      prisma.usageRecord.groupBy({
        by: ['actorId'],
        where: { tenantId, metric: 'API_CALLS', actorType: 'API_KEY', occurredAt: { gte: room.period.start, lt: room.period.end } },
        _sum: { quantity: true },
      }),
    ]),
  );

  const keyName = new Map(keys.map((key) => [key.id, key]));
  const month = new Map(monthByKey.map((row) => [row.actorId, row._sum.quantity ?? 0]));

  return {
    period: room.period,
    month: { used: room.used, limit: { value: room.limit.value, unlimited: room.limit.unlimited, mode: room.limit.mode } },
    week: {
      calls: totals.calls,
      errorRate: totals.calls ? totals.server_errors / totals.calls : 0,
      clientErrors: totals.client_errors,
      serverErrors: totals.server_errors,
      p95Ms: totals.p95,
      peakPerMinute: peak.per_minute,
    },
    daily,
    byKey: keys
      .map((key) => {
        const week = byKey.find((row) => row.apiKeyId === key.id);
        return {
          id: key.id,
          name: key.name,
          type: key.type,
          revoked: Boolean(key.revokedAt),
          callsThisMonth: month.get(key.id) ?? 0,
          callsThisWeek: week?.calls ?? 0,
          errorsThisWeek: week?.errors ?? 0,
          lastUsedAt: week?.lastAt ?? key.lastUsedAt,
        };
      })
      .filter((key) => !key.revoked || key.callsThisMonth || key.callsThisWeek)
      .sort((a, b) => b.callsThisMonth - a.callsThisMonth),
    byRoute,
    recent: recent.map((row) => ({
      at: row.at,
      key: row.apiKeyId ? (keyName.get(row.apiKeyId)?.name ?? 'revoked key') : null,
      method: row.method,
      route: row.route,
      status: row.status,
      durationMs: row.durationMs,
    })),
  };
}

/** UTC text: the column is `timestamp` holding UTC (see usage-hourly.service.js). */
function utc(date) {
  return date.toISOString().replace('T', ' ').replace('Z', '');
}
