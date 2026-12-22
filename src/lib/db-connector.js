import mysql from 'mysql2/promise';
import pg from 'pg';

import { env, isProduction } from '../config/env.js';
import { UpstreamError } from './errors.js';
import { createLogger } from './logger.js';
import { assertPublicHost, tlsName } from './url-guard.js';
import { createHash } from 'node:crypto';
import net from 'node:net';

import ssh2 from 'ssh2';

const { Client: SshClient } = ssh2;

// 2026-12-22: a DATE is a calendar day, not a moment — read as written, or a
// server east of UTC turns 2025-02-11 into the 10th.
pg.types.setTypeParser(1082, (value) => value);

const log = createLogger('db-connector');

/**
 * Talking to a customer's own database (modules 24.02, 24.04 layers 2 and 3).
 *
 * ## Layer 2: the database refuses the write
 *
 * Every query runs inside an explicitly read-only transaction with a statement
 * timeout. Postgres and MySQL both enforce this themselves — an `UPDATE` inside
 * `BEGIN READ ONLY` fails at the server, not in our code — which is what makes
 * it a real layer rather than a second opinion from the same source as the
 * first.
 *
 * The timeout matters as much as the read-only part: a generated query with an
 * accidental cross join will happily consume a customer's production database
 * for as long as it is allowed to.
 *
 * ## Layer 3: checking the user really is read-only
 *
 * A customer is asked to create a read-only account, and `checkConnection`
 * verifies it rather than believing it. Somebody who pastes their application's
 * main credentials should be told, before an agent is pointed at it — not
 * after.
 *
 * The check is done by attempting a write **inside a transaction that is then
 * rolled back**, which is the only way to know for certain. Reading a
 * permissions table tells you what the grants say; it does not tell you what
 * the connection can actually do.
 *
 * ## Connections are per query
 *
 * The same trade as the mailbox: no pool keyed by customer, no reconnect logic,
 * and a process that can restart without dropping anything. A question already
 * costs a retrieval and a model call, so one handshake is not what makes it
 * slow.
 */

/** Each engine's usual port. */
export const DEFAULT_PORTS = { postgres: 5432, mysql: 3306, mongodb: 27017 };

/** Nothing a question needs takes longer than this. */
const STATEMENT_TIMEOUT_MS = 10_000;

/** Long enough for a busy database to answer, short enough to give up on. */
const CONNECT_TIMEOUT_MS = 10_000;

/** A hard cap on what comes back, whatever the query asked for. */
const MAX_ROWS = 500;

/**
 * @typedef {object} DatabaseCredentials
 * @property {'postgres'|'mysql'} engine
 * @property {string} host
 * @property {number} port
 * @property {string} database
 * @property {string} user
 * @property {string} password
 * @property {boolean} [ssl]
 */

/** @returns {'postgres'|'mysql'} */
export function engineOf(credentials) {
  return credentials?.engine === 'mysql' ? 'mysql' : 'postgres';
}

/**
 * Connect, prove the connection is usable, and say whether it can write
 * (module 24.02).
 *
 * @param {DatabaseCredentials} credentials
 */
export async function checkConnection(credentials) {
  const engine = engineOf(credentials);

  return withConnection(credentials, async (connection) => {
    const version = await readScalar(connection, engine, 'SELECT version()');
    const writable = await probeWritable(connection, engine);

    return {
      // 2026-12-11: the SSH host key seen, pinned from now on (see openTunnel).
      ...(connection.__tunnel
        ? { sshHost: credentials.sshHost, sshHostKey: connection.__tunnel.hostKey, viaSsh: true }
        : { viaSsh: false }),
      engine,
      database: credentials.database,
      /** Trimmed: the full string is a paragraph of build flags. */
      serverVersion: String(version ?? '').split(/\s+on\s+|\s*,\s*/)[0].slice(0, 120),
      /*
       * Reported rather than refused. A customer may have good reasons, and
       * telling them is more useful than blocking them — the other two layers
       * still hold. The setup screen shows this prominently.
       */
      writable,
      checkedAt: new Date().toISOString(),
    };
  });
}

