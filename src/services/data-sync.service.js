import { createHash } from 'node:crypto';

import { getPath } from '../lib/bot-flow.js';
import * as counters from '../lib/counter-store.js';
import { engineOf, runReadOnly } from '../lib/db-connector.js';
import { ConflictError, InvalidStateError, NotFoundError, ValidationError } from '../lib/errors.js';
import { decryptSecret, encryptSecret } from '../lib/field-crypto.js';
import { createLogger } from '../lib/logger.js';
import { prisma } from '../lib/prisma.js';
import { checkSql, withRowLimit } from '../lib/sql-guard.js';
import { runAsSystem } from '../lib/tenant-scope.js';
import { assertAllowedUrl, guardedFetch, readCapped } from '../lib/url-guard.js';
import { recordAudit } from './audit.service.js';
import { queueIngestion } from './ingestion.service.js';
import { withCredentials } from './integration.service.js';
import { releaseSources } from './storage-inventory.service.js';

const log = createLogger('data-sync');

/**
 * Keeping one agent in step with the customer's own platform (2026-12-11).
 *
 * The problem this solves: a customer's products, articles or listings change
 * every day. Uploading files or registering one Live API per route does not
 * keep up. Three ways in, all ending in the same place — **records**:
 *
 * - **PUSH** — their server calls `PUT /v1/knowledge/records` whenever
 *   something changes (an `afterSave` hook, a cron, a queue consumer).
 * - **URL** — they expose one JSON endpoint (or point at an existing list
 *   endpoint). We fetch it on a schedule and map the fields.
 * - **DATABASE** — a read-only SELECT on their connected database (directly
 *   or through an SSH tunnel), on a schedule.
 *
 * A record is a `DataSource` of type RECORD keyed by (sync, their id). It goes
 * through the normal parse → chunk → embed pipeline, so retrieval, citations
 * and isolation need nothing new. A record whose content has not changed is
 * not re-embedded (content hash), so syncing 10,000 rows hourly costs only
 * what actually changed.
 */

export const SYNC_KINDS = /** @type {const} */ (['PUSH', 'URL', 'DATABASE']);
export const SYNC_INTERVALS = { hourly: 3_600_000, every6h: 6 * 3_600_000, daily: 24 * 3_600_000 };

/** How much one agent may hold in records, and how much one call or run may carry. */
export const LIMITS = {
  recordsPerAgent: 20_000,
  recordsPerPush: 200,
  recordsPerRun: 5_000,
  contentChars: 50_000,
  urlPages: 50,
  responseBytes: 10 * 1024 * 1024,
};

const nextRunFrom = (interval, from = Date.now()) =>
  interval && SYNC_INTERVALS[interval] ? new Date(from + SYNC_INTERVALS[interval]) : null;

// =============================================================================
//  Records
// =============================================================================

/** Only what changes the agent's knowledge goes into the hash. */
function hashOf(record) {
  return createHash('sha256')
    .update(JSON.stringify([record.title ?? '', record.content ?? '', record.url ?? '', record.fields ?? {}]))
    .digest('hex');
}

/**
 * Normalise one incoming record. Values from a URL or a database row arrive in
 * any shape; what is stored is always `{ id, title, content, url, fields }`.
 */
export function normaliseRecord(raw) {
  const id = String(raw?.id ?? '').trim();
  if (!id) throw new ValidationError([{ path: 'id', message: 'Every record needs an id.' }], 'Every record needs an id.');
  if (id.length > 200) throw new ValidationError([{ path: 'id', message: 'A record id is at most 200 characters.' }]);
  const url = raw.url ? String(raw.url).trim() : null;
  if (url && !/^https?:\/\//i.test(url)) {
    throw new ValidationError([{ path: 'url', message: `Record ${id}: url must be http(s).` }]);
  }
  const fields = {};
  for (const [key, value] of Object.entries(raw.fields ?? {}).slice(0, 100)) {
    if (value === null || value === undefined) continue;
    fields[String(key).slice(0, 100)] = typeof value === 'object' ? JSON.stringify(value).slice(0, 2_000) : String(value).slice(0, 2_000);
  }
  const record = {
    id,
    title: raw.title ? String(raw.title).trim().slice(0, 300) : null,
    content: raw.content ? String(raw.content).slice(0, LIMITS.contentChars) : null,
    url,
    fields,
  };
  if (!record.title && !record.content && Object.keys(fields).length === 0) {
    throw new ValidationError([{ path: 'content', message: `Record ${id} has nothing in it.` }]);
  }
  return record;
}

