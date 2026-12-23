import { readdir, stat } from 'node:fs/promises';
import path from 'node:path';

import { Prisma } from '@prisma/client';

import { listResources } from '../lib/cloudinary.js';
import { createLogger } from '../lib/logger.js';
import { prisma } from '../lib/prisma.js';
import { storage, storageRoot } from '../lib/storage.js';
import { runAsSystem } from '../lib/tenant-scope.js';
import { emitEvent } from './notification.service.js';
import { NO_AGENT } from './usage-hourly.service.js';

const log = createLogger('storage-reconcile');

/**
 * Keeping the storage inventory true (Phase 48.3).
 *
 * Writers record what they store as they store it (48.2). This is the nightly
 * check that they did: every figure is measured again from the tables that own
 * the data, rows whose owner is gone are released, and a workspace whose total
 * moved by more than 1% is reported to staff — because that means a writer
 * somewhere forgot its hook, and the customer's number was wrong until tonight.
 *
 * Everything is set-based SQL, so it is the same few statements for ten
 * workspaces or ten thousand. `tenantId` narrows it to one, for tests and for
 * staff re-checking a single account.
 */

const SOURCE_CLASS_SQL = Prisma.raw(`CASE d.type::text
  WHEN 'PDF' THEN 'PDF' WHEN 'DOCX' THEN 'DOCUMENT' WHEN 'XLSX' THEN 'SPREADSHEET' WHEN 'CSV' THEN 'SPREADSHEET'
  WHEN 'PPTX' THEN 'PRESENTATION' WHEN 'IMAGE' THEN 'IMAGE' WHEN 'AUDIO' THEN 'AUDIO' WHEN 'VIDEO' THEN 'VIDEO'
  WHEN 'WEBPAGE' THEN 'WEB_PAGE' WHEN 'RAW_TEXT' THEN 'TEXT' WHEN 'HTML_SNIPPET' THEN 'TEXT'
  WHEN 'RECORD' THEN 'RECORD' WHEN 'DATABASE_TABLE' THEN 'DATABASE' ELSE 'OTHER' END::"ContentClass"`);

/** A drift worth telling staff about: over 1% of the total and over 1 MB. */
const DRIFT_SHARE = 0.01;
const DRIFT_FLOOR = 1_048_576;

/**
 * @param {{ tenantId?: string|null, now?: Date }} [options]
 */
