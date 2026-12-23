import { createLogger } from '../lib/logger.js';
import { prisma } from '../lib/prisma.js';
import { runAsSystem } from '../lib/tenant-scope.js';

const log = createLogger('usage-hourly');

/** "No agent" in the rollup key: a unique index treats NULLs as distinct. */
export const NO_AGENT = '00000000-0000-0000-0000-000000000000';

const CURSOR = 'usage-rollups-hourly';
const EPOCH = new Date(0);
/** Rows are read only once they are this old, so a transaction still open is not missed. */
const SETTLE_MS = 2 * 60_000;
/** The most of `recorded_at` one pass reads, so a first run over years of history stays bounded. */
const WINDOW_MS = 7 * 24 * 60 * 60_000;

/**
 * Hourly usage totals (Phase 48.1).
 *
 * Follows `recorded_at`, not `occurred_at`: a call's minutes are written when
 * it ends, a retried job writes late, and either may belong to an hour that
 * was already summed. Every hour a new row lands in is summed again **in
 * full** from the raw rows — delete then insert — so running twice, or
 * overlapping, gives the same totals and never adds to them.
 *
 * One pass at a time: a transaction-scoped advisory lock, so a second server
 * running the same schedule just returns.
 *
 * @param {{ now?: Date, budgetMs?: number }} [options]
 * @returns {Promise<{ locked: boolean, passes: number, buckets: number, through: Date|null }>}
 */
export async function runHourlyRollup({ now = new Date(), budgetMs = 50_000 } = {}) {
  const deadline = Date.now() + budgetMs;
  const until = new Date(now.getTime() - SETTLE_MS);
  let passes = 0;
  let buckets = 0;
  let through = null;

  while (Date.now() < deadline) {
    const pass = await runAsSystem('roll usage up by the hour', () =>
      prisma.$transaction(async (tx) => rollOnce(tx, until), { timeout: 120_000, maxWait: 10_000 }),
    );
    if (pass.locked) return { locked: true, passes, buckets, through };

    passes += 1;
    buckets += pass.buckets;
    through = pass.to;
    if (pass.caughtUp) break;
  }

  if (buckets > 0) log.info({ passes, buckets, through }, 'Rolled usage up by the hour');
  return { locked: false, passes, buckets, through };
}

async function rollOnce(tx, until) {
  const [{ locked }] = await tx.$queryRaw`SELECT pg_try_advisory_xact_lock(hashtext(${CURSOR})) AS locked`;
  if (!locked) return { locked: true };

  const cursor = await tx.jobCursor.findUnique({ where: { name: CURSOR } });
  const from = cursor?.position ?? EPOCH;
  if (from >= until) return { locked: false, buckets: 0, to: from, caughtUp: true };

  // The first pass jumps straight to the oldest row instead of walking empty weeks.
  const start = cursor ? from : await oldestRecordedAt(tx, until);
  const to = new Date(Math.min(until.getTime(), start.getTime() + WINDOW_MS));

  await tx.$executeRaw`
    CREATE TEMP TABLE IF NOT EXISTS usage_touched (tenant_id uuid, bucket timestamp(3)) ON COMMIT DROP`;
  await tx.$executeRaw`
    INSERT INTO usage_touched
    SELECT DISTINCT tenant_id, date_trunc('hour', occurred_at)
      FROM usage_records
     WHERE recorded_at > ${utc(from)}::timestamp AND recorded_at <= ${utc(to)}::timestamp`;
  // Autovacuum never analyzes temp tables: without this the planner guesses a
  // handful of touched hours and nested-loops over a big backlog (48.18).
  await tx.$executeRaw`ANALYZE usage_touched`;

  await tx.$executeRaw`
    DELETE FROM usage_rollups_hourly h
     USING usage_touched t
     WHERE h.tenant_id = t.tenant_id AND h.bucket_start = t.bucket`;

  const buckets = await tx.$executeRaw`
    INSERT INTO usage_rollups_hourly
           (tenant_id, bucket_start, agent_id, metric, feature, quantity, cost_minor, events, updated_at)
    SELECT r.tenant_id,
           t.bucket,
           COALESCE(r.agent_id, ${NO_AGENT}::uuid),
           r.metric,
           r.feature,
           SUM(r.quantity)::bigint,
           SUM(r.cost_minor)::bigint,
           COUNT(*)::int,
           now()
      FROM usage_touched t
      JOIN usage_records r
        -- Equality on the hour, so Postgres can hash-join; a range join here
        -- merged on tenant alone and compared every row with every hour.
        ON r.tenant_id = t.tenant_id
       AND date_trunc('hour', r.occurred_at) = t.bucket
     -- Only the span of hours touched is read, never a tenant's whole history.
     WHERE r.occurred_at >= (SELECT min(bucket) FROM usage_touched)
       AND r.occurred_at < (SELECT max(bucket) FROM usage_touched) + interval '1 hour'
       -- Exactly the rows up to the cursor, so a reader can add the rows after
       -- it from usage_records without counting any twice (48.18).
       AND r.recorded_at <= ${utc(to)}::timestamp
     GROUP BY 1, 2, 3, 4, 5`;

  await tx.jobCursor.upsert({
    where: { name: CURSOR },
    create: { name: CURSOR, position: to },
    update: { position: to },
  });

  return { locked: false, buckets, to, caughtUp: to.getTime() >= until.getTime() };
}