/**
 * Add or update records. Unchanged ones are left alone; changed ones are
 * re-learned (the old passages are replaced when the new ones are written).
 *
 * @returns {Promise<{created: number, updated: number, unchanged: number}>}
 */
export async function upsertRecords({ tenantId, agentId, sync, records, uploadedById = null }) {
  const counts = { created: 0, updated: 0, unchanged: 0 };
  const seen = new Set();

  for (const raw of records) {
    const record = normaliseRecord(raw);
    if (seen.has(record.id)) continue; // the last copy in one batch would win anyway
    seen.add(record.id);

    const contentHash = hashOf(record);
    const name = record.title ?? `Record ${record.id}`;
    const existing = await runAsSystem('find a synced record', () =>
      prisma.dataSource.findUnique({ where: { syncId_externalId: { syncId: sync.id, externalId: record.id } } }),
    );

    if (existing && !existing.deletedAt && existing.contentHash === contentHash && existing.status !== 'FAILED') {
      counts.unchanged += 1;
      continue;
    }

    if (!existing) {
      const held = await runAsSystem('count records', () =>
        prisma.dataSource.count({ where: { tenantId, agentId, type: 'RECORD', deletedAt: null } }),
      );
      if (held >= LIMITS.recordsPerAgent) {
        throw new ConflictError(
          `This AI already holds ${LIMITS.recordsPerAgent.toLocaleString()} records, the most one agent can. Remove some first.`,
        );
      }
    }

    const data = {
      name: name.slice(0, 300),
      status: 'UPLOADED',
      statusMessage: 'Queued for learning.',
      sourceUrl: record.url,
      contentHash,
      deletedAt: null,
      metadata: { record },
    };
    const source = await runAsSystem('write a synced record', () =>
      existing
        ? prisma.dataSource.update({ where: { id: existing.id }, data })
        : prisma.dataSource.create({
            data: {
              ...data,
              tenantId,
              agentId,
              type: 'RECORD',
              syncId: sync.id,
              externalId: record.id,
              storageProvider: null,
              uploadedById,
            },
          }),
    );
    await queueIngestion({ tenantId, agentId, dataSourceId: source.id, metadata: { reason: `sync:${sync.kind}` } });
    if (existing && !existing.deletedAt) counts.updated += 1;
    else counts.created += 1;
  }

  return counts;
}

/** Forget records: their passages go at once, so the agent stops quoting them. */
export async function deleteRecords({ sync, ids }) {
  if (ids.length === 0) return 0;
  return runAsSystem('delete synced records', async () => {
    const rows = await prisma.dataSource.findMany({
      where: { syncId: sync.id, externalId: { in: ids.map(String) }, deletedAt: null },
      select: { id: true },
    });
    if (rows.length === 0) return 0;
    const sourceIds = rows.map((row) => row.id);
    await prisma.$transaction([
      prisma.knowledgeChunk.deleteMany({ where: { dataSourceId: { in: sourceIds } } }),
      prisma.dataSource.updateMany({
        where: { id: { in: sourceIds } },
        data: { deletedAt: new Date(), chunkCount: 0, statusMessage: 'Removed by sync.' },
      }),
    ]);
    await releaseSources(sourceIds);
    return rows.length;
  });
}

/** Records this sync holds that the latest run did not see. */
async function deleteMissing(sync, seenIds) {
  const held = await runAsSystem('list synced ids', () =>
    prisma.dataSource.findMany({ where: { syncId: sync.id, deletedAt: null }, select: { externalId: true } }),
  );
  const gone = held.map((row) => row.externalId).filter((id) => id && !seenIds.has(id));
  return deleteRecords({ sync, ids: gone });
}

// =============================================================================
//  Syncs
// =============================================================================

export async function requireAgent(tenantId, agentId) {
  const agent = await prisma.agent.findFirst({ where: { id: agentId, tenantId, deletedAt: null }, select: { id: true } });
  if (!agent) throw new NotFoundError('Agent');
}

async function requireSync(tenantId, id) {
  const sync = await prisma.dataSync.findFirst({ where: { id, tenantId, deletedAt: null } });
  if (!sync) throw new NotFoundError('Sync');
  return sync;
}

/** The agent's push channel: one per agent, made on first use. */
export async function pushSyncFor(tenantId, agentId) {
  await requireAgent(tenantId, agentId);
  const found = await prisma.dataSync.findFirst({ where: { tenantId, agentId, kind: 'PUSH', deletedAt: null } });
  if (found) return found;
  return prisma.dataSync.create({ data: { tenantId, agentId, kind: 'PUSH', name: 'Push API', config: {} } });
}

