import { createLogger } from '../lib/logger.js';
import { meteringContext } from '../lib/metering.js';
import { prisma } from '../lib/prisma.js';
import { runAsSystem } from '../lib/tenant-scope.js';

const log = createLogger('storage-inventory');

/**
 * Every stored byte, explained (Phase 48.2).
 *
 * One `storage_objects` row per (owner, category): the file a customer
 * uploaded, the text learned from it, its search index, a parsed copy, a bot's
 * picture, a call recording, a report. Learned text and the search index are
 * **measured** from the database, not estimated, because that is what the
 * workspace really keeps — and on a website or a database it is most of it.
 *
 * Writers call `trackObject` after storing and `releaseOwner` after deleting.
 * Nothing here throws into the caller: a missed row is found and corrected by
 * the nightly reconcile (48.3), while a failed upload because the inventory
 * hiccupped would be a real harm.
 */

/** @type {Record<string, string>} DataSourceType → ContentClass */
const SOURCE_CLASS = {
  PDF: 'PDF',
  DOCX: 'DOCUMENT',
  XLSX: 'SPREADSHEET',
  CSV: 'SPREADSHEET',
  PPTX: 'PRESENTATION',
  IMAGE: 'IMAGE',
  AUDIO: 'AUDIO',
  VIDEO: 'VIDEO',
  WEBPAGE: 'WEB_PAGE',
  RAW_TEXT: 'TEXT',
  HTML_SNIPPET: 'TEXT',
  RECORD: 'RECORD',
  DATABASE_TABLE: 'DATABASE',
};

/** @param {string} type a `DataSourceType` */
export function contentClassForSource(type) {
  return SOURCE_CLASS[type] ?? 'OTHER';
}

/** @param {string|null|undefined} mime */
export function contentClassForMime(mime) {
  const value = String(mime ?? '').toLowerCase();
  if (value.startsWith('image/')) return 'IMAGE';
  if (value.startsWith('audio/')) return 'AUDIO';
  if (value.startsWith('video/')) return 'VIDEO';
  if (value === 'application/pdf') return 'PDF';
  if (value.includes('json')) return 'JSON';
  if (value.includes('spreadsheet') || value.includes('excel') || value === 'text/csv') return 'SPREADSHEET';
  if (value.includes('presentation') || value.includes('powerpoint')) return 'PRESENTATION';
  if (value.includes('word') || value.includes('document')) return 'DOCUMENT';
  if (value.startsWith('text/')) return 'TEXT';
  return 'OTHER';
}

const CREATORS = new Set(['MEMBER', 'API_KEY', 'END_USER', 'SYSTEM']);

/**
 * Record (or replace) one stored thing.
 *
 * @param {object} object
 * @param {string} object.tenantId
 * @param {string} [object.agentId]
 * @param {string} object.category      a `StorageCategory`
 * @param {string} object.contentClass  a `ContentClass`
 * @param {number|bigint} object.bytes
 * @param {string} object.ownerType
 * @param {string} object.ownerId       a UUID
 * @param {string} [object.name]
 * @param {string} [object.storageKey]
 * @param {string} [object.provider]
 * @param {string} [object.createdByType]
 * @param {string} [object.createdById]
 */
export async function trackObject(object) {
  try {
    const bytes = BigInt(Math.max(0, Math.round(Number(object.bytes) || 0)));
    // Who added it: as said, else the member or API key of the request.
    const context = meteringContext();
    const createdByType = CREATORS.has(object.createdByType)
      ? object.createdByType
      : context.tenantId === object.tenantId && CREATORS.has(context.actorType)
        ? context.actorType
        : 'SYSTEM';
    const createdById =
      object.createdById ?? (createdByType === context.actorType ? (context.actorId ?? null) : null);

    const data = {
      agentId: object.agentId ?? null,
      contentClass: object.contentClass,
      bytes,
      name: object.name ? String(object.name).slice(0, 300) : null,
      storageKey: object.storageKey ?? null,
      provider: object.provider ?? null,
      deletedAt: null,
    };

    return await runAsSystem('track a stored object', () =>
      prisma.storageObject.upsert({
        where: {
          ownerType_ownerId_category: { ownerType: object.ownerType, ownerId: object.ownerId, category: object.category },
        },
        create: {
          ...data,
          tenantId: object.tenantId,
          category: object.category,
          ownerType: object.ownerType,
          ownerId: object.ownerId,
          createdByType,
          createdById,
        },
        // Who first added it stays; what it is and how big it is now changes.
        update: data,
      }),
    );
  } catch (error) {
    log.error({ err: error, ownerType: object.ownerType, category: object.category }, 'Could not track a stored object');
    return null;
  }
}

