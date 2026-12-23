import { ConflictError, NotFoundError, ValidationError } from '../lib/errors.js';
import { checkConnection, listTables, readTable, readTableHead } from '../lib/db-connector.js';
import * as counters from '../lib/counter-store.js';
import { decryptSecret, encryptSecret } from '../lib/field-crypto.js';
import { createLogger } from '../lib/logger.js';
import { checkMongo, listCollections, readCollection } from '../lib/mongo-connector.js';
import { prisma } from '../lib/prisma.js';
import { runAsSystem } from '../lib/tenant-scope.js';
import { DocumentBuilder } from '../parsers/parsed-document.js';
import { recordAudit } from './audit.service.js';
import { queueIngestion } from './ingestion.service.js';
import { releaseSources } from './storage-inventory.service.js';
import { withLimitSlot } from './quota.service.js';

const log = createLogger('knowledge-database');

/**
 * Databases an agent learns from (2026-12-22): the Training Studio's
 * "Databases" tab, run like a cloud console's database service.
 *
 * A workspace connects any number of databases to an agent — PostgreSQL, MySQL
 * or MongoDB, directly or through an SSH tunnel — and the agent learns every
 * table it is allowed to read. Each table becomes one knowledge source whose
 * rows are read in the pipeline's parse stage, exactly as a website's pages
 * are, so status, retries, chunking and search need nothing new.
 *
 * ## Read only, three ways
 *
 * The account is checked and a writable one is flagged; every SQL read runs in
 * a read-only transaction the server enforces; MongoDB is only ever sent
 * reads. The SSH tunnel forwards one port to the database: there is no shell.
 *
 * ## What is never learned or shown
 *
 * Columns whose names say they hold secrets — passwords, hashes, tokens, keys,
 * OTPs, card numbers — are left out of training *and* of "View data".
 */

export const ENGINES = ['postgres', 'mysql', 'mongodb'];
export const INTERVALS = { manual: null, hourly: 3_600_000, every6h: 6 * 3_600_000, daily: 24 * 3_600_000 };
export const LIMITS = { databasesPerAgent: 10, tables: 100, rowLimit: 10_000, cellChars: 500, pageSize: 500 };

const SENSITIVE_TOKENS = new Set(['password', 'passwd', 'pwd', 'secret', 'token', 'salt', 'hash', 'otp', 'pin', 'cvv', 'ssn', 'aadhaar']);
const SENSITIVE_NAMES = /(api_?key|private_?key|access_?key|secret_?key|card_?number|refresh_?token|access_?token|session_?id)/i;

/** Whether a column's name says it holds a secret. */
export function isSensitiveColumn(name) {
  const text = String(name ?? '');
  if (SENSITIVE_NAMES.test(text)) return true;
  const tokens = text
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
  return tokens.some((token) => SENSITIVE_TOKENS.has(token) || /^password/.test(token) || /hash$/.test(token));
}

const nextSync = (interval, from = Date.now()) => (INTERVALS[interval] ? new Date(from + INTERVALS[interval]) : null);
const tableKey = (table) => (table.schema ? `${table.schema}.${table.name}` : table.name);

// =============================================================================
//  Credentials and engines
// =============================================================================

/** What the connectors need, from a stored row or a form. Secrets in clear, never returned. */
function credentialsOf(row) {
  return {
    engine: row.engine,
    host: row.host,
    port: row.port,
    database: row.database,
    user: row.username,
    password: row.password ? decryptSecret(row.password) : '',
    ssl: Boolean(row.ssl),
    sslVerify: row.sslVerify !== false,
    sslCa: row.sslCa || undefined,
    authSource: row.authSource || undefined,
    ...(row.sshHost
      ? {
          sshHost: row.sshHost,
          sshPort: row.sshPort,
          sshUser: row.sshUser,
          sshPassword: row.sshPassword ? decryptSecret(row.sshPassword) : undefined,
          sshPrivateKey: row.sshPrivateKey ? decryptSecret(row.sshPrivateKey) : undefined,
          sshPassphrase: row.sshPassphrase ? decryptSecret(row.sshPassphrase) : undefined,
          sshHostKey: row.sshHostKey || undefined,
        }
      : {}),
  };
}