function presentSync(sync, recordCount = 0) {
  return {
    id: sync.id,
    agentId: sync.agentId,
    kind: sync.kind,
    name: sync.name,
    status: sync.status,
    interval: sync.interval,
    deleteMissing: sync.deleteMissing,
    // Never the secret itself — only that one is set, and the header it goes in.
    config: { ...sync.config, hasSecret: Boolean(sync.secret) },
    nextRunAt: sync.nextRunAt,
    lastRunAt: sync.lastRunAt,
    lastResult: sync.lastResult,
    recordCount,
    createdAt: sync.createdAt,
  };
}

export async function listSyncs(tenantId, agentId) {
  await requireAgent(tenantId, agentId);
  const syncs = await prisma.dataSync.findMany({
    where: { tenantId, agentId, deletedAt: null },
    orderBy: { createdAt: 'asc' },
  });
  const counts = await prisma.dataSource.groupBy({
    by: ['syncId'],
    where: { tenantId, agentId, type: 'RECORD', deletedAt: null },
    _count: { _all: true },
  });
  const byId = new Map(counts.map((row) => [row.syncId, row._count._all]));
  return syncs.map((sync) => presentSync(sync, byId.get(sync.id) ?? 0));
}

function configFor(kind, input) {
  if (kind === 'URL') {
    const url = assertAllowedUrl(input.url).href;
    return {
      url,
      recordsPath: input.recordsPath || null,
      idField: input.idField || 'id',
      titleField: input.titleField || null,
      contentField: input.contentField || null,
      urlField: input.urlField || null,
      nextField: input.nextField || null,
      headerName: input.headerName || null,
    };
  }
  if (kind === 'DATABASE') {
    return {
      sql: String(input.sql ?? '').trim(),
      idColumn: input.idColumn || 'id',
      titleColumn: input.titleColumn || null,
      contentColumn: input.contentColumn || null,
      urlColumn: input.urlColumn || null,
    };
  }
  throw new ValidationError([{ path: 'kind', message: 'Choose URL or DATABASE.' }]);
}

export async function createSync(tenantId, agentId, input, actorId) {
  await requireAgent(tenantId, agentId);
  const config = configFor(input.kind, input);
  if (input.kind === 'DATABASE') await assertDatabaseSql(tenantId, config.sql);

  const sync = await prisma.dataSync.create({
    data: {
      tenantId,
      agentId,
      kind: input.kind,
      name: input.name,
      config,
      secret: input.kind === 'URL' && input.headerValue ? encryptSecret(input.headerValue) : null,
      interval: input.interval ?? null,
      deleteMissing: Boolean(input.deleteMissing),
      // A scheduled sync runs soon after it is made, then on its cadence.
      nextRunAt: input.interval ? new Date() : null,
    },
  });
  await recordAudit({
    action: 'data_sync.created',
    entityType: 'DataSync',
    entityId: sync.id,
    tenantId,
    after: { kind: sync.kind, name: sync.name, interval: sync.interval },
    actor: actorId ? { id: actorId } : undefined,
  });
  return presentSync(sync);
}

export async function updateSync(tenantId, id, patch) {
  const sync = await requireSync(tenantId, id);
  if (sync.kind === 'PUSH') throw new InvalidStateError('The push channel has nothing to configure.');
  const config = patch.config ? configFor(sync.kind, { ...sync.config, ...patch.config }) : sync.config;
  if (sync.kind === 'DATABASE' && patch.config?.sql) await assertDatabaseSql(tenantId, config.sql);
  const interval = patch.interval !== undefined ? patch.interval : sync.interval;
  const updated = await prisma.dataSync.update({
    where: { id },
    data: {
      ...(patch.name ? { name: patch.name } : {}),
      ...(patch.status ? { status: patch.status } : {}),
      ...(patch.deleteMissing !== undefined ? { deleteMissing: patch.deleteMissing } : {}),
      ...(patch.headerValue !== undefined ? { secret: patch.headerValue ? encryptSecret(patch.headerValue) : null } : {}),
      config,
      interval,
      nextRunAt: interval && (patch.status ?? sync.status) === 'ACTIVE' ? nextRunFrom(interval) : null,
    },
  });
  return presentSync(updated);
}

