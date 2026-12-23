import { prisma } from '../lib/prisma.js';
import { runAsSystem } from '../lib/tenant-scope.js';
import { usagePeriodFor } from './usage-period.service.js';

/**
 * Give usage rows written before Phase 48.1 the new dimensions (Phase 48.1).
 *
 * The marker is `period_start IS NULL`: every row written since has one, so the
 * backfill is idempotent and a partial run can simply be run again.
 *
 * What old rows can honestly say:
 * - feature: from the metric, and for messages from `meta.channel`. Old token
 *   and embedding rows did not know their feature; tokens are counted as chat
 *   and embeddings as training, which is what nearly all of them were.
 * - channel, API key, data source, report, call: from `meta`, where the old
 *   writers put them.
 * - the usage month: from the tenant's current subscription anchor, or the
 *   calendar month without one.
 *
 * @param {{ apply?: boolean, batch?: number }} [options]
 */
export async function backfillUsageDimensions({ apply = false, batch = 5000 } = {}) {
  const pending = await runAsSystem('count usage rows to backfill', () =>
    prisma.$queryRaw`
      SELECT metric::text AS metric, COALESCE(meta->>'channel', '') AS channel, COUNT(*)::int AS rows
        FROM usage_records
       WHERE period_start IS NULL
       GROUP BY 1, 2
       ORDER BY 1, 2`,
  );
  const total = pending.reduce((sum, row) => sum + row.rows, 0);
  if (!apply || total === 0) return { applied: false, total, pending };

  // 1. Dimensions from the metric and the old `meta`, in one statement.
  const labelled = await runAsSystem('label old usage rows', () =>
    prisma.$executeRaw`
      UPDATE usage_records SET
        channel = COALESCE(channel, NULLIF(meta->>'channel', '')),
        feature = CASE
          WHEN feature <> 'SYSTEM' THEN feature
          WHEN metric = 'MESSAGES' AND meta->>'channel' = 'api' THEN 'API'::"UsageFeature"
          WHEN metric IN ('MESSAGES', 'TOKENS_IN', 'TOKENS_OUT') THEN 'CHAT'::"UsageFeature"
          WHEN metric = 'CALL_MINUTES' THEN 'CALLING'::"UsageFeature"
          WHEN metric IN ('DOCUMENTS_INGESTED', 'EMBEDDINGS') THEN 'TRAINING'::"UsageFeature"
          WHEN metric = 'REPORTS_GENERATED' THEN 'REPORTS'::"UsageFeature"
          ELSE feature
        END,
        actor_type = COALESCE(actor_type, CASE WHEN meta->>'apiKeyId' ~* ${UUID_RE} THEN 'API_KEY'::"UsageActor" END),
        actor_id = COALESCE(actor_id, CASE WHEN meta->>'apiKeyId' ~* ${UUID_RE} THEN (meta->>'apiKeyId')::uuid END),
        resource_type = COALESCE(resource_type, CASE
          WHEN meta->>'dataSourceId' ~* ${UUID_RE} THEN 'data_source'
          WHEN meta->>'reportId' ~* ${UUID_RE} THEN 'report'
          WHEN meta->>'phoneCallId' ~* ${UUID_RE} THEN 'phone_call'
          WHEN conversation_id IS NOT NULL THEN 'conversation'
        END),
        resource_id = COALESCE(resource_id, CASE
          WHEN meta->>'dataSourceId' ~* ${UUID_RE} THEN (meta->>'dataSourceId')::uuid
          WHEN meta->>'reportId' ~* ${UUID_RE} THEN (meta->>'reportId')::uuid
          WHEN meta->>'phoneCallId' ~* ${UUID_RE} THEN (meta->>'phoneCallId')::uuid
          ELSE conversation_id
        END)
      WHERE period_start IS NULL`,
  );

  // 2. The usage month, per tenant, from its subscription anchor.
  const tenants = await runAsSystem('tenants with old usage rows', () =>
    prisma.$queryRaw`SELECT DISTINCT tenant_id::text AS id FROM usage_records WHERE period_start IS NULL`,
  );

  let dated = 0;
  for (const { id: tenantId } of tenants) {
    const subscription = await runAsSystem('read a usage anchor', () =>
      prisma.subscription.findFirst({
        where: { tenantId, status: { in: ['TRIALING', 'ACTIVE', 'PAST_DUE', 'GRACE'] } },
        orderBy: { createdAt: 'desc' },
        select: { currentPeriodStart: true },
      }),
    );
    const anchor = subscription?.currentPeriodStart ?? null;

    for (;;) {
      const rows = await runAsSystem('read old usage rows', () =>
        prisma.usageRecord.findMany({
          where: { tenantId, periodStart: null },
          select: { id: true, occurredAt: true },
          take: batch,
        }),
      );
      if (rows.length === 0) break;

      const ids = rows.map((row) => row.id);
      const starts = rows.map((row) => usagePeriodFor(anchor, row.occurredAt).start.toISOString());
      dated += await runAsSystem('date old usage rows', () =>
        prisma.$executeRaw`
          UPDATE usage_records u
             SET period_start = (d.p::timestamptz AT TIME ZONE 'UTC')
            FROM unnest(${ids}::uuid[], ${starts}::text[]) AS d(id, p)
           WHERE u.id = d.id`,
      );
    }
  }

  return { applied: true, total, labelled, dated, pending };
}

const UUID_RE = '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$';