/**
 * The space an owner's objects took is given back.
 *
 * @param {string} ownerType
 * @param {string|string[]} ownerIds
 * @param {string[]} [categories] only these; all when omitted
 */
export async function releaseOwner(ownerType, ownerIds, categories) {
  const ids = [ownerIds].flat().filter(Boolean);
  if (ids.length === 0) return 0;
  try {
    const { count } = await runAsSystem('release stored objects', () =>
      prisma.storageObject.updateMany({
        where: {
          ownerType,
          ownerId: { in: ids },
          deletedAt: null,
          ...(categories ? { category: { in: categories } } : {}),
        },
        data: { deletedAt: new Date() },
      }),
    );
    return count;
  } catch (error) {
    log.error({ err: error, ownerType }, 'Could not release stored objects');
    return 0;
  }
}

/** Deleted training sources: the file, its parsed copy, text and index. */
export function releaseSources(dataSourceIds) {
  return releaseOwner('data_source', dataSourceIds);
}

/**
 * What a source's learned text and search index really take, measured.
 *
 * Text is the bytes of its passages; the index is the stored size of every
 * vector kept for them, under every embedding version still present.
 *
 * @param {string} dataSourceId
 */
export async function measureLearned(dataSourceId) {
  const [row] = await runAsSystem('measure learned text', () =>
    prisma.$queryRaw`
      SELECT
        (SELECT COALESCE(SUM(octet_length(content)), 0)
           FROM knowledge_chunks WHERE data_source_id = ${dataSourceId}::uuid)::bigint AS text,
        (SELECT COALESCE(SUM(pg_column_size(e.embedding)), 0)
           FROM chunk_embeddings e JOIN knowledge_chunks c ON c.id = e.chunk_id
          WHERE c.data_source_id = ${dataSourceId}::uuid)::bigint AS vectors`,
  );
  return { text: Number(row?.text ?? 0), vectors: Number(row?.vectors ?? 0) };
}

/**
 * Record what learning a source left behind. Called when it reaches INDEXED,
 * and again after every re-learn: the sizes are replaced, never added.
 *
 * @param {{ id: string, tenantId: string, agentId: string, type: string, name?: string }} dataSource
 */
export async function trackLearned(dataSource) {
  try {
    const measured = await measureLearned(dataSource.id);
    const base = {
      tenantId: dataSource.tenantId,
      agentId: dataSource.agentId,
      contentClass: contentClassForSource(dataSource.type),
      ownerType: 'data_source',
      ownerId: dataSource.id,
      name: dataSource.name,
      createdByType: 'SYSTEM',
    };
    await trackObject({ ...base, category: 'LEARNED_TEXT', bytes: measured.text });
    await trackObject({ ...base, category: 'VECTORS', bytes: measured.vectors });
    return measured;
  } catch (error) {
    log.error({ err: error, dataSourceId: dataSource.id }, 'Could not measure learned text');
    return null;
  }
}

/**
 * Bytes a workspace stores now, in total and by category.
 *
 * @param {string} tenantId
 */
export async function storageTotals(tenantId) {
  const rows = await runAsSystem('sum stored objects', () =>
    prisma.storageObject.groupBy({
      by: ['category'],
      where: { tenantId, deletedAt: null },
      _sum: { bytes: true },
      _count: { _all: true },
    }),
  );
  const byCategory = Object.fromEntries(
    rows.map((row) => [row.category, { bytes: Number(row._sum.bytes ?? 0n), objects: row._count._all }]),
  );
  const totalBytes = Object.values(byCategory).reduce((sum, entry) => sum + entry.bytes, 0);
  return { totalBytes, byCategory };
}