/** Deleting a sync forgets everything it brought in. */
export async function deleteSync(tenantId, id) {
  const sync = await requireSync(tenantId, id);
  const held = await runAsSystem('list a sync’s records', () =>
    prisma.dataSource.findMany({ where: { syncId: id, deletedAt: null }, select: { externalId: true } }),
  );
  const removed = await deleteRecords({ sync, ids: held.map((row) => row.externalId).filter(Boolean) });
  await prisma.dataSync.update({ where: { id }, data: { deletedAt: new Date(), nextRunAt: null } });
  await recordAudit({ action: 'data_sync.deleted', entityType: 'DataSync', entityId: id, tenantId, after: { removed } });
  return { id, removed };
}

export async function listRecords(tenantId, agentId, { syncId, take = 50, query } = {}) {
  await requireAgent(tenantId, agentId);
  const rows = await prisma.dataSource.findMany({
    where: {
      tenantId,
      agentId,
      type: 'RECORD',
      deletedAt: null,
      ...(syncId ? { syncId } : {}),
      ...(query ? { OR: [{ name: { contains: query, mode: 'insensitive' } }, { externalId: query }] } : {}),
    },
    orderBy: { updatedAt: 'desc' },
    take: Math.min(take, 200),
    select: {
      id: true,
      externalId: true,
      name: true,
      status: true,
      statusMessage: true,
      sourceUrl: true,
      chunkCount: true,
      syncId: true,
      updatedAt: true,
    },
  });
  return rows.map((row) => ({ ...row, url: row.sourceUrl, sourceUrl: undefined }));
}

// =============================================================================
//  Running a URL or DATABASE sync
// =============================================================================

/** Turn one item of somebody's JSON into a record, by the mapping they chose. */
export function itemToRecord(item, map) {
  if (!item || typeof item !== 'object' || Array.isArray(item)) return null;
  const read = (path) => (path ? getPath(item, path) : undefined);
  const id = read(map.idField || 'id');
  if (id === undefined || id === null || id === '') return null;
  const title = read(map.titleField) ?? item.title ?? item.name ?? null;
  const content = read(map.contentField) ?? item.content ?? item.description ?? item.body ?? item.text ?? null;
  const url = read(map.urlField) ?? null;
  const used = new Set([map.idField || 'id', map.titleField, map.contentField, map.urlField].filter(Boolean));
  const fields = {};
  for (const [key, value] of Object.entries(item)) {
    if (used.has(key) || value === null || value === undefined) continue;
    if ((key === 'title' || key === 'name') && !map.titleField) continue;
    if (['content', 'description', 'body', 'text'].includes(key) && !map.contentField) continue;
    fields[key] = value;
  }
  return {
    id: String(id),
    title: title === null ? null : String(title),
    content: content === null ? null : typeof content === 'object' ? JSON.stringify(content) : String(content),
    url: typeof url === 'string' && /^https?:\/\//i.test(url) ? url : null,
    fields,
  };
}

/**
 * Fetch every page of a URL feed. Each request goes through the SSRF guard;
 * a `next` link must stay on the same origin.
 */
