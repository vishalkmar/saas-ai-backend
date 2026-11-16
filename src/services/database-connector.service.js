import { ConflictError, NotFoundError, ValidationError } from '../lib/errors.js';
import { checkConnection, engineOf, introspect, runReadOnly } from '../lib/db-connector.js';
import { complete } from '../lib/llm.js';
import { createLogger } from '../lib/logger.js';
import { prisma } from '../lib/prisma.js';
import { checkSql, withRowLimit } from '../lib/sql-guard.js';
import { runAsSystem } from '../lib/tenant-scope.js';
import { registerIntegrationCheck, withCredentials } from './integration.service.js';

const log = createLogger('database-connector');

/**
 * Answering from a customer's own database (modules 24.02–24.06).
 *
 * ## What is actually happening here, stated plainly
 *
 * A language model writes SQL and it runs against a customer's production
 * database. That is the feature, and it is also the risk — so the whole design
 * is three independent layers, none of which is trusted to be enough:
 *
 * 1. **`sql-guard.js`** parses the statement and refuses anything that is not a
 *    single `SELECT` over tables the customer explicitly shared.
 * 2. **A read-only transaction** with a statement timeout, so the database
 *    itself rejects a write and stops a runaway query.
 * 3. **A read-only database account**, which the customer creates and this
 *    product verifies by trying to write and rolling back.
 *
 * Every attempt — allowed, refused or failed — is written to
 * `DatabaseQueryLog`. A customer who connects their production database is
 * trusting a promise; the log is what makes it checkable instead.
 *
 * ## The allow-list is the customer's, not the model's
 *
 * Schema introspection shows every table the account can see. Sharing is an
 * explicit act per table, and nothing outside the list is reachable however the
 * question is phrased. That is the control a customer can reason about — "the
 * agent can see orders and customers, and nothing else" — as opposed to
 * "the prompt says not to".
 */

registerIntegrationCheck('DATABASE', checkConnection);

/** Rows returned to the model. More than this is not a summary, it is a dump. */
const MAX_ROWS_FOR_ANSWER = 50;

/**
 * The schema, as the connected account can see it (module 24.02).
 *
 * @param {string} tenantId
 */
export async function readSchema(tenantId) {
  const integration = await requireConnected(tenantId);

  const tables = await withCredentials(integration, (credentials) => introspect(credentials));
  const shared = new Set((integration.config?.allowedTables ?? []).map((t) => t.toLowerCase()));

  return tables.map((table) => ({
    ...table,
    qualified: `${table.schema}.${table.name}`,
    shared: shared.has(`${table.schema}.${table.name}`.toLowerCase()) || shared.has(table.name.toLowerCase()),
  }));
}

/**
 * Choose which tables the agent may read (module 24.03).
 *
 * @param {string} tenantId
 * @param {string[]} allowedTables  `schema.table`
 */
export async function shareTables(tenantId, allowedTables) {
  const integration = await requireConnected(tenantId);

  /*
   * Checked against what is really there, so a typo becomes an error now rather
   * than an agent that silently cannot answer anything.
   */
  const available = await withCredentials(integration, (credentials) => introspect(credentials));
  const known = new Set(available.map((table) => `${table.schema}.${table.name}`.toLowerCase()));

  const unknown = allowedTables.filter((name) => !known.has(String(name).toLowerCase()));

  if (unknown.length > 0) {
    throw new ValidationError(
      unknown.map((name) => ({ field: 'allowedTables', message: `\`${name}\` is not in that database.` })),
      'Some of those tables do not exist.',
    );
  }

  const saved = await runAsSystem('share database tables', () =>
    prisma.integration.update({
      where: { id: integration.id },
      data: { config: { ...(integration.config ?? {}), allowedTables } },
      select: { id: true, config: true },
    }),
  );

  log.info({ tenantId, count: allowedTables.length }, 'Updated the shared table list');
  return { allowedTables: saved.config.allowedTables ?? [] };
}

/**
 * Turn a question into SQL, check it, and run it (modules 24.04, 24.05).
 *
 * Returns `null` when there is nothing to answer from — no connection, no
 * shared tables, or a question the model could not turn into a query. The
 * caller treats that as "the database had nothing", not as an error.
 *
 * @param {object} params
 * @param {string} params.tenantId
 * @param {string} params.question
 * @param {string} [params.agentId]
 * @param {string} [params.conversationId]
 * @param {AbortSignal} [params.signal]
 */
export async function answerFromDatabase({ tenantId, question, agentId, conversationId, signal }) {
  const outcome = await queryDatabase({ tenantId, question, agentId, conversationId, signal });
  return outcome.ok ? outcome.result : null;
}