export async function reconcileStorage({ tenantId = null, now = new Date() } = {}) {
  const only = (column) => (tenantId ? Prisma.sql`AND ${Prisma.raw(column)} = ${tenantId}::uuid` : Prisma.empty);
  const before = await totalsByTenant(tenantId, { excludeConversations: true });

  const steps = {};
  await runAsSystem('reconcile storage', async () => {
    // 1. Owners that are gone give their space back.
    steps.releasedSources = await prisma.$executeRaw`
      UPDATE storage_objects s SET deleted_at = now(), updated_at = now()
       WHERE s.deleted_at IS NULL AND s.owner_type = 'data_source' ${only('s.tenant_id')}
         AND NOT EXISTS (SELECT 1 FROM data_sources d WHERE d.id = s.owner_id AND d.deleted_at IS NULL)`;
    steps.releasedReports = await prisma.$executeRaw`
      UPDATE storage_objects s SET deleted_at = now(), updated_at = now()
       WHERE s.deleted_at IS NULL AND s.owner_type = 'report' ${only('s.tenant_id')}
         AND NOT EXISTS (SELECT 1 FROM reports r WHERE r.id = s.owner_id AND r.file_key IS NOT NULL)`;
    steps.releasedBots = await prisma.$executeRaw`
      UPDATE storage_objects s SET deleted_at = now(), updated_at = now()
       WHERE s.deleted_at IS NULL AND s.owner_type = 'bot' ${only('s.tenant_id')}
         AND NOT EXISTS (SELECT 1 FROM bots b WHERE b.id = s.owner_id AND b.deleted_at IS NULL)`;
    // Learned text and index with no passages left (a source being re-learned from scratch, or emptied).
    steps.releasedLearned = await prisma.$executeRaw`
      UPDATE storage_objects s SET deleted_at = now(), updated_at = now()
       WHERE s.deleted_at IS NULL AND s.category IN ('LEARNED_TEXT', 'VECTORS') ${only('s.tenant_id')}
         AND NOT EXISTS (SELECT 1 FROM knowledge_chunks c WHERE c.data_source_id = s.owner_id)`;

    // 2. Uploaded files, from the size their provider confirmed.
    steps.files = await prisma.$executeRaw`
      INSERT INTO storage_objects (id, tenant_id, agent_id, category, content_class, bytes, owner_type, owner_id,
                                   name, storage_key, provider, created_by_type, created_by_id, created_at, updated_at)
      SELECT gen_random_uuid(), d.tenant_id, d.agent_id, 'TRAINING_FILE', ${SOURCE_CLASS_SQL}, d.size_bytes,
             'data_source', d.id, COALESCE(d.original_filename, d.name), d.storage_public_id, d.storage_provider,
             CASE WHEN d.uploaded_by_id IS NULL THEN 'SYSTEM' ELSE 'MEMBER' END::"UsageActor", d.uploaded_by_id,
             d.created_at, now()
        FROM data_sources d
       WHERE d.deleted_at IS NULL AND d.size_bytes IS NOT NULL AND d.storage_public_id IS NOT NULL ${only('d.tenant_id')}
      ON CONFLICT (owner_type, owner_id, category) DO UPDATE
         SET bytes = EXCLUDED.bytes, deleted_at = NULL, updated_at = now()
       WHERE storage_objects.bytes IS DISTINCT FROM EXCLUDED.bytes OR storage_objects.deleted_at IS NOT NULL`;

    // 3. Learned text, measured.
    steps.learned = await prisma.$executeRaw`
      INSERT INTO storage_objects (id, tenant_id, agent_id, category, content_class, bytes, owner_type, owner_id,
                                   name, created_by_type, created_at, updated_at)
      SELECT gen_random_uuid(), d.tenant_id, d.agent_id, 'LEARNED_TEXT', ${SOURCE_CLASS_SQL}, x.bytes,
             'data_source', d.id, d.name, 'SYSTEM', d.created_at, now()
        FROM data_sources d
        JOIN (SELECT data_source_id, SUM(octet_length(content))::bigint AS bytes
                FROM knowledge_chunks c WHERE true ${only('c.tenant_id')} GROUP BY 1) x ON x.data_source_id = d.id
       WHERE d.deleted_at IS NULL
      ON CONFLICT (owner_type, owner_id, category) DO UPDATE
         SET bytes = EXCLUDED.bytes, deleted_at = NULL, updated_at = now()
       WHERE storage_objects.bytes IS DISTINCT FROM EXCLUDED.bytes OR storage_objects.deleted_at IS NOT NULL`;

    // 4. The search index, measured across every embedding version kept.
    steps.vectors = await prisma.$executeRaw`
      INSERT INTO storage_objects (id, tenant_id, agent_id, category, content_class, bytes, owner_type, owner_id,
                                   name, created_by_type, created_at, updated_at)
      SELECT gen_random_uuid(), d.tenant_id, d.agent_id, 'VECTORS', ${SOURCE_CLASS_SQL}, x.bytes,
             'data_source', d.id, d.name, 'SYSTEM', d.created_at, now()
        FROM data_sources d
        JOIN (SELECT c.data_source_id, SUM(pg_column_size(e.embedding))::bigint AS bytes
                FROM chunk_embeddings e JOIN knowledge_chunks c ON c.id = e.chunk_id
               WHERE true ${only('c.tenant_id')} GROUP BY 1) x ON x.data_source_id = d.id
       WHERE d.deleted_at IS NULL
      ON CONFLICT (owner_type, owner_id, category) DO UPDATE
         SET bytes = EXCLUDED.bytes, deleted_at = NULL, updated_at = now()
       WHERE storage_objects.bytes IS DISTINCT FROM EXCLUDED.bytes OR storage_objects.deleted_at IS NOT NULL`;

    // 5. Conversations: every message an agent's conversations hold.
    steps.conversations = await prisma.$executeRaw`
      INSERT INTO storage_objects (id, tenant_id, agent_id, category, content_class, bytes, owner_type, owner_id,
                                   name, created_by_type, created_at, updated_at)
      SELECT gen_random_uuid(), c.tenant_id, c.agent_id, 'CONVERSATIONS', 'TEXT', SUM(octet_length(m.content))::bigint,
             'agent', c.agent_id, 'Conversations', 'END_USER', MIN(c.created_at), now()
        FROM conversations c JOIN messages m ON m.conversation_id = c.id
       WHERE true ${only('c.tenant_id')}
       GROUP BY c.tenant_id, c.agent_id
      ON CONFLICT (owner_type, owner_id, category) DO UPDATE
         SET bytes = EXCLUDED.bytes, deleted_at = NULL, updated_at = now()
       WHERE storage_objects.bytes IS DISTINCT FROM EXCLUDED.bytes OR storage_objects.deleted_at IS NOT NULL`;
  });

  // 6. What moved. Conversations are measured only here, so they are not drift.
  const after = await totalsByTenant(tenantId, { excludeConversations: true });
  const drifts = [];
  for (const id of new Set([...before.keys(), ...after.keys()])) {
    const was = before.get(id) ?? 0;
    const is = after.get(id) ?? 0;
    const moved = Math.abs(is - was);
    if (moved > DRIFT_FLOOR && moved > Math.max(was, is) * DRIFT_SHARE) drifts.push({ tenantId: id, before: was, after: is });
  }
  for (const drift of drifts) {
    log.warn(drift, 'Storage drifted: a writer is missing its inventory hook');
    await emitEvent(
      'usage.storage_drift',
      { dedupeKey: `storage-drift:${now.toISOString().slice(0, 10)}`, ...drift },
      { tenantId: drift.tenantId },
    ).catch((error) => log.error({ err: error }, 'Could not report storage drift'));
  }

  return { steps, drifts };
}