/**
 * Everything the agent could be shown (module 24.02).
 *
 * Tables *and* views, because a view is often exactly what a customer wants to
 * share — the safe projection of a table they do not want to expose whole.
 *
 * @param {DatabaseCredentials} credentials
 * @returns {Promise<Array<{ schema: string, name: string, kind: string, columns: Array<object> }>>}
 */
export async function introspect(credentials) {
  const engine = engineOf(credentials);

  return withConnection(credentials, async (connection) => {
    /*
     * Only MySQL's query takes a parameter. Postgres connects to one database
     * and `information_schema` is already scoped to it — passing a parameter to
     * a statement with no placeholder is a bind error, not a no-op.
     */
    const rows = await readRows(
      connection,
      engine,
      INTROSPECTION[engine],
      engine === 'mysql' ? [credentials.database] : [],
    );

    const byTable = new Map();

    for (const raw of rows) {
      // Whatever case the server answers in.
      const row = Object.fromEntries(Object.entries(raw).map(([name, value]) => [name.toLowerCase(), value]));
      if (!row.table_name || !row.column_name) continue;
      const key = `${row.table_schema}.${row.table_name}`;

      if (!byTable.has(key)) {
        byTable.set(key, {
          schema: row.table_schema,
          name: row.table_name,
          kind: String(row.table_type ?? '').toUpperCase().includes('VIEW') ? 'view' : 'table',
          columns: [],
        });
      }

      byTable.get(key).columns.push({
        name: row.column_name,
        type: row.data_type,
        nullable: row.is_nullable === 'YES' || row.is_nullable === true,
      });
    }

    return [...byTable.values()].sort((a, b) => `${a.schema}.${a.name}`.localeCompare(`${b.schema}.${b.name}`));
  });
}

/**
 * Run a query that has already been through `checkSql` (module 24.04).
 *
 * @param {DatabaseCredentials} credentials
 * @param {string} sql
 * @param {{ maxRows?: number, timeoutMs?: number }} [options]
 * @returns {Promise<{ rows: Array<object>, columns: string[], rowCount: number, truncated: boolean, tookMs: number }>}
 */
export async function runReadOnly(credentials, sql, { maxRows = MAX_ROWS, timeoutMs = STATEMENT_TIMEOUT_MS } = {}) {
  const engine = engineOf(credentials);
  const started = Date.now();

  return withConnection(credentials, async (connection) => {
    /*
     * The transaction is opened read-only *and* rolled back afterwards.
     *
     * Read-only is what makes a write fail at the server. The rollback is
     * belt and braces — a transaction left open would hold locks on the
     * customer's database until their own timeout closed it.
     */
    const rows = await inReadOnlyTransaction(connection, engine, timeoutMs, () =>
      readRows(connection, engine, sql),
    );

    const truncated = rows.length > maxRows;
    const capped = truncated ? rows.slice(0, maxRows) : rows;

    return {
      rows: capped,
      columns: capped.length > 0 ? Object.keys(capped[0]) : [],
      rowCount: capped.length,
      truncated,
      tookMs: Date.now() - started,
    };
  });
}

// =============================================================================

const INTROSPECTION = {
  /*
   * `information_schema` rather than the catalogue tables: it is standard, it
   * is readable by an unprivileged user, and it already excludes what that user
   * cannot see — which is the right answer for a read-only account.
   */
  postgres: `
    SELECT c.table_schema, c.table_name, t.table_type, c.column_name, c.data_type, c.is_nullable
    FROM information_schema.columns c
    JOIN information_schema.tables t
      ON t.table_schema = c.table_schema AND t.table_name = c.table_name
    WHERE c.table_schema NOT IN ('pg_catalog', 'information_schema', 'pg_toast')
    ORDER BY c.table_schema, c.table_name, c.ordinal_position
  `,
  /*
   * Aliased on purpose (2026-12-22): MySQL 8 returns information_schema
   * columns in capitals (TABLE_NAME), so an unaliased `table_name` read back
   * as undefined and every table collapsed into one nameless one.
   */
  mysql: `
    SELECT c.table_schema AS table_schema, c.table_name AS table_name, t.table_type AS table_type,
           c.column_name AS column_name, c.data_type AS data_type, c.is_nullable AS is_nullable
    FROM information_schema.columns c
    JOIN information_schema.tables t
      ON t.table_schema = c.table_schema AND t.table_name = c.table_name
    WHERE c.table_schema = ?
    ORDER BY c.table_schema, c.table_name, c.ordinal_position
  `,
};

