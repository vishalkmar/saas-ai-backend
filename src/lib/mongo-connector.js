import { MongoClient } from 'mongodb';

import { DEFAULT_PORTS, certificateAdvice, openTunnel, vettedHost } from './db-connector.js';
import { UpstreamError } from './errors.js';
import { createLogger } from './logger.js';

const log = createLogger('mongo-connector');

/**
 * Reading a customer's MongoDB (2026-12-22), the non-relational side of the
 * Databases tab. Same promises as the SQL connector:
 *
 * - **Read only.** Only `find`, `countDocuments`, `listCollections` and status
 *   commands are ever sent — nothing here can write. Whether the account
 *   *could* write is checked from its own privileges and shown, as for SQL.
 * - **Public hosts only** (or the SSH host, when tunnelled), checked before
 *   connecting; private ones only on a developer's machine.
 * - **Short timeouts, capped reads**, and one connection per operation.
 *
 * @typedef {object} MongoCredentials
 * @property {string} host
 * @property {number} [port]
 * @property {string} database
 * @property {string} [user]
 * @property {string} [password]
 * @property {string} [authSource]
 * @property {boolean} [ssl]
 */

const TIMEOUT_MS = 10_000;
/** Documents sampled to learn a collection's fields. */
const SAMPLE = 25;
/** Actions that mean an account can change data. */
const WRITE_ACTIONS = new Set(['insert', 'update', 'remove', 'dropCollection', 'createCollection', 'dropDatabase', 'createIndex']);

async function withClient(credentials, fn) {
  const tunnel = credentials.sshHost ? await openTunnel(credentials, 'mongodb') : null;
  try {
    // TLS checks the certificate against the name, so it connects by name; without
    // TLS it connects to the address that was checked.
    const host = tunnel ? tunnel.host : credentials.ssl ? credentials.host : await vettedHost(credentials.host, 'host');
    if (credentials.ssl && !tunnel) await vettedHost(credentials.host, 'host');
    const port = tunnel ? tunnel.port : Number(credentials.port) || DEFAULT_PORTS.mongodb;
    const client = new MongoClient(`mongodb://${host.includes(':') ? `[${host}]` : host}:${port}/`, {
      ...(credentials.user
        ? {
            auth: { username: credentials.user, password: credentials.password ?? '' },
            authSource: credentials.authSource || credentials.database,
          }
        : {}),
      tls: Boolean(credentials.ssl),
      ...(credentials.ssl && credentials.sslVerify === false ? { tlsAllowInvalidCertificates: true } : {}),
      ...(credentials.ssl && credentials.sslCa ? { ca: credentials.sslCa } : {}),
      directConnection: true,
      serverSelectionTimeoutMS: TIMEOUT_MS,
      connectTimeoutMS: TIMEOUT_MS,
      socketTimeoutMS: 30_000,
      readPreference: 'secondaryPreferred',
      appName: 'agent-platform-reader',
    });
    try {
      await client.connect();
      const result = await fn(client.db(credentials.database), client);
      return { result, tunnel };
    } finally {
      await client.close().catch(() => {});
    }
  } catch (cause) {
    throw expose(cause);
  } finally {
    tunnel?.close();
  }
}

/** Connect, report the server and whether this account could write. */
export async function checkMongo(credentials) {
  const { result, tunnel } = await withClient(credentials, async (db) => {
    const info = await db.command({ buildInfo: 1 }).catch(() => ({}));
    const status = await db.command({ connectionStatus: 1, showPrivileges: true }).catch(() => null);
    const users = status?.authInfo?.authenticatedUsers ?? [];
    const privileges = status?.authInfo?.authenticatedUserPrivileges ?? [];
    // Nobody signed in, and still connected: the server has no access control,
    // so anyone who reaches it could write.
    const writable =
      users.length === 0 || privileges.some((privilege) => privilege.actions?.some((action) => WRITE_ACTIONS.has(action)));
    return { serverVersion: info.version ? `MongoDB ${info.version}` : 'MongoDB', writable };
  });
  return {
    engine: 'mongodb',
    database: credentials.database,
    ...result,
    ...(tunnel ? { viaSsh: true, sshHostKey: tunnel.hostKey } : { viaSsh: false }),
    checkedAt: new Date().toISOString(),
  };
}

/** Collections and views, the fields their documents use, and how many there are. */
export async function listCollections(credentials, { maxTables = 100 } = {}) {
  const { result } = await withClient(credentials, async (db) => {
    const found = (await db.listCollections({}, { nameOnly: false }).toArray())
      .filter((entry) => !entry.name.startsWith('system.'))
      .slice(0, maxTables);
    const tables = [];
    for (const entry of found) {
      const collection = db.collection(entry.name);
      const sample = await collection.find({}, { limit: SAMPLE, maxTimeMS: 5_000 }).toArray().catch(() => []);
      const types = new Map();
      for (const doc of sample) {
        for (const [key, value] of Object.entries(doc)) if (!types.has(key)) types.set(key, typeOf(value));
      }
      let rowCount = null;
      try {
        rowCount = entry.type === 'view' ? await collection.countDocuments({}, { maxTimeMS: 5_000 }) : await collection.estimatedDocumentCount({ maxTimeMS: 5_000 });
      } catch {
        rowCount = null;
      }
      tables.push({
        schema: null,
        name: entry.name,
        kind: entry.type === 'view' ? 'view' : 'collection',
        columns: [...types].map(([name, type]) => ({ name, type })),
        rowCount,
      });
    }
    return tables.sort((a, b) => a.name.localeCompare(b.name));
  });
  return result;
}

/** One page of documents, oldest `_id` first, as flat rows. */
export async function readCollection(credentials, table, { limit = 50, offset = 0 } = {}) {
  const take = Math.max(1, Math.min(Number(limit) || 50, 10_000));
  const skip = Math.max(0, Number(offset) || 0);
  const { result } = await withClient(credentials, (db) =>
    db
      .collection(table.name)
      .find({}, { sort: { _id: 1 }, skip, limit: take, maxTimeMS: 20_000 })
      .toArray(),
  );
  return result.map(flatten);
}

function typeOf(value) {
  if (value === null || value === undefined) return 'null';
  if (Array.isArray(value)) return 'array';
  if (value instanceof Date) return 'date';
  if (value?._bsontype) return String(value._bsontype).toLowerCase();
  return typeof value;
}

/** A document as a row: ids and dates as text, nested values as compact JSON. */
function flatten(doc) {
  return Object.fromEntries(
    Object.entries(doc).map(([key, value]) => {
      if (value === null || value === undefined) return [key, null];
      if (value instanceof Date) return [key, value.toISOString()];
      if (value?._bsontype === 'ObjectId' || value?._bsontype === 'Decimal128' || value?._bsontype === 'Long') return [key, value.toString()];
      if (typeof value === 'object') return [key, JSON.stringify(value, (k, v) => (v?._bsontype ? String(v) : v))];
      return [key, value];
    }),
  );
}

function expose(cause) {
  if (cause?.expose) return cause;
  const detail = String(cause?.message ?? cause).split('\n')[0].slice(0, 300);
  const error = new UpstreamError('database', cause);
  error.expose = true;
  error.message = certificateAdvice(cause) ?? (/Server selection timed out|ECONNREFUSED|ENOTFOUND/i.test(detail)
    ? `Could not reach MongoDB at that address: ${detail}`
    : detail);
  log.warn({ detail }, 'A customer MongoDB rejected a request');
  return error;
}