async function totalsByTenant(tenantId, { excludeConversations }) {
  const rows = await runAsSystem('storage totals by tenant', () =>
    prisma.$queryRaw`
      SELECT tenant_id::text AS id, COALESCE(SUM(bytes), 0)::bigint AS bytes
        FROM storage_objects
       WHERE deleted_at IS NULL
         ${excludeConversations ? Prisma.sql`AND category <> 'CONVERSATIONS'` : Prisma.empty}
         ${tenantId ? Prisma.sql`AND tenant_id = ${tenantId}::uuid` : Prisma.empty}
       GROUP BY 1`,
  );
  return new Map(rows.map((row) => [row.id, Number(row.bytes)]));
}

// =============================================================================
//  Daily snapshots — the "how much, when" chart
// =============================================================================

/**
 * What each workspace stores at the end of `date`, by agent, category and
 * content type. Rewritten in full for the day, so a category emptied since the
 * last run disappears instead of lingering.
 *
 * @param {{ date?: Date, tenantId?: string|null }} [options]
 */
export async function writeStorageSnapshot({ date = new Date(), tenantId = null } = {}) {
  const day = date.toISOString().slice(0, 10);
  const only = tenantId ? Prisma.sql`AND tenant_id = ${tenantId}::uuid` : Prisma.empty;

  return runAsSystem('write storage snapshot', () =>
    prisma.$transaction(async (tx) => {
      await tx.$executeRaw`DELETE FROM storage_snapshots WHERE snapshot_date = ${day}::date ${only}`;
      return tx.$executeRaw`
        INSERT INTO storage_snapshots (snapshot_date, tenant_id, agent_id, category, content_class, bytes, objects, approximate, created_at)
        SELECT ${day}::date, tenant_id, COALESCE(agent_id, ${NO_AGENT}::uuid), category, content_class,
               SUM(bytes)::bigint, COUNT(*)::int, false, now()
          FROM storage_objects
         WHERE deleted_at IS NULL ${only}
         GROUP BY 2, 3, 4, 5`;
    }),
  );
}

/**
 * Days before snapshots existed, rebuilt from when each object was added and
 * removed. Marked `approximate`, because an object's size then is taken as its
 * size now. Never overwrites a real snapshot.
 *
 * @param {{ days?: number, tenantId?: string|null }} [options]
 */
