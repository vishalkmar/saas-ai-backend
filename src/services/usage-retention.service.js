import { createLogger } from '../lib/logger.js';
import { prisma } from '../lib/prisma.js';
import { runAsSystem } from '../lib/tenant-scope.js';

const log = createLogger('usage-retention');

/**
 * How long usage data is kept (Phase 48.18, architecture §4): raw usage and
 * hourly totals 13 months (daily totals stay for good), storage snapshots two
 * years, alarm history one year. API request logs have their own 7-day purge.
 *
 * Deletes run in batches by an indexed column, so a large backlog never holds
 * one long lock. Raw usage is never deleted past what the hourly totals have
 * already counted, even if the totals job stopped running.
 */
const MONTH = 30 * 86_400_000;
export const RETENTION = {
  usageRecordsMonths: 13,
  hourlyRollupsMonths: 13,
  storageSnapshotsMonths: 24,
  alarmEventsMonths: 12,
};
const BATCH = 10_000;
const MAX_BATCHES = 200;

async function inBatches(label, deleteOne) {
  let total = 0;
  for (let batch = 0; batch < MAX_BATCHES; batch += 1) {
    const removed = Number(await runAsSystem(label, deleteOne));
    total += removed;
    if (removed < BATCH) break;
  }
  return total;
}

export async function applyRetention({ now = new Date() } = {}) {
  const before = (months) => new Date(now.getTime() - months * MONTH);
  const cursor = await runAsSystem('hourly cursor', () => prisma.jobCursor.findUnique({ where: { name: 'usage-rollups-hourly' } }));
  const rawCutoff = before(RETENTION.usageRecordsMonths);
  // Not yet counted by the hourly totals → kept, however old.
  const rawLimit = cursor && cursor.position < rawCutoff ? cursor.position : rawCutoff;
  const hourlyCutoff = before(RETENTION.hourlyRollupsMonths);
  const snapshotCutoff = before(RETENTION.storageSnapshotsMonths);
  const alarmCutoff = before(RETENTION.alarmEventsMonths);

  const result = {
    usageRecords: cursor
      ? await inBatches('retention: usage records', () =>
          prisma.$executeRaw`DELETE FROM usage_records WHERE id IN (SELECT id FROM usage_records WHERE recorded_at < ${rawLimit} LIMIT ${BATCH})`,
        )
      : 0,
    hourlyRollups: await inBatches('retention: hourly totals', () =>
      prisma.$executeRaw`DELETE FROM usage_rollups_hourly WHERE ctid IN (SELECT ctid FROM usage_rollups_hourly WHERE bucket_start < ${hourlyCutoff} LIMIT ${BATCH})`,
    ),
    storageSnapshots: await inBatches('retention: storage snapshots', () =>
      prisma.$executeRaw`DELETE FROM storage_snapshots WHERE ctid IN (SELECT ctid FROM storage_snapshots WHERE snapshot_date < ${snapshotCutoff}::date LIMIT ${BATCH})`,
    ),
    alarmEvents: await inBatches('retention: alarm history', () =>
      prisma.$executeRaw`DELETE FROM alarm_events WHERE id IN (SELECT id FROM alarm_events WHERE at < ${alarmCutoff} LIMIT ${BATCH})`,
    ),
  };
  if (Object.values(result).some(Boolean)) log.info(result, 'Old usage data removed');
  return result;
}