const engineFor = (engine) =>
  engine === 'mongodb'
    ? { check: checkMongo, list: listCollections, read: readCollection, head: (credentials, table, { limit }) => readCollection(credentials, table, { limit }) }
    : { check: checkConnection, list: listTables, read: readTable, head: readTableHead };

/**
 * Tables that hold the application's own bookkeeping — logs, audit trails,
 * sessions, tokens, queues, caches, migrations — rather than anything a customer
 * would ask about. Offered switched off: learning them costs the embedding
 * quota and fills answers with noise (2026-12-22, a real database: three log
 * tables were half of all passages).
 */
const SYSTEM_TABLE = /(^|_)(logs?|audit|audits|trace|traces|sessions?|tokens?|cache|caches|jobs?|queue|queues|migrations?|failed_jobs|password_resets?|personal_access_tokens|telescope|usage|metrics?|events?|webhooks?|otps?|throttle|activity_log|notifications|oauth)(_|$)/i;

/** Whether a table looks like bookkeeping rather than content. */
export function isSystemTable(name) {
  return SYSTEM_TABLE.test(String(name ?? ''));
}

/** A connection lost or refused for a moment is worth another try; a wrong password is not. */
const PASSING = /ETIMEDOUT|ECONNRESET|ECONNREFUSED|EPIPE|PROTOCOL_CONNECTION_LOST|ER_CON_COUNT_ERROR|Too many connections|Connection lost|timeout expired|socket hang up/i;

async function withRetries(fn, { attempts = 3, waitMs = 5_000 } = {}) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await fn();
    } catch (error) {
      const passing = PASSING.test(`${error?.code ?? ''} ${error?.message ?? ''}`);
      if (!passing || attempt >= attempts) throw error;
      log.warn({ attempt, err: error.message }, 'A database read failed for a moment; trying again');
      await new Promise((done) => {
        setTimeout(done, waitMs * attempt);
      });
    }
  }
}

/**
 * One table of a database read at a time, across every worker: a shared host
 * limits connections per user, and twenty tables at once timed out.
 */
async function oneAtATime(databaseId, fn) {
  const key = `knowledge-database:read:${databaseId}`;
  const until = Date.now() + 15 * 60_000;
  while ((await counters.increment(key, 5 * 60_000)) > 1) {
    if (Date.now() > until) break;
    await new Promise((done) => {
      setTimeout(done, 1_500 + Math.random() * 1_000);
    });
  }
  try {
    return await fn();
  } finally {
    await counters.reset(key);
  }
}

/** A form's values over what is stored: a blank secret keeps the stored one. */
function merged(existing, input) {
  const keep = (field) => (input[field] === undefined || input[field] === '' ? existing?.[field] ?? null : encryptSecret(input[field]));
  const ssh = input.ssh === null ? null : (input.ssh ?? (existing?.sshHost ? undefined : null));
  return {
    engine: input.engine ?? existing.engine,
    host: input.host ?? existing.host,
    port: input.port === undefined ? existing?.port ?? null : input.port || null,
    database: input.database ?? existing.database,
    username: input.username ?? existing.username,
    password: keep('password'),
    ssl: input.ssl ?? existing?.ssl ?? false,
    sslVerify: input.sslVerify ?? existing?.sslVerify ?? true,
    sslCa: input.sslCa === undefined ? (existing?.sslCa ?? null) : input.sslCa?.trim() || null,
    authSource: input.authSource === undefined ? existing?.authSource ?? null : input.authSource || null,
    ...(ssh === null
      ? { sshHost: null, sshPort: null, sshUser: null, sshPassword: null, sshPrivateKey: null, sshPassphrase: null, sshHostKey: null }
      : ssh === undefined
        ? {}
        : {
            sshHost: ssh.host,
            sshPort: ssh.port || 22,
            sshUser: ssh.user,
            sshPassword: ssh.password ? encryptSecret(ssh.password) : (existing?.sshPassword ?? null),
            sshPrivateKey: ssh.privateKey ? encryptSecret(ssh.privateKey) : (existing?.sshPrivateKey ?? null),
            sshPassphrase: ssh.passphrase ? encryptSecret(ssh.passphrase) : (existing?.sshPassphrase ?? null),
            // A different SSH server is a different key.
            sshHostKey: existing?.sshHost === ssh.host ? (existing?.sshHostKey ?? null) : null,
          }),
  };
}

