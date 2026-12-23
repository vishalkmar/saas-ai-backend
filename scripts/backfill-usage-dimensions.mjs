#!/usr/bin/env node
/**
 * One-off (Phase 48.1): give usage rows written before 48.1 their feature,
 * channel, actor, resource and usage month, then rebuild the hourly totals.
 *
 *   node scripts/backfill-usage-dimensions.mjs            # report only
 *   node scripts/backfill-usage-dimensions.mjs --apply    # write, then rebuild
 *
 * Idempotent: only rows without a usage month are touched, so running it
 * twice, or after a partial run, is safe.
 */
import { disconnectDatabase } from '../src/lib/prisma.js';
import { backfillUsageDimensions } from '../src/services/usage-backfill.service.js';
import { rebuildHourlyRollups } from '../src/services/usage-hourly.service.js';

const apply = process.argv.includes('--apply');

try {
  const result = await backfillUsageDimensions({ apply });
  console.log(`${result.total} usage rows without the new dimensions.`);
  for (const row of result.pending) console.log(`  ${row.metric.padEnd(20)} ${(row.channel || '-').padEnd(10)} ${row.rows}`);

  if (!apply) {
    console.log('Report only. Run with --apply to write.');
  } else {
    console.log(`Labelled ${result.labelled ?? 0}, dated ${result.dated ?? 0}.`);
    const rollup = await rebuildHourlyRollups();
    console.log(`Hourly totals rebuilt: ${rollup.buckets} rows in ${rollup.passes} passes, through ${rollup.through?.toISOString() ?? '-'}.`);
  }
} finally {
  await disconnectDatabase();
}