/**
 * Every table and view with its columns and how many rows it holds
 * (2026-12-22, the Databases tab). Counts are exact within a short timeout,
 * and the planner's estimate for a table too large to count in time.
 *
 * @param {DatabaseCredentials} credentials
 * @returns {Promise<Array<{ schema: string, name: string, kind: string, columns: Array<object>, rowCount: number|null }>>}
 */
export async function listTables(credentials, { maxTables = 100 } = {}) {
  const engine = engineOf(credentials);
  const tables = (await introspect(credentials)).slice(0, maxTables);
  return withConnection(credentials, async (connection) =>
    inReadOnlyTransaction(connection, engine, 5_000, async () => {
      for (const table of tables) {
        try {
          table.rowCount = Number(await readScalar(connection, engine, `SELECT COUNT(*) AS n FROM ${quoteTable(engine, table)}`));
        } catch {
          // Too big to count in time: Postgres aborts the transaction, so start again.
          table.rowCount = null;
          if (engine === 'postgres') {
            await readRows(connection, engine, 'ROLLBACK').catch(() => {});
            await readRows(connection, engine, 'BEGIN READ ONLY').catch(() => {});
            await readRows(connection, engine, 'SET LOCAL statement_timeout = 5000').catch(() => {});
          }
        }
      }
      return tables;
    }),
  );
}

/**
 * One page of a table's rows, in a stable order, read-only (2026-12-22).
 * `table` must come from `listTables` — its name is quoted, never trusted.
 *
 * @param {DatabaseCredentials} credentials
 * @param {{ schema: string, name: string }} table
 * @param {{ limit?: number, offset?: number }} [options]
 */
export async function readTable(credentials, table, { limit = 50, offset = 0, timeoutMs = 20_000 } = {}) {
  const engine = engineOf(credentials);
  const take = Math.max(1, Math.min(Number(limit) || 50, 10_000));
  const skip = Math.max(0, Number(offset) || 0);
  return withConnection(credentials, (connection) =>
    inReadOnlyTransaction(connection, engine, timeoutMs, () =>
      readRows(
        connection,
        engine,
        `SELECT * FROM ${quoteTable(engine, table)} ORDER BY 1 LIMIT ${take} OFFSET ${skip}`,
      ),
    ),
  );
}

/**
 * The first `limit` rows of a table in one statement, on one connection
 * (2026-12-22, for learning a table). No ORDER BY: sorting a large table that
 * has no index on its first column took a shared host past its time limit, and
 * one pass needs no stable paging.
 */
export async function readTableHead(credentials, table, { limit = 2000, timeoutMs = 60_000 } = {}) {
  const engine = engineOf(credentials);
  const take = Math.max(1, Math.min(Number(limit) || 2000, 10_000));
  return withConnection(credentials, (connection) =>
    inReadOnlyTransaction(connection, engine, timeoutMs, () =>
      readRows(connection, engine, `SELECT * FROM ${quoteTable(engine, table)} LIMIT ${take}`),
    ),
  );
}