/** Connect and list what can be read. Nothing is stored. */
async function probe(row) {
  const credentials = credentialsOf(row);
  const connector = engineFor(row.engine);
  const check = await connector.check(credentials);
  // The key seen now is the one held to from here on.
  if (check.sshHostKey) credentials.sshHostKey = check.sshHostKey;
  const tables = await connector.list(credentials, { maxTables: LIMITS.tables });
  return {
    check,
    tables: tables.map((table) => ({
      schema: table.schema ?? null,
      name: table.name,
      kind: table.kind,
      rowCount: table.rowCount ?? null,
      columns: table.columns.map((column) => ({ name: column.name, type: column.type, hidden: isSensitiveColumn(column.name) })),
      system: isSystemTable(table.name),
    })),
  };
}

// =============================================================================
//  Reading what is stored
// =============================================================================

async function requireAgent(tenantId, agentId) {
  const agent = await prisma.agent.findFirst({ where: { id: agentId, tenantId, deletedAt: null }, select: { id: true } });
  if (!agent) throw new NotFoundError('Agent');
  return agent;
}

async function requireDatabase(tenantId, id) {
  const row = await prisma.knowledgeDatabase.findFirst({ where: { id, tenantId, deletedAt: null } });
  if (!row) throw new NotFoundError('Database');
  return row;
}

/** Everything a screen may see: connection details without a single secret, and each table's state. */
function present(row, sources = []) {
  const byTable = new Map(sources.map((source) => [source.metadata?.table?.key, source]));
  const tables = (row.tables ?? []).map((table) => {
    const source = byTable.get(tableKey(table));
    return {
      ...table,
      key: tableKey(table),
      learned: source
        ? {
            sourceId: source.id,
            status: source.status,
            statusMessage: source.statusMessage,
            rows: source.metadata?.rowsRead ?? null,
            passages: source.chunkCount,
            syncedAt: source.lastIngestedAt,
          }
        : null,
    };
  });
  const enabled = tables.filter((table) => table.enabled);
  const busy = enabled.some((table) => table.learned && !['INDEXED', 'FAILED'].includes(table.learned.status));
  return {
    id: row.id,
    agentId: row.agentId,
    name: row.name,
    engine: row.engine,
    host: row.host,
    port: row.port,
    database: row.database,
    username: row.username,
    ssl: row.ssl,
    sslVerify: row.sslVerify,
    hasSslCa: Boolean(row.sslCa),
    authSource: row.authSource,
    hasPassword: Boolean(row.password),
    ssh: row.sshHost
      ? { host: row.sshHost, port: row.sshPort, user: row.sshUser, hostKey: row.sshHostKey, usesKey: Boolean(row.sshPrivateKey) }
      : null,
    status: row.status === 'ERROR' ? 'ERROR' : busy ? 'SYNCING' : row.status,
    writable: row.writable,
    serverVersion: row.serverVersion,
    rowLimit: row.rowLimit,
    interval: row.interval,
    nextSyncAt: row.nextSyncAt,
    lastSyncedAt: row.lastSyncedAt,
    lastCheckedAt: row.lastCheckedAt,
    lastError: row.lastError,
    createdAt: row.createdAt,
    tables,
    totals: {
      tables: tables.length,
      enabled: enabled.length,
      learned: enabled.filter((table) => table.learned?.status === 'INDEXED').length,
      failed: enabled.filter((table) => table.learned?.status === 'FAILED').length,
      rowsInDatabase: enabled.reduce((sum, table) => sum + (table.rowCount ?? 0), 0),
      rowsLearned: enabled.reduce((sum, table) => sum + (table.learned?.rows ?? 0), 0),
    },
  };
}

