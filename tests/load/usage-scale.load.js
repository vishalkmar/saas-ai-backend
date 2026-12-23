import { performance } from 'node:perf_hooks';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { prisma } from '../../src/lib/prisma.js';
import { runAsSystem } from '../../src/lib/tenant-scope.js';
import { platformOverview } from '../../src/services/platform-usage.service.js';
import { agentsUsage, usageActivity } from '../../src/services/usage-activity.service.js';
import { exploreUsage } from '../../src/services/usage-explorer.service.js';
import { runHourlyRollup } from '../../src/services/usage-hourly.service.js';
import { usageOverview } from '../../src/services/usage-overview.service.js';

/**
 * Scale (Phase 48.18, architecture §6): one workspace with 1M usage events and
 * 999 more with 100 each, spread over 90 days. Checks the hourly rollup of all
 * of them (< 60 s) and every dashboard read for the big workspace (p95 < 300 ms),
 * and prints the query plans the activity log and the charts use.
 *
 * Needs about 2 GB free on the disk Postgres writes to (data + WAL): on
 * 2026-12-24 it filled a nearly full C: drive and Postgres restarted. Set
 * SCALE_EVENTS (e.g. 200000) for a smaller run.
 */
const suffix = String(Date.now()).slice(-9);
const HEAVY_EVENTS = Number(process.env.SCALE_EVENTS ?? 1_000_000);
const LIGHT_TENANTS = 999;
const LIGHT_EVENTS = 100;
const DAY = 86_400_000;
let heavy;
let savedCursor;
const ids = [];

const p95 = (samples) => [...samples].sort((a, b) => a - b)[Math.ceil(samples.length * 0.95) - 1];
async function measure(run, times = 10) {
  const samples = [];
  for (let i = 0; i < times; i += 1) {
    const start = performance.now();
    await run();
    samples.push(performance.now() - start);
  }
  return Math.round(p95(samples));
}

beforeAll(async () => {
  await runAsSystem('scale fixtures', async () => {
    savedCursor = await prisma.jobCursor.findUnique({ where: { name: 'usage-rollups-hourly' } });
    await prisma.tenant.createMany({
      data: Array.from({ length: LIGHT_TENANTS + 1 }, (_, i) => ({ slug: `scale-${suffix}-${i}`, name: `Scale ${i}`, status: 'ACTIVE', contactEmail: `scale-${suffix}-${i}@test.dev` })),
    });
    const rows = await prisma.tenant.findMany({ where: { slug: { startsWith: `scale-${suffix}-` } }, select: { id: true, slug: true } });
    ids.push(...rows.map((row) => row.id));
    heavy = rows.find((row) => row.slug.endsWith('-0')).id;

    const insert = (tenantSql, count) => prisma.$executeRawUnsafe(`
      INSERT INTO usage_records (id, tenant_id, metric, feature, quantity, unit, cost_minor, occurred_at, recorded_at, period_date, period_start, actor_type, channel)
      SELECT gen_random_uuid(), t.id,
             (ARRAY['MESSAGES','TOKENS_IN','TOKENS_OUT','API_CALLS']::"UsageMetric"[])[1 + (g % 4)],
             (ARRAY['CHAT','BOT','API','TRAINING']::"UsageFeature"[])[1 + (g % 4)],
             1 + (g % 50), 'messages', g % 3,
             ts, now(), ts::date, date_trunc('month', ts), 'END_USER', 'widget'
      FROM (${tenantSql}) t, generate_series(1, ${count}) g,
           LATERAL (SELECT now() - (g % 129600) * interval '1 minute' AS ts) x`);
    await insert(`SELECT '${heavy}'::uuid AS id`, HEAVY_EVENTS);
    await insert(`SELECT id FROM tenants WHERE slug LIKE 'scale-${suffix}-%' AND id <> '${heavy}'`, LIGHT_EVENTS);
    // What autovacuum does after a bulk load; without it the planner thinks the table is empty.
    await prisma.$executeRawUnsafe('ANALYZE usage_records');
  });
}, 600_000);

afterAll(async () => {
  await runAsSystem('scale teardown', async () => {
    await prisma.$executeRawUnsafe(`DELETE FROM usage_rollups_hourly WHERE tenant_id IN (SELECT id FROM tenants WHERE slug LIKE 'scale-${suffix}-%')`);
    await prisma.$executeRawUnsafe(`DELETE FROM usage_records WHERE tenant_id IN (SELECT id FROM tenants WHERE slug LIKE 'scale-${suffix}-%')`);
    await prisma.tenant.deleteMany({ where: { id: { in: ids } } });
    if (savedCursor) await prisma.jobCursor.update({ where: { name: savedCursor.name }, data: { position: savedCursor.position } });
    else await prisma.jobCursor.deleteMany({ where: { name: 'usage-rollups-hourly' } });
  });
}, 600_000);