/** `"schema"."table"` or `` `schema`.`table` ``, with the quote character doubled inside. */
export function quoteTable(engine, { schema, name }) {
  const quote = (part) =>
    engine === 'mysql' ? `\`${String(part).replaceAll('`', '``')}\`` : `"${String(part).replaceAll('"', '""')}"`;
  return schema ? `${quote(schema)}.${quote(name)}` : quote(name);
}

async function withConnection(credentials, fn) {
  const engine = engineOf(credentials);
  let connection;

  try {
    connection = await open(credentials, engine);
  } catch (cause) {
    throw exposeDbError(cause);
  }

  try {
    return await fn(connection);
  } catch (error) {
    throw error.expose ? error : exposeDbError(error);
  } finally {
    await close(connection, engine).catch(() => {});
  }
}

/*
 * Security phase: the customer's host must be on the public internet. Without
 * this a workspace could point "their database" at `localhost:5432` — this
 * platform's own Postgres — or any service inside the hosting network, and use
 * the connector to probe it. The name is resolved and checked once, and the
 * connection goes to that vetted address (the name is kept for TLS), so a
 * second DNS answer cannot swap in a private address.
 */
/**
 * The address to connect to. Public only — unless the deployment is a
 * developer's own machine and says so (`DATABASE_ALLOW_PRIVATE_HOSTS`, refused
 * in production), so a local database can be connected while building.
 */
export async function vettedHost(host, field) {
  if (env.DATABASE_ALLOW_PRIVATE_HOSTS && !isProduction) return String(host ?? '').trim();
  return assertPublicHost(host, field);
}

async function open(credentials, engine) {
  /*
   * 2026-12-11: through an SSH tunnel when one is configured — for a database
   * that is not on the internet at all, only reachable from the customer's own
   * server. Then the *SSH* host is the one that must be public; the database
   * host is resolved by their server ("localhost" there is their database).
   */
  const tunnel = credentials.sshHost ? await openTunnel(credentials, engine) : null;
  try {
    const connection = await openDirect(credentials, engine, tunnel);
    if (tunnel) connection.__tunnel = tunnel;
    return connection;
  } catch (error) {
    tunnel?.close();
    throw error;
  }
}

async function openDirect(credentials, engine, tunnel) {
  const address = tunnel ? tunnel.host : await vettedHost(credentials.host, 'host');
  const port = tunnel ? tunnel.port : Number(credentials.port) || (engine === 'mysql' ? 3306 : 5432);
  /*
   * 2026-12-22: the certificate is checked unless the customer turned that off
   * for a self-signed one; better still, they give its CA and it is checked
   * against that.
   */
  const tls = credentials.ssl
    ? {
        ssl: {
          rejectUnauthorized: credentials.sslVerify !== false,
          servername: tlsName(credentials.host),
          ...(credentials.sslCa ? { ca: credentials.sslCa } : {}),
        },
      }
    : {};
  if (engine === 'mysql') {
    return mysql.createConnection({
      host: address,
      port,
      user: credentials.user,
      password: credentials.password,
      database: credentials.database,
      connectTimeout: CONNECT_TIMEOUT_MS,
      // Off: it is what turns one statement into several, and this product
      // sends exactly one.
      multipleStatements: false,
      dateStrings: ['DATE'],
      ...tls,
    });
  }

  const client = new pg.Client({
    host: address,
    port,
    user: credentials.user,
    password: credentials.password,
    database: credentials.database,
    connectionTimeoutMillis: CONNECT_TIMEOUT_MS,
    ...tls,
  });

  await client.connect();
  return client;
}

async function close(connection, engine) {
  try {
    await (engine === 'mysql' ? connection.end() : connection.end());
  } finally {
    connection.__tunnel?.close();
  }
}

/** `SHA256:…`, the form `ssh-keygen -lf` prints. */
export function hostKeyFingerprint(key) {
  return `SHA256:${createHash('sha256').update(key).digest('base64').replace(/=+$/, '')}`;
}

/**
 * Open an SSH connection and a local, single-use listener on 127.0.0.1 that
 * forwards to the database through it.
 *
 * - The SSH host must resolve to public addresses (SSRF), and the connection
 *   goes to the vetted address.
 * - The server's host key must match the pinned fingerprint; with none pinned
 *   yet (the first check), it is recorded so every later connection is held to
 *   it — a changed key is a refused connection, not a silent trust.
 * - The listener accepts connections only from loopback and closes with the
 *   database connection.
 */
export async function openTunnel(credentials, engine) {
  const sshAddress = await vettedHost(credentials.sshHost, 'sshHost');
  const pinned = credentials.sshHostKey || null;
  let seen = null;

  const ssh = new SshClient();
  try {
    await new Promise((resolve, reject) => {
      ssh.once('ready', resolve);
      ssh.once('error', reject);
      ssh.connect({
        host: sshAddress,
        port: Number(credentials.sshPort) || 22,
        username: credentials.sshUser,
        ...(credentials.sshPrivateKey ? { privateKey: credentials.sshPrivateKey } : {}),
        ...(credentials.sshPassphrase ? { passphrase: credentials.sshPassphrase } : {}),
        ...(credentials.sshPassword ? { password: credentials.sshPassword } : {}),
        readyTimeout: CONNECT_TIMEOUT_MS,
        keepaliveInterval: 0,
        hostVerifier: (key) => {
          seen = hostKeyFingerprint(key);
          return !pinned || pinned === seen;
        },
      });
    });
  } catch (cause) {
    ssh.end();
    if (pinned && seen && seen !== pinned) {
      const error = new Error(
        `The SSH server's host key has changed (it is now ${seen}). If you replaced the server, disconnect and connect again; otherwise somebody may be intercepting the connection.`,
      );
      error.expose = true;
      throw error;
    }
    const error = new Error(`Could not open the SSH tunnel: ${cause.message}`);
    error.expose = true;
    throw error;
  }

  const targetPort = Number(credentials.port) || DEFAULT_PORTS[engine] || 5432;
  const server = net.createServer((socket) => {
    if (!['127.0.0.1', '::ffff:127.0.0.1', '::1'].includes(socket.remoteAddress)) {
      socket.destroy();
      return;
    }
    ssh.forwardOut('127.0.0.1', 0, credentials.host, targetPort, (error, channel) => {
      if (error) {
        socket.destroy(error);
        return;
      }
      socket.pipe(channel).pipe(socket);
      channel.on('error', () => socket.destroy());
      socket.on('error', () => channel.destroy());
    });
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });

  return {
    host: '127.0.0.1',
    port: server.address().port,
    hostKey: seen,
    close() {
      server.close();
      ssh.end();
    },
  };
}