async function sourcesOf(ids) {
  if (ids.length === 0) return [];
  return prisma.dataSource.findMany({
    where: { knowledgeDatabaseId: { in: ids }, deletedAt: null, type: 'DATABASE_TABLE' },
    select: { id: true, knowledgeDatabaseId: true, status: true, statusMessage: true, chunkCount: true, lastIngestedAt: true, metadata: true },
  });
}

export async function listDatabases(tenantId, agentId) {
  await requireAgent(tenantId, agentId);
  const rows = await prisma.knowledgeDatabase.findMany({
    where: { tenantId, agentId, deletedAt: null },
    orderBy: { createdAt: 'asc' },
  });
  const sources = await sourcesOf(rows.map((row) => row.id));
  return rows.map((row) => present(row, sources.filter((source) => source.knowledgeDatabaseId === row.id)));
}

export async function getDatabase(tenantId, id) {
  const row = await requireDatabase(tenantId, id);
  return present(row, await sourcesOf([row.id]));
}

// =============================================================================
//  Connecting, changing, removing
// =============================================================================

/** Try a connection from the form (and, when editing, what is stored). */
export async function testConnection(tenantId, { agentId, databaseId, ...input }) {
  if (agentId) await requireAgent(tenantId, agentId);
  const existing = databaseId ? await requireDatabase(tenantId, databaseId) : null;
  if (!existing && !input.engine) throw new ValidationError([{ path: 'engine', message: 'Choose a database type.' }]);
  return probe({ ...(existing ?? {}), ...merged(existing ?? {}, input) });
}

export async function createDatabase(tenantId, agentId, input, actorId) {
  await requireAgent(tenantId, agentId);
  const held = await prisma.knowledgeDatabase.count({ where: { tenantId, agentId, deletedAt: null } });
  if (held >= LIMITS.databasesPerAgent) {
    throw new ConflictError(`An AI can learn from at most ${LIMITS.databasesPerAgent} databases. Remove one first.`);
  }
  const values = merged({}, input);
  const { check, tables } = await probe(values);
  const chosen = new Set(input.tables ?? tables.filter((table) => !isSystemTable(table.name)).map(tableKey));
  // Phase 48.5: the plan's database limit, held while it is created.
  const row = await withLimitSlot(tenantId, 'knowledge_databases', () => prisma.knowledgeDatabase.create({
    data: {
      ...values,
      tenantId,
      agentId,
      name: input.name?.trim() || `${values.database} on ${values.host}`,
      sshHostKey: check.sshHostKey ?? values.sshHostKey ?? null,
      writable: Boolean(check.writable),
      serverVersion: check.serverVersion ?? null,
      tables: tables.map((table) => ({ ...table, enabled: chosen.has(tableKey(table)) })),
      rowLimit: input.rowLimit ?? 2000,
      interval: input.interval ?? 'daily',
      status: 'CONNECTED',
      lastCheckedAt: new Date(),
      createdById: actorId ?? null,
    },
  }));
  await recordAudit({
    action: 'knowledge_database.connected',
    entityType: 'KnowledgeDatabase',
    entityId: row.id,
    tenantId,
    actor: actorId ? { id: actorId } : undefined,
    after: { engine: row.engine, host: row.host, database: row.database, viaSsh: Boolean(row.sshHost), writable: row.writable },
  });
  return syncDatabase(tenantId, row.id, { refresh: false });
}