/**
 * Fill the inventory from what existed before Phase 48.2. Idempotent: every
 * write is an upsert on (owner, category).
 *
 * Covered: uploaded files (their recorded size), learned text and search index
 * (measured), parsed copies (read back for their size), reports, published bot
 * flows. Bot media and call recordings written earlier are found by the blob
 * listing in 48.3, because nothing in the database records their size.
 *
 * @param {{ apply?: boolean }} [options]
 */
export async function backfillInventory({ apply = false } = {}) {
  const { storage } = await import('../lib/storage.js');
  const sources = await runAsSystem('sources to inventory', () =>
    prisma.dataSource.findMany({
      where: { deletedAt: null },
      select: {
        id: true,
        tenantId: true,
        agentId: true,
        type: true,
        name: true,
        originalFilename: true,
        sizeBytes: true,
        storagePublicId: true,
        storageProvider: true,
        uploadedById: true,
        chunkCount: true,
        metadata: true,
      },
    }),
  );
  const reports = await runAsSystem('reports to inventory', () =>
    prisma.report.findMany({
      where: { fileKey: { not: null }, sizeBytes: { not: null } },
      select: { id: true, tenantId: true, agentId: true, format: true, title: true, fileKey: true, sizeBytes: true, requestedById: true },
    }),
  );
  const bots = await runAsSystem('bots to inventory', () =>
    prisma.bot.findMany({
      where: { deletedAt: null, publishedFlow: { not: null } },
      select: { id: true, tenantId: true, name: true, publishedFlow: true },
    }),
  );

  const plan = {
    files: sources.filter((source) => source.sizeBytes && source.storagePublicId).length,
    learned: sources.filter((source) => source.chunkCount > 0).length,
    parsedCopies: sources.filter((source) => source.metadata?.parsed?.storageKey).length,
    reports: reports.length,
    bots: bots.length,
  };
  if (!apply) return { applied: false, plan };

  for (const source of sources) {
    if (source.sizeBytes && source.storagePublicId) {
      await trackObject({
        tenantId: source.tenantId,
        agentId: source.agentId,
        category: 'TRAINING_FILE',
        contentClass: contentClassForSource(source.type),
        bytes: source.sizeBytes,
        ownerType: 'data_source',
        ownerId: source.id,
        name: source.originalFilename ?? source.name,
        storageKey: source.storagePublicId,
        provider: source.storageProvider,
        ...(source.uploadedById ? { createdByType: 'MEMBER', createdById: source.uploadedById } : { createdByType: 'SYSTEM' }),
      });
    }
    if (source.chunkCount > 0) await trackLearned(source);

    const parsedKey = source.metadata?.parsed?.storageKey;
    if (parsedKey) {
      const bytes = await storage()
        .get(parsedKey)
        .then((buffer) => buffer?.length ?? 0)
        .catch(() => 0);
      if (bytes > 0) {
        await trackObject({
          tenantId: source.tenantId,
          agentId: source.agentId,
          category: 'PARSED_COPY',
          contentClass: 'JSON',
          bytes,
          ownerType: 'data_source',
          ownerId: source.id,
          name: source.name,
          storageKey: parsedKey,
          createdByType: 'SYSTEM',
        });
      }
    }
  }

  for (const report of reports) {
    await trackObject({
      tenantId: report.tenantId,
      agentId: report.agentId ?? undefined,
      category: 'REPORT',
      contentClass: report.format === 'PDF' ? 'PDF' : report.format === 'XLSX' ? 'SPREADSHEET' : 'PRESENTATION',
      bytes: report.sizeBytes,
      ownerType: 'report',
      ownerId: report.id,
      name: report.title,
      storageKey: report.fileKey,
      ...(report.requestedById ? { createdByType: 'MEMBER', createdById: report.requestedById } : { createdByType: 'SYSTEM' }),
    });
  }

  for (const bot of bots) {
    await trackObject({
      tenantId: bot.tenantId,
      category: 'BOT_FLOW',
      contentClass: 'JSON',
      bytes: Buffer.byteLength(JSON.stringify(bot.publishedFlow), 'utf8'),
      ownerType: 'bot',
      ownerId: bot.id,
      name: bot.name,
      createdByType: 'SYSTEM',
    });
  }

  return { applied: true, plan };
}