/**
 * The same pipeline, saying *why* when it has nothing.
 *
 * The agent does not need the reason — "the database had nothing" is all it
 * acts on. A report does: a customer who asked for a PDF and got a failure
 * should be told whether the question was not about their data, the query was
 * refused, or the database was unreachable (Phase 28).
 *
 * @param {object} params
 * @param {string} params.tenantId
 * @param {string} params.question
 * @param {string} [params.agentId]
 * @param {string} [params.conversationId]
 * @param {number} [params.maxRows]   50 for an answer; a report may ask for more
 * @param {AbortSignal} [params.signal]
 * @returns {Promise<{ ok: true, result: object } | { ok: false, reason: string, detail?: string }>}
 */
export async function queryDatabase({
  tenantId,
  question,
  agentId,
  conversationId,
  maxRows = MAX_ROWS_FOR_ANSWER,
  signal,
}) {
  const integration = await prisma.integration.findFirst({
    where: { tenantId, type: 'DATABASE', status: 'CONNECTED', deletedAt: null },
  });

  if (!integration) return { ok: false, reason: 'not_connected' };

  const allowedTables = integration.config?.allowedTables ?? [];
  if (allowedTables.length === 0) return { ok: false, reason: 'no_shared_tables' };

  const engine = engineOf(await withCredentials(integration, async (c) => c));
  const schema = await sharedSchema(integration, allowedTables);

  if (schema.length === 0) return { ok: false, reason: 'no_shared_tables' };

  // --- generate -------------------------------------------------------------

  let sql;
  try {
    sql = await generateSql({ question, schema, engine, maxRows, signal });
  } catch (error) {
    log.warn({ err: error, tenantId }, 'Could not generate SQL for a question');
    await record({ tenantId, agentId, conversationId, question, outcome: 'failed', error: error.message });
    return { ok: false, reason: 'generation_failed', detail: error.message };
  }

  if (!sql) {
    /*
     * The model was given the chance to say "this question is not about the
     * data" and took it. That is the right answer far more often than a
     * creative query is, and it costs nothing.
     */
    await record({ tenantId, agentId, conversationId, question, outcome: 'blocked', blockedReason: 'not_a_data_question' });
    return { ok: false, reason: 'not_a_data_question' };
  }

  // --- layer 1 --------------------------------------------------------------

  const verdict = checkSql(sql, { dialect: engine, allowedTables });

  if (!verdict.allowed) {
    log.warn({ tenantId, reason: verdict.reason, sql }, 'Refused generated SQL');

    await record({
      tenantId,
      agentId,
      conversationId,
      question,
      sql,
      outcome: 'blocked',
      blockedReason: verdict.reason,
      error: verdict.detail,
    });

    return { ok: false, reason: 'refused', detail: verdict.reason };
  }

  // --- layers 2 and 3 -------------------------------------------------------

  const bounded = withRowLimit(sql, maxRows);

  try {
    const result = await withCredentials(integration, (credentials) =>
      runReadOnly(credentials, bounded, { maxRows }),
    );

    await record({
      tenantId,
      agentId,
      conversationId,
      question,
      sql: bounded,
      tables: verdict.tables,
      outcome: 'ran',
      rowCount: result.rowCount,
      durationMs: result.tookMs,
    });

    log.info({ tenantId, rows: result.rowCount, tookMs: result.tookMs }, 'Answered from a database');

    return { ok: true, result: { sql: bounded, tables: verdict.tables, ...result } };
  } catch (error) {
    await record({
      tenantId,
      agentId,
      conversationId,
      question,
      sql: bounded,
      tables: verdict.tables,
      outcome: 'failed',
      error: error.message,
    });

    log.warn({ err: error, tenantId }, 'A database query failed');
    return { ok: false, reason: 'query_failed', detail: error.message };
  }
}

/**
 * Ask the model for SQL (module 24.05).
 *
 * ## Only the shared tables are described
 *
 * A model cannot write a query against a table it has never heard of. That is
 * not the security boundary — the guard is — but it removes most of the ways a
 * wrong query gets written in the first place, and it keeps the prompt small.
 *
 * ## It is allowed to decline
 *
 * "NO_QUERY" for anything the data cannot answer. Most questions reaching this
 * point are not database questions, and a model that must always produce SQL
 * produces something creative.
 */
async function generateSql({ question, schema, engine, maxRows = MAX_ROWS_FOR_ANSWER, signal }) {
  const description = schema
    .map((table) => `${table.qualified}(${table.columns.map((c) => `${c.name} ${c.type}`).join(', ')})`)
    .join('\n');

  const system = [
    `You write a single ${engine === 'mysql' ? 'MySQL' : 'PostgreSQL'} SELECT statement, and nothing else.`,
    '',
    'Rules:',
    '- Use ONLY the tables and columns listed below. They are the only ones that exist for you.',
    '- One SELECT. No semicolons, no comments, no CTE that writes, no INTO.',
    '- Never UPDATE, DELETE, INSERT, DROP, ALTER, CREATE or GRANT.',
    `- Add a LIMIT of ${maxRows} or fewer.`,
    '- If the question cannot be answered from these tables, reply with exactly: NO_QUERY',
    '- Reply with the SQL alone. No explanation, no markdown fence.',
    '',
    'TABLES:',
    description,
  ].join('\n');

  const { text } = await complete({
    messages: [
      { role: 'system', content: system },
      { role: 'user', content: question },
    ],
    // Deterministic: there is one right query, and creativity here is the
    // failure mode rather than the feature.
    temperature: 0,
    maxTokens: 400,
    signal,
  });

  const cleaned = String(text ?? '')
    // Models fence SQL however they are asked not to.
    .replace(/^\s*```(?:sql)?\s*/i, '')
    .replace(/```\s*$/i, '')
    .trim();

  if (!cleaned || /^no_query\b/i.test(cleaned)) return null;
  return cleaned;
}