export async function updateDatabase(tenantId, id, input) {
  const existing = await requireDatabase(tenantId, id);
  const connectionChanged = ['engine', 'host', 'port', 'database', 'username', 'password', 'ssl', 'sslVerify', 'sslCa', 'authSource', 'ssh'].some(
    (field) => input[field] !== undefined,
  );
  let data = {
    ...(input.name !== undefined ? { name: input.name.trim() || existing.name } : {}),
    ...(input.rowLimit !== undefined ? { rowLimit: input.rowLimit } : {}),
    ...(input.interval !== undefined ? { interval: input.interval, nextSyncAt: nextSync(input.interval) } : {}),
  };
  let tables = existing.tables ?? [];
  if (connectionChanged) {
    const values = merged(existing, input);
    const probed = await probe({ ...existing, ...values });
    const wasOn = new Map(tables.map((table) => [tableKey(table), table.enabled]));
    tables = probed.tables.map((table) => ({ ...table, enabled: wasOn.get(tableKey(table)) ?? true }));
    data = {
      ...data,
      ...values,
      sshHostKey: probed.check.sshHostKey ?? values.sshHostKey ?? null,
      writable: Boolean(probed.check.writable),
      serverVersion: probed.check.serverVersion ?? null,
      status: 'CONNECTED',
      lastError: null,
      lastCheckedAt: new Date(),
    };
  }
  if (input.tables) {
    const chosen = new Set(input.tables);
    tables = tables.map((table) => ({ ...table, enabled: chosen.has(tableKey(table)) }));
  }
  await prisma.knowledgeDatabase.update({ where: { id }, data: { ...data, tables } });
  // What the agent knows follows the new settings at once.
  if (connectionChanged || input.tables || input.rowLimit !== undefined) return syncDatabase(tenantId, id, { refresh: false });
  return getDatabase(tenantId, id);
}

/** Forget a database: its tables' passages go at once. */
export async function deleteDatabase(tenantId, id) {
  const row = await requireDatabase(tenantId, id);
  await runAsSystem('forget a database', async () => {
    const sources = await prisma.dataSource.findMany({ where: { knowledgeDatabaseId: id, deletedAt: null }, select: { id: true } });
    const ids = sources.map((source) => source.id);
    await prisma.$transaction([
      prisma.knowledgeChunk.deleteMany({ where: { dataSourceId: { in: ids } } }),
      prisma.dataSource.updateMany({ where: { id: { in: ids } }, data: { deletedAt: new Date(), chunkCount: 0, statusMessage: 'Database removed.' } }),
      prisma.knowledgeDatabase.update({ where: { id }, data: { deletedAt: new Date(), password: null, sshPassword: null, sshPrivateKey: null, sshPassphrase: null } }),
    ]);
    await releaseSources(ids);
  });
  await recordAudit({ action: 'knowledge_database.removed', entityType: 'KnowledgeDatabase', entityId: id, tenantId, before: { host: row.host, database: row.database } });
  return { id, removed: true };
}

// =============================================================================
//  Syncing: one knowledge source per table
// =============================================================================

/** The table list read again from the database; on failure the database is marked and the error thrown. */
async function refreshTables(stored) {
  try {
    const { check, tables } = await probe(stored);
    const wasOn = new Map((stored.tables ?? []).map((table) => [tableKey(table), table.enabled]));
    return await prisma.knowledgeDatabase.update({
      where: { id: stored.id },
      data: {
        tables: tables.map((table) => ({ ...table, enabled: wasOn.get(tableKey(table)) ?? true })),
        writable: Boolean(check.writable),
        serverVersion: check.serverVersion ?? stored.serverVersion,
        sshHostKey: stored.sshHostKey ?? check.sshHostKey ?? null,
        status: 'CONNECTED',
        lastError: null,
        lastCheckedAt: new Date(),
      },
    });
  } catch (error) {
    await prisma.knowledgeDatabase.update({
      where: { id: stored.id },
      data: { status: 'ERROR', lastError: String(error.message).slice(0, 300), lastCheckedAt: new Date(), nextSyncAt: nextSync(stored.interval) },
    });
    throw error;
  }
}

/**
 * Read the list of tables again (unless just read) and queue every enabled one
 * to be learned. Tables switched off, or gone from the database, are forgotten.
 */