export async function fetchUrlRecords(config, headerValue, { maxRecords = LIMITS.recordsPerRun } = {}) {
  const records = [];
  let address = config.url;
  const origin = new URL(config.url).origin;
  for (let page = 0; address && page < LIMITS.urlPages && records.length < maxRecords; page += 1) {
    const { response } = await guardedFetch(address, {
      timeoutMs: 30_000,
      maxBytes: LIMITS.responseBytes,
      headers: {
        accept: 'application/json',
        'user-agent': 'NexatechInnovationAgent-Sync/1.0',
        ...(config.headerName && headerValue ? { [config.headerName]: headerValue } : {}),
      },
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      throw new ValidationError(null, `${new URL(address).host} answered ${response.status}.`);
    }
    let json;
    try {
      json = JSON.parse((await readCapped(response, LIMITS.responseBytes)).toString('utf8'));
    } catch {
      throw new ValidationError(null, 'That address did not return JSON.');
    }
    const items = config.recordsPath ? getPath(json, config.recordsPath) : json;
    const list = Array.isArray(items) ? items : Array.isArray(json?.data) ? json.data : Array.isArray(json?.items) ? json.items : Array.isArray(json?.results) ? json.results : null;
    if (!list) {
      throw new ValidationError(
        null,
        'No list of records was found in the response. Set "records path" to where the list is (for example data.items).',
      );
    }
    for (const item of list) {
      const record = itemToRecord(item, config);
      if (record) records.push(record);
      if (records.length >= maxRecords) break;
    }
    const next = config.nextField ? getPath(json, config.nextField) : null;
    if (typeof next === 'string' && next) {
      const resolved = new URL(next, address);
      address = resolved.origin === origin ? resolved.href : null;
    } else {
      address = null;
    }
  }
  return records;
}

/** The SELECT must pass the same guard the database connector uses for answers. */
async function assertDatabaseSql(tenantId, sql) {
  const integration = await connectedDatabase(tenantId);
  const allowedTables = integration.config?.allowedTables ?? [];
  const engine = engineOf(await withCredentials(integration, async (c) => c));
  const verdict = checkSql(sql, { dialect: engine, allowedTables });
  if (!verdict.allowed) {
    throw new ValidationError([{ path: 'sql', message: verdict.detail }], verdict.detail);
  }
  return { integration, engine, allowedTables };
}

async function connectedDatabase(tenantId) {
  const integration = await prisma.integration.findFirst({
    where: { tenantId, type: 'DATABASE', status: 'CONNECTED', deletedAt: null },
  });
  if (!integration) {
    throw new InvalidStateError('Connect your database first (Integrations → Your own database), then share its tables.');
  }
  return integration;
}

export async function fetchDatabaseRecords(tenantId, config, { maxRecords = LIMITS.recordsPerRun } = {}) {
  const { integration } = await assertDatabaseSql(tenantId, config.sql);
  const result = await withCredentials(integration, (credentials) =>
    runReadOnly(credentials, withRowLimit(config.sql, maxRecords), { maxRows: maxRecords, timeoutMs: 60_000 }),
  );
  const map = {
    idField: config.idColumn,
    titleField: config.titleColumn,
    contentField: config.contentColumn,
    urlField: config.urlColumn,
  };
  return (result.rows ?? []).map((row) => itemToRecord(row, map)).filter(Boolean);
}

/** Look at what a URL sync would bring in, without keeping anything. */
export async function previewUrl(input) {
  const config = configFor('URL', input);
  const records = await fetchUrlRecords({ ...config, nextField: null }, input.headerValue, { maxRecords: 5 });
  return { found: records.length, sample: records.slice(0, 3) };
}

export async function previewDatabase(tenantId, input) {
  const config = configFor('DATABASE', input);
  const records = await fetchDatabaseRecords(tenantId, config, { maxRecords: 5 });
  return { found: records.length, sample: records.slice(0, 3) };
}

/**
 * Run one sync now. One run per sync at a time; a failure is recorded on the
 * sync for the customer to see, not thrown into a scheduler log nobody reads.
 */
export async function runSync(tenantId, id) {
  const sync = await requireSync(tenantId, id);
  if (sync.kind === 'PUSH') throw new InvalidStateError('The push channel is filled by your server, not run from here.');

  const running = await counters.increment(`sync:running:${id}`, 15 * 60_000);
  if (running > 1) throw new ConflictError('This sync is already running.');

  const startedAt = Date.now();
  let result;
  try {
    const records =
      sync.kind === 'URL'
        ? await fetchUrlRecords(sync.config, sync.secret ? decryptSecret(sync.secret) : null)
        : await fetchDatabaseRecords(tenantId, sync.config);
    const counts = await upsertRecords({ tenantId, agentId: sync.agentId, sync, records });
    const removed = sync.deleteMissing ? await deleteMissing(sync, new Set(records.map((r) => r.id))) : 0;
    result = { ok: true, fetched: records.length, ...counts, removed, tookMs: Date.now() - startedAt };
  } catch (error) {
    log.warn({ err: error, syncId: id }, 'A data sync failed');
    result = { ok: false, error: String(error.message ?? 'The sync failed.').slice(0, 500), tookMs: Date.now() - startedAt };
  } finally {
    await counters.reset(`sync:running:${id}`);
  }

  await prisma.dataSync.update({
    where: { id },
    data: { lastRunAt: new Date(), lastResult: result, nextRunAt: sync.status === 'ACTIVE' ? nextRunFrom(sync.interval) : null },
  });
  return result;
}

/** The scheduler's sweep: every sync that is due. */
export async function runDueSyncs({ limit = 10 } = {}) {
  const due = await runAsSystem('find due syncs', () =>
    prisma.dataSync.findMany({
      where: { deletedAt: null, status: 'ACTIVE', interval: { not: null }, nextRunAt: { lte: new Date() } },
      orderBy: { nextRunAt: 'asc' },
      take: limit,
      select: { id: true, tenantId: true },
    }),
  );
  let ran = 0;
  for (const sync of due) {
    try {
      await runAsSystem('run a due sync', () => runSync(sync.tenantId, sync.id));
      ran += 1;
    } catch (error) {
      log.error({ err: error, syncId: sync.id }, 'Could not run a due sync');
    }
  }
  return { due: due.length, ran };
}