/** The columns of the shared tables, and nothing else. */
async function sharedSchema(integration, allowedTables) {
  const tables = await withCredentials(integration, (credentials) => introspect(credentials));
  const shared = new Set(allowedTables.map((name) => String(name).toLowerCase()));

  return tables
    .filter((table) => {
      const full = `${table.schema}.${table.name}`.toLowerCase();
      return shared.has(full) || shared.has(table.name.toLowerCase());
    })
    .map((table) => ({ ...table, qualified: `${table.schema}.${table.name}` }));
}

/**
 * What the agent is shown (module 24.05).
 *
 * Rendered as a small table rather than raw JSON: a model reads a header row
 * and aligned values far more reliably than nested braces, and it is also what
 * a person sees in the trace when they ask why the agent said something.
 */
export function renderRows(result) {
  if (!result || result.rowCount === 0) return 'The database returned no rows.';

  const header = result.columns.join(' | ');
  const rows = result.rows.map((row) =>
    result.columns.map((column) => formatValue(row[column])).join(' | '),
  );

  return [
    `DATA (${result.rowCount} row${result.rowCount === 1 ? '' : 's'}${result.truncated ? ', truncated' : ''}):`,
    header,
    '-'.repeat(Math.min(header.length, 80)),
    ...rows,
  ].join('\n');
}

function formatValue(value) {
  if (value === null || value === undefined) return '';
  if (value instanceof Date) return value.toISOString().slice(0, 19).replace('T', ' ');
  if (typeof value === 'object') return JSON.stringify(value);
  return String(value);
}

/** What the agent read, and when (module 24.06). */
export async function listQueryLog(tenantId, { limit = 50, outcome } = {}) {
  return prisma.databaseQueryLog.findMany({
    where: { tenantId, ...(outcome ? { outcome } : {}) },
    orderBy: { createdAt: 'desc' },
    take: limit,
  });
}

/** Connection health, the shared tables, and whether the account can write. */
export async function databaseStatus(tenantId) {
  const integration = await prisma.integration.findFirst({
    where: { tenantId, type: 'DATABASE', deletedAt: null },
    include: { agent: { select: { id: true, name: true } } },
  });

  if (!integration) return { connected: false, reason: 'No database is connected.' };

  const [ran, blocked] = await Promise.all([
    prisma.databaseQueryLog.count({ where: { tenantId, outcome: 'ran' } }),
    prisma.databaseQueryLog.count({ where: { tenantId, outcome: 'blocked' } }),
  ]);

  const config = integration.config ?? {};

  return {
    connected: integration.status === 'CONNECTED',
    status: integration.status,
    agent: integration.agent,
    allowedTables: config.allowedTables ?? [],
    engine: config.engine ?? null,
    serverVersion: config.serverVersion ?? null,
    /*
     * Surfaced prominently rather than buried. A customer who pasted their
     * application's main credentials should be told before an agent is pointed
     * at their production database, not after.
     */
    writable: config.writable ?? null,
    lastError: integration.lastError,
    lastCheckedAt: integration.lastCheckedAt,
    queries: { ran, blocked },
  };
}

// =============================================================================

async function requireConnected(tenantId) {
  const integration = await prisma.integration.findFirst({
    where: { tenantId, type: 'DATABASE', deletedAt: null },
  });

  if (!integration) throw new NotFoundError('Database connection');

  if (integration.status !== 'CONNECTED') {
    throw new ConflictError(integration.lastError ?? 'That database connection has not been verified.');
  }

  return integration;
}

/**
 * Write down what happened.
 *
 * Never throws. Losing a log line is bad; failing a customer's question because
 * the log failed is worse, and the query has already run either way.
 */
async function record(entry) {
  try {
    await runAsSystem('record a database query', () =>
      prisma.databaseQueryLog.create({
        data: {
          tenantId: entry.tenantId,
          agentId: entry.agentId ?? null,
          conversationId: entry.conversationId ?? null,
          question: entry.question,
          sql: entry.sql ?? null,
          tables: entry.tables ?? [],
          outcome: entry.outcome,
          blockedReason: entry.blockedReason ?? null,
          rowCount: entry.rowCount ?? null,
          durationMs: entry.durationMs ?? null,
          error: entry.error ? String(entry.error).slice(0, 1000) : null,
        },
      }),
    );
  } catch (error) {
    log.error({ err: error, tenantId: entry.tenantId }, 'Failed to record a database query');
  }
}