/**
 * A timestamp as UTC text. The columns are `timestamp` holding UTC; a `Date`
 * parameter arrives as `timestamptz` and would be shifted by the session's
 * time zone on comparison, so it is sent as plain text instead.
 */
function utc(date) {
  return date.toISOString().replace('T', ' ').replace('Z', '');
}

async function oldestRecordedAt(tx, until) {
  const [row] = await tx.$queryRaw`SELECT to_char(min(recorded_at), 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS oldest FROM usage_records`;
  // Just before the oldest row, because the window is exclusive at its start.
  return row?.oldest ? new Date(new Date(row.oldest).getTime() - 1) : until;
}

/**
 * Sum every hour again from the beginning: after a backfill changed old rows.
 *
 * @param {{ budgetMs?: number }} [options]
 */
export async function rebuildHourlyRollups({ budgetMs = 10 * 60_000 } = {}) {
  await runAsSystem('reset the hourly rollup', () => prisma.jobCursor.deleteMany({ where: { name: CURSOR } }));
  return runHourlyRollup({ budgetMs });
}

const HOUR = 3_600_000;

/**
 * Totals of some metrics for a window, without summing a month of raw rows
 * (Phase 48.18): whole hours from the hourly totals (exactly the rows written
 * up to the cursor), plus from usage_records the rows written since the cursor
 * and the part-hours at either end. Same answer as summing usage_records, at
 * any size. Before the hourly job has ever run, it sums usage_records.
 *
 * @param {string} tenantId
 * @param {string[]} metrics
 * @param {Date} start
 * @param {Date} end
 * @returns {Promise<Record<string, number>>}
 */
export async function windowTotals(tenantId, metrics, start, end) {
  const cursor = await prisma.jobCursor.findUnique({ where: { name: CURSOR } });
  const hourStart = new Date(Math.ceil(start.getTime() / HOUR) * HOUR);
  const hourEnd = new Date(Math.floor(end.getTime() / HOUR) * HOUR);
  const totals = Object.fromEntries(metrics.map((metric) => [metric, 0]));
  const add = (rows) => {
    for (const row of rows) totals[row.metric] = (totals[row.metric] ?? 0) + Number(row.quantity ?? 0);
  };

  if (!cursor || hourStart >= hourEnd) {
    add(
      await prisma.$queryRaw`
        SELECT metric::text AS metric, SUM(quantity)::bigint AS quantity FROM usage_records
         WHERE tenant_id = ${tenantId}::uuid AND metric::text = ANY(${metrics}::text[])
           AND occurred_at >= ${utc(start)}::timestamp AND occurred_at < ${utc(end)}::timestamp
         GROUP BY 1`,
    );
    return totals;
  }

  const position = utc(cursor.position);
  const [hours, recent, edges] = await Promise.all([
    prisma.$queryRaw`
      SELECT metric::text AS metric, SUM(quantity)::bigint AS quantity FROM usage_rollups_hourly
       WHERE tenant_id = ${tenantId}::uuid AND metric::text = ANY(${metrics}::text[])
         AND bucket_start >= ${utc(hourStart)}::timestamp AND bucket_start < ${utc(hourEnd)}::timestamp
       GROUP BY 1`,
    prisma.$queryRaw`
      SELECT metric::text AS metric, SUM(quantity)::bigint AS quantity FROM usage_records
       WHERE recorded_at > ${position}::timestamp AND tenant_id = ${tenantId}::uuid
         AND metric::text = ANY(${metrics}::text[])
         AND occurred_at >= ${utc(start)}::timestamp AND occurred_at < ${utc(end)}::timestamp
       GROUP BY 1`,
    prisma.$queryRaw`
      SELECT metric::text AS metric, SUM(quantity)::bigint AS quantity FROM usage_records
       WHERE tenant_id = ${tenantId}::uuid AND metric::text = ANY(${metrics}::text[])
         AND recorded_at <= ${position}::timestamp
         AND ((occurred_at >= ${utc(start)}::timestamp AND occurred_at < ${utc(hourStart)}::timestamp)
           OR (occurred_at >= ${utc(hourEnd)}::timestamp AND occurred_at < ${utc(end)}::timestamp))
       GROUP BY 1`,
  ]);
  add(hours);
  add(recent);
  add(edges);
  return totals;
}
