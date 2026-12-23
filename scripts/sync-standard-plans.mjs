#!/usr/bin/env node
/**
 * Phase 48.6: bring Free, Starter and Growth to `src/config/standard-plans.js`.
 *
 *   node scripts/sync-standard-plans.mjs            # report only
 *   node scripts/sync-standard-plans.mjs --apply    # create / update
 *
 * Existing subscribers keep their version; only the limits that differ change.
 */
import { disconnectDatabase } from '../src/lib/prisma.js';
import { syncStandardPlans } from '../src/services/standard-plans.service.js';

const apply = process.argv.includes('--apply');
try {
  for (const row of await syncStandardPlans({ apply })) {
    console.log(`${row.key.padEnd(8)} ${row.action}${row.limits?.length ? `: ${row.limits.join(', ')}` : ''}`);
  }
  if (!apply) console.log('Report only. Run with --apply to write.');
} finally {
  await disconnectDatabase();
}