export async function backfillStorageSnapshots({ days = 30, tenantId = null } = {}) {
  const only = tenantId ? Prisma.sql`AND s.tenant_id = ${tenantId}::uuid` : Prisma.empty;
  return runAsSystem('backfill storage snapshots', () =>
    prisma.$executeRaw`
      INSERT INTO storage_snapshots (snapshot_date, tenant_id, agent_id, category, content_class, bytes, objects, approximate, created_at)
      SELECT g::date, s.tenant_id, COALESCE(s.agent_id, ${NO_AGENT}::uuid), s.category, s.content_class,
             SUM(s.bytes)::bigint, COUNT(*)::int, true, now()
        FROM generate_series(current_date - ${days}::int, current_date - 1, interval '1 day') g
        JOIN storage_objects s
          ON s.created_at < g + interval '1 day'
         AND (s.deleted_at IS NULL OR s.deleted_at >= g + interval '1 day')
       WHERE true ${only}
       GROUP BY 1, 2, 3, 4, 5
      ON CONFLICT DO NOTHING`,
  );
}

// =============================================================================
//  Files no record accounts for
// =============================================================================

/** Folders that hold workspace content. Contracts and the site's logo are the platform's own. */
const TENANT_PREFIXES = ['tenants/', 'bot-media/', 'reports/'];
const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const BOT_MEDIA = new RegExp(`^bot-media/(${UUID})/(${UUID})\\.[a-z0-9]+$`, 'i');
const RECORDING = new RegExp(`^tenants/(${UUID})/calls/(${UUID})\\.[a-z0-9]+$`, 'i');
const TENANT_IN_KEY = new RegExp(`^(?:tenants|bot-media|reports)/(${UUID})/`, 'i');

/**
 * Walk the stored files and compare them with the records.
 *
 * Bot media and call recordings stored before the inventory existed are
 * **adopted** (counted for their workspace, from the file's real size).
 * Anything else with no live record is listed in `storage_orphans` for staff
 * to review; nothing is deleted here.
 *
 * @param {{ maxFiles?: number }} [options]
 */
export async function findStorageOrphans({ maxFiles = 200_000 } = {}) {
  const provider = storage().name === 'cloudinary' ? 'cloudinary' : 'local';
  const known = await knownKeys(provider);

  let scanned = 0;
  let adopted = 0;
  const orphans = [];

  for await (const file of listFiles(provider, maxFiles)) {
    scanned += 1;
    const key = normalise(provider, file.key);
    if (known.has(key)) continue;

    const media = file.key.match(BOT_MEDIA);
    const recording = file.key.match(RECORDING);
    if (media || recording) {
      const [, tenantId, ownerId] = media ?? recording;
      const tracked = await adopt({ provider, file, tenantId, ownerId, kind: media ? 'BOT_MEDIA' : 'CALL_RECORDING' });
      if (tracked) {
        adopted += 1;
        continue;
      }
    }
    orphans.push({ key: file.key, bytes: file.bytes, tenantId: file.key.match(TENANT_IN_KEY)?.[1] ?? null });
  }

  const now = new Date();
  await runAsSystem('record storage orphans', async () => {
    // In batches of 500, one statement each: a big bucket can hold many thousands.
    for (let i = 0; i < orphans.length; i += 500) {
      const batch = orphans.slice(i, i + 500);
      await prisma.$executeRaw`
        INSERT INTO storage_orphans (id, provider, key, bytes, tenant_id, first_seen, last_seen)
        SELECT gen_random_uuid(), ${provider}, o.key, o.bytes, o.tenant_id, ${now}, ${now}
          FROM unnest(${batch.map((o) => o.key)}::text[], ${batch.map((o) => String(o.bytes))}::bigint[],
                      ${batch.map((o) => o.tenantId)}::uuid[]) AS o(key, bytes, tenant_id)
        ON CONFLICT (provider, key) DO UPDATE
           SET bytes = EXCLUDED.bytes, last_seen = EXCLUDED.last_seen, removed_at = NULL`;
    }
    // Listed before but not found now: gone, or now accounted for.
    await prisma.storageOrphan.updateMany({
      where: { provider, removedAt: null, lastSeen: { lt: now } },
      data: { removedAt: now },
    });
  });

  return { provider, scanned, adopted, orphans: orphans.length, orphanBytes: orphans.reduce((sum, o) => sum + o.bytes, 0) };
}

