#!/usr/bin/env node
/**
 * One-off (Phase 48.2): fill the storage inventory from data stored before it.
 *
 *   node scripts/backfill-storage-inventory.mjs            # report only
 *   node scripts/backfill-storage-inventory.mjs --apply    # write
 *
 * Idempotent: every write is an upsert on (owner, category).
 */
import { disconnectDatabase } from '../src/lib/prisma.js';
import { backfillInventory } from '../src/services/storage-inventory.service.js';

const apply = process.argv.includes('--apply');

try {
  const result = await backfillInventory({ apply });
  console.log('To inventory:', JSON.stringify(result.plan));
  if (!apply) console.log('Report only. Run with --apply to write.');
  else console.log('Done.');
} finally {
  await disconnectDatabase();
}