async function readRows(connection, engine, sql, params = []) {
  if (engine === 'mysql') {
    const [rows] = await connection.query(sql, params);
    return Array.isArray(rows) ? rows : [];
  }

  const result = await connection.query(sql, params);
  return result.rows ?? [];
}

async function readScalar(connection, engine, sql) {
  const rows = await readRows(connection, engine, sql);
  const first = rows[0];
  return first ? Object.values(first)[0] : null;
}

/**
 * The read-only transaction (layer 2).
 *
 * Both dialects express it, and both enforce it at the server: an `UPDATE` in
 * here fails with the database's own error rather than ours.
 */
async function inReadOnlyTransaction(connection, engine, timeoutMs, fn) {
  const exec = (sql) => readRows(connection, engine, sql);

  if (engine === 'mysql') {
    // Session-scoped, and this connection is closed straight afterwards.
    await exec(`SET SESSION MAX_EXECUTION_TIME = ${Number(timeoutMs)}`);
    await exec('START TRANSACTION READ ONLY');
  } else {
    await exec(`SET LOCAL statement_timeout = ${Number(timeoutMs)}`).catch(() => {});
    await exec('BEGIN READ ONLY');
    // `SET LOCAL` only takes effect inside a transaction, so it is set again
    // now that one is open. The attempt above covers servers that allow it.
    await exec(`SET LOCAL statement_timeout = ${Number(timeoutMs)}`);
  }

  try {
    return await fn();
  } finally {
    // Always rolled back: nothing in here should ever be committed, and an open
    // transaction holds locks on somebody's production database.
    await exec('ROLLBACK').catch(() => {});
  }
}