export async function syncDatabase(tenantId, id, { refresh = true } = {}) {
  const stored = await requireDatabase(tenantId, id);
  const row = refresh ? await refreshTables(stored) : stored;
  const enabled = (row.tables ?? []).filter((table) => table.enabled);
  const wanted = new Set(enabled.map(tableKey));
  await runAsSystem('queue the tables of a database', async () => {
    const existing = await prisma.dataSource.findMany({ where: { knowledgeDatabaseId: id, deletedAt: null } });
    const byKey = new Map(existing.map((source) => [source.metadata?.table?.key, source]));

    // Forget what is no longer wanted.
    const gone = existing.filter((source) => !wanted.has(source.metadata?.table?.key)).map((source) => source.id);
    if (gone.length > 0) {
      await prisma.$transaction([
        prisma.knowledgeChunk.deleteMany({ where: { dataSourceId: { in: gone } } }),
        prisma.dataSource.updateMany({ where: { id: { in: gone } }, data: { deletedAt: new Date(), chunkCount: 0 } }),
      ]);
      await releaseSources(gone);
    }

    for (const table of enabled) {
      const key = tableKey(table);
      const data = {
        name: `${row.name} › ${key}`.slice(0, 300),
        status: 'UPLOADED',
        statusMessage: 'Queued for reading.',
        metadata: { table: { key, schema: table.schema, name: table.name, kind: table.kind } },
      };
      const source = byKey.get(key)
        ? await prisma.dataSource.update({ where: { id: byKey.get(key).id }, data })
        : await prisma.dataSource.create({
            data: { ...data, tenantId, agentId: row.agentId, type: 'DATABASE_TABLE', knowledgeDatabaseId: id, storageProvider: null },
          });
      await queueIngestion({ tenantId, agentId: row.agentId, dataSourceId: source.id, metadata: { reason: 'database-sync' } });
    }
    await prisma.knowledgeDatabase.update({ where: { id }, data: { lastSyncedAt: new Date(), nextSyncAt: nextSync(row.interval) } });
  });
  return getDatabase(tenantId, id);
}

/** The scheduler: databases whose next sync has come. One failure does not stop the rest. */
export async function runDueDatabaseSyncs({ limit = 10 } = {}) {
  const due = await runAsSystem('find due database syncs', () =>
    prisma.knowledgeDatabase.findMany({
      where: { deletedAt: null, nextSyncAt: { lte: new Date() } },
      select: { id: true, tenantId: true },
      orderBy: { nextSyncAt: 'asc' },
      take: limit,
    }),
  );
  let synced = 0;
  for (const { id, tenantId } of due) {
    try {
      await runAsSystem('sync a database', () => syncDatabase(tenantId, id));
      synced += 1;
    } catch (error) {
      log.warn({ err: error, databaseId: id }, 'A scheduled database sync failed');
    }
  }
  return { due: due.length, synced };
}

// =============================================================================
//  Viewing data, and the parse stage
// =============================================================================

function findTable(row, key) {
  const table = (row.tables ?? []).find((entry) => tableKey(entry) === key);
  if (!table) throw new NotFoundError('Table');
  return table;
}

/** A cell as short text; secrets never reach this point. */
function cell(value) {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) return value.toISOString();
  if (Buffer.isBuffer(value)) return '(binary)';
  const text = typeof value === 'object' ? JSON.stringify(value) : String(value);
  return text.length > LIMITS.cellChars ? `${text.slice(0, LIMITS.cellChars)}…` : text;
}

function visibleRow(row) {
  return Object.fromEntries(Object.entries(row).filter(([name]) => !isSensitiveColumn(name)).map(([name, value]) => [name, cell(value)]));
}

