#!/usr/bin/env node
/**
 * Phase 48.3: run the nightly storage work now.
 *
 *   node scripts/storage-reconcile.mjs              # re-measure, snapshot today
 *   node scripts/storage-reconcile.mjs --backfill   # also rebuild the last 30 days (approximate)
 *   node scripts/storage-reconcile.mjs --orphans    # also walk stored files for unaccounted ones
 */
import { disconnectDatabase } from '../src/lib/prisma.js';
import {
  backfillStorageSnapshots,
  findStorageOrphans,
  reconcileStorage,
  writeStorageSnapshot,
} from '../src/services/storage-reconcile.service.js';

try {
  if (process.argv.includes('--orphans')) console.log('Orphans:', JSON.stringify(await findStorageOrphans({})));
  console.log('Reconcile:', JSON.stringify(await reconcileStorage({})));
  console.log('Snapshot rows:', await writeStorageSnapshot({}));
  if (process.argv.includes('--backfill')) console.log('Backfilled rows:', await backfillStorageSnapshots({}));
} finally {
  await disconnectDatabase();
}