describe('usage at scale', () => {
  it('rolls up 1.1M new events in under 60 s', async () => {
    const start = performance.now();
    // Rows were written a moment ago; look past the settle delay so they count.
    const result = await runHourlyRollup({ now: new Date(Date.now() + 10 * 60_000), budgetMs: 60_000 });
    const seconds = (performance.now() - start) / 1000;
    await runAsSystem('analyze', () => prisma.$executeRawUnsafe('ANALYZE usage_rollups_hourly'));
    console.log(`[scale] hourly rollup of ${HEAVY_EVENTS + LIGHT_TENANTS * LIGHT_EVENTS} events: ${seconds.toFixed(1)} s in ${result.passes} pass(es)`);
    expect(seconds).toBeLessThan(60);
    const counted = await runAsSystem('rolled', () => prisma.usageRollupHourly.aggregate({ where: { tenantId: heavy }, _sum: { events: true } }));
    expect(counted._sum.events).toBe(HEAVY_EVENTS);
  });

  it('serves every dashboard for the 1M-event workspace within p95 300 ms', async () => {
    const to = new Date();
    const from = new Date(to.getTime() - 90 * DAY);
    const budgets = {
      overview: await measure(() => usageOverview(heavy)),
      explorer: await measure(() => exploreUsage(heavy, { metric: 'MESSAGES', groupBy: 'feature', from, to })),
      agents: await measure(() => agentsUsage(heavy)),
      activityFirstPage: await measure(() => usageActivity(heavy, {})),
      activityDeepPage: await measure(async () => {
        let page = await usageActivity(heavy, {});
        for (let i = 0; i < 5; i += 1) page = await usageActivity(heavy, { cursor: page.nextCursor });
      }, 3),
      platformOverview1000: await measure(() => platformOverview(), 5),
    };
    console.log('[scale] p95 ms', budgets);
    const plans = await runAsSystem('plans', async () => ({
      activity: await prisma.$queryRawUnsafe(`EXPLAIN (ANALYZE, BUFFERS) SELECT id, occurred_at FROM usage_records WHERE tenant_id = '${heavy}' ORDER BY occurred_at DESC, id DESC LIMIT 51`),
      monthEdges: await prisma.$queryRawUnsafe(`EXPLAIN (ANALYZE, BUFFERS) SELECT metric::text, SUM(quantity) FROM usage_records WHERE tenant_id = '${heavy}' AND metric::text = ANY(ARRAY['MESSAGES','API_CALLS']) AND recorded_at <= now() + interval '8 minutes' AND ((occurred_at >= now() - interval '20 days' AND occurred_at < date_trunc('hour', now()) - interval '479 hours') OR (occurred_at >= date_trunc('hour', now()) AND occurred_at < now())) GROUP BY 1`),
      monthRecent: await prisma.$queryRawUnsafe(`EXPLAIN (ANALYZE, BUFFERS) SELECT metric::text, SUM(quantity) FROM usage_records WHERE recorded_at > now() + interval '8 minutes' AND tenant_id = '${heavy}' AND metric::text = ANY(ARRAY['MESSAGES','API_CALLS']) AND occurred_at >= now() - interval '20 days' AND occurred_at < now() GROUP BY 1`),
      monthHours: await prisma.$queryRawUnsafe(`EXPLAIN (ANALYZE, BUFFERS) SELECT metric::text, SUM(quantity) FROM usage_rollups_hourly WHERE tenant_id = '${heavy}' AND metric::text = ANY(ARRAY['MESSAGES','API_CALLS']) AND bucket_start >= now() - interval '20 days' AND bucket_start < now() GROUP BY 1`),
      chart: await prisma.$queryRawUnsafe(`EXPLAIN (ANALYZE, BUFFERS) SELECT date_trunc('day', bucket_start), feature, sum(quantity) FROM usage_rollups_hourly WHERE tenant_id = '${heavy}' AND metric = 'MESSAGES' AND bucket_start >= now() - interval '90 days' GROUP BY 1, 2`),
    }));
    for (const [name, rows] of Object.entries(plans)) console.log(`[scale] plan ${name}\n${rows.map((row) => row['QUERY PLAN']).join('\n')}`);

    for (const [name, ms] of Object.entries(budgets)) {
      const limit = name === 'activityDeepPage' ? 6 * 300 : name === 'platformOverview1000' ? 1500 : 300;
      expect(ms, name).toBeLessThan(limit);
    }

  });
});