/** "View data": one page of a table, live and read-only, secrets left out. */
export async function tableRows(tenantId, id, key, { limit = 50, offset = 0 } = {}) {
  const row = await requireDatabase(tenantId, id);
  const table = findTable(row, key);
  const rows = await engineFor(row.engine).read(credentialsOf(row), table, { limit: Math.min(limit, 200), offset });
  const columns = table.columns.filter((column) => !column.hidden).map((column) => column.name);
  return {
    table: { key, schema: table.schema, name: table.name, kind: table.kind, rowCount: table.rowCount },
    columns,
    hiddenColumns: table.columns.filter((column) => column.hidden).map((column) => column.name),
    rows: rows.map(visibleRow),
    offset,
    limit,
  };
}

/** The value that names a row best: an id, a name or a title column. */
function rowLabel(row) {
  const keys = Object.keys(row);
  const pick = (pattern) => keys.find((key) => pattern.test(key) && row[key] !== null && row[key] !== '');
  const name = pick(/^(name|title|full_?name|product_?name|display_?name|email|subject|label)$/i);
  const id = pick(/^(id|_id|uuid|code|sku|number|slug)$/i) ?? keys[0];
  return [name ? row[name] : null, id ? `#${row[id]}` : null].filter(Boolean).join(' ');
}

/**
 * The parse stage for a DATABASE_TABLE source: read up to the row limit, page
 * by page, and write every row as a section of `column: value` lines.
 *
 * @param {object} dataSource
 * @param {(percent: number, note: string) => void} [reportProgress]
 */
export async function readTableDocument(dataSource, reportProgress) {
  const row = await runAsSystem('read a database for parsing', () =>
    prisma.knowledgeDatabase.findFirst({ where: { id: dataSource.knowledgeDatabaseId ?? undefined, deletedAt: null } }),
  );
  if (!row) {
    const error = new Error('This database was removed.');
    error.permanent = true;
    error.expose = true;
    throw error;
  }
  const key = dataSource.metadata?.table?.key;
  const table = findTable(row, key);
  const connector = engineFor(row.engine);
  const credentials = credentialsOf(row);
  const label = table.kind === 'collection' ? 'collection' : table.kind === 'view' ? 'view' : 'table';
  const visible = table.columns.filter((column) => !column.hidden);

  const builder = new DocumentBuilder('DATABASE_TABLE');
  builder.add({ kind: 'heading', level: 1, text: `${row.name}: ${label} ${key}` });
  builder.add({
    kind: 'paragraph',
    text:
      `The ${label} "${key}" in the ${row.engine === 'mongodb' ? 'MongoDB' : row.engine === 'mysql' ? 'MySQL' : 'PostgreSQL'} database "${row.database}" ` +
      `has ${table.rowCount ?? 'an unknown number of'} rows. Its fields: ${visible.map((column) => `${column.name} (${column.type})`).join(', ') || 'none readable'}.`,
  });

  reportProgress?.(10, `Reading ${key}`);
  const records = await oneAtATime(row.id, () =>
    withRetries(() => connector.head(credentials, table, { limit: row.rowLimit })),
  );
  reportProgress?.(60, `Read ${records.length} rows of ${key}`);
  let read = 0;
  for (const record of records) {
    const shown = visibleRow(record);
    builder.add({ kind: 'heading', level: 2, text: `${key} ${rowLabel(shown) || `row ${read + 1}`}`.trim() });
    for (const [name, value] of Object.entries(shown)) {
      if (value === null || value === '') continue;
      builder.add({ kind: 'list_item', text: `${name}: ${value}` });
    }
    read += 1;
  }
  if (read === 0) builder.add({ kind: 'paragraph', text: `The ${label} "${key}" has no rows.` });
  if ((table.rowCount ?? 0) > read) {
    builder.warn(`Read the first ${read} of ${table.rowCount} rows. Raise the row limit to learn more of this ${label}.`);
  }
  if (table.columns.some((column) => column.hidden)) {
    builder.warn(`Left out columns that hold secrets: ${table.columns.filter((column) => column.hidden).map((column) => column.name).join(', ')}.`);
  }
  return builder.withTitle(`${row.name} › ${key}`).withMeta({ rowsRead: read, table: key, database: row.database }).build();
}