async function adopt({ provider, file, tenantId, ownerId, kind }) {
  const tenant = await runAsSystem('check a tenant', () => prisma.tenant.findUnique({ where: { id: tenantId }, select: { id: true } }));
  if (!tenant) return false;
  const extension = file.key.split('.').at(-1)?.toLowerCase();
  await runAsSystem('adopt a stored file', () =>
    prisma.storageObject.upsert({
      where: { ownerType_ownerId_category: { ownerType: kind === 'BOT_MEDIA' ? 'bot_media' : 'call_recording', ownerId, category: kind } },
      create: {
        tenantId,
        category: kind,
        contentClass: kind === 'CALL_RECORDING' ? 'AUDIO' : classForExtension(extension),
        bytes: BigInt(file.bytes),
        ownerType: kind === 'BOT_MEDIA' ? 'bot_media' : 'call_recording',
        ownerId,
        name: path.basename(file.key),
        storageKey: file.key,
        provider,
        createdByType: 'SYSTEM',
      },
      update: { bytes: BigInt(file.bytes), storageKey: file.key, deletedAt: null },
    }),
  );
  return true;
}

function classForExtension(extension) {
  if (['jpg', 'jpeg', 'png', 'gif', 'webp'].includes(extension)) return 'IMAGE';
  if (['mp4', 'mov', 'webm'].includes(extension)) return 'VIDEO';
  if (['mp3', 'ogg', 'amr', 'aac', 'm4a', 'wav'].includes(extension)) return 'AUDIO';
  if (extension === 'pdf') return 'PDF';
  return 'OTHER';
}

/** Every key a live record points at, in the provider's own form. */
async function knownKeys(provider) {
  const rows = await runAsSystem('known storage keys', () =>
    prisma.$queryRaw`
      SELECT storage_key AS key FROM storage_objects WHERE deleted_at IS NULL AND storage_key IS NOT NULL
      UNION SELECT storage_public_id FROM data_sources WHERE deleted_at IS NULL AND storage_public_id IS NOT NULL
      UNION SELECT metadata->'parsed'->>'storageKey' FROM data_sources
             WHERE deleted_at IS NULL AND metadata->'parsed'->>'storageKey' IS NOT NULL
      UNION SELECT file_key FROM reports WHERE file_key IS NOT NULL`,
  );
  return new Set(rows.map((row) => normalise(provider, row.key)));
}

/** Cloudinary drops the extension from its ids; compare like with like. */
function normalise(provider, key) {
  const clean = String(key).replace(/\\/g, '/');
  return provider === 'cloudinary' ? clean.replace(/\.[^./]+$/, '') : clean;
}

async function* listFiles(provider, maxFiles) {
  let count = 0;
  if (provider === 'cloudinary') {
    for (const prefix of TENANT_PREFIXES) {
      for await (const resource of listResources(prefix, { maxItems: maxFiles - count })) {
        yield { key: resource.publicId, bytes: resource.bytes };
        count += 1;
        if (count >= maxFiles) return;
      }
    }
    return;
  }

  for (const prefix of TENANT_PREFIXES) {
    for await (const file of walk(path.join(storageRoot, prefix))) {
      yield { key: path.relative(storageRoot, file.path).split(path.sep).join('/'), bytes: file.bytes };
      count += 1;
      if (count >= maxFiles) return;
    }
  }
}

async function* walk(directory) {
  let entries;
  try {
    entries = await readdir(directory, { withFileTypes: true });
  } catch {
    return; // the folder does not exist yet
  }
  for (const entry of entries) {
    const full = path.join(directory, entry.name);
    if (entry.isDirectory()) yield* walk(full);
    else if (entry.isFile()) yield { path: full, bytes: (await stat(full)).size };
  }
}