/**
 * Find out whether this account can modify data (layer 3).
 *
 * ## Asked, not attempted
 *
 * The obvious probe is to try a write and roll it back. Two reasons not to.
 *
 * A temporary table is not a real test: `TEMP` on a database is granted to
 * `PUBLIC` by default, so a properly restricted read-only account creates one
 * happily and the probe reports "writable" for everybody. And a *real* write —
 * even inside a transaction — is not something to do to somebody's production
 * database to satisfy a status badge.
 *
 * ## Why `has_table_privilege` rather than the grants view
 *
 * `information_schema.table_privileges` lists grants made **directly** to the
 * account. A permission inherited through a role does not appear there, which
 * is exactly how a read-only-looking account turns out to be a member of
 * something that can write. `has_table_privilege` answers the question that
 * matters: can *this connection*, right now, write to that table.
 */
async function probeWritable(connection, engine) {
  try {
    if (engine === 'mysql') {
      const rows = await readRows(connection, engine, 'SHOW GRANTS FOR CURRENT_USER()');
      const grants = rows.map((row) => String(Object.values(row)[0] ?? '')).join(' ').toUpperCase();

      return /\b(ALL PRIVILEGES|INSERT|UPDATE|DELETE|DROP|CREATE|ALTER)\b/.test(grants);
    }

    const writable = await readScalar(
      connection,
      engine,
      `
      SELECT EXISTS (
        SELECT 1
        FROM information_schema.tables t
        WHERE t.table_schema NOT IN ('pg_catalog', 'information_schema', 'pg_toast')
          AND t.table_type = 'BASE TABLE'
          AND (
            has_table_privilege(format('%I.%I', t.table_schema, t.table_name), 'INSERT')
            OR has_table_privilege(format('%I.%I', t.table_schema, t.table_name), 'UPDATE')
            OR has_table_privilege(format('%I.%I', t.table_schema, t.table_name), 'DELETE')
          )
      ) OR has_schema_privilege(current_schema(), 'CREATE') AS writable
      `,
    );

    return Boolean(writable);
  } catch {
    /*
     * Unknown, reported as writable. The safe direction: a customer being told
     * to double-check an account that is fine costs a minute, and being told
     * nothing about one that is not costs their database.
     */
    return true;
  }
}

/**
 * Turn a driver error into something a customer can act on.
 *
 * Database errors are unusually specific — "password authentication failed for
 * user", "no pg_hba.conf entry for host", "Access denied" — and somebody
 * setting a connection up needs to read exactly that. So the message is passed
 * through rather than replaced.
 *
 * What is *not* passed through is the query. A failure message can carry the
 * SQL that caused it, and that is not something to surface into a chat reply.
 */
/** Certificate failures, by the codes Node's TLS uses. */
const CERTIFICATE_CODES = new Set([
  'SELF_SIGNED_CERT_IN_CHAIN',
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
  'CERT_HAS_EXPIRED',
  'ERR_TLS_CERT_ALTNAME_INVALID',
]);

/** What to do about a certificate the connection did not trust. */
export function certificateAdvice(cause) {
  const message = String(cause?.message ?? cause);
  if (!CERTIFICATE_CODES.has(cause?.code) && !/self[- ]signed|certificate/i.test(message)) return null;
  if (/expired/i.test(message)) return 'The database server’s TLS certificate has expired. Renew it on the server, or turn off certificate checking for now.';
  if (/altname|hostname|does not match/i.test(message)) {
    return 'The database server’s certificate is for a different name than the host you entered. Use the name on the certificate, or turn off certificate checking.';
  }
  return 'The database server uses a self-signed TLS certificate, so it could not be verified. Paste the server’s CA certificate (safest), or choose “Encrypt, don’t verify the certificate”.';
}

function exposeDbError(cause) {
  const advice = certificateAdvice(cause);
  const detail = advice ?? String(cause?.message ?? cause).split('\n')[0].slice(0, 300);

  const error = new UpstreamError('database', cause);
  error.expose = true;
  error.message = detail;
  error.code = cause?.code ?? null;

  log.warn({ code: cause?.code, detail }, 'A customer database rejected a request');
  return error;
}
