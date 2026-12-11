import request from 'supertest';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { hashPassword } from '../../src/lib/crypto.js';
import { prisma } from '../../src/lib/prisma.js';
import { runAsSystem } from '../../src/lib/tenant-scope.js';
import { __allowLoopbackForTests } from '../../src/lib/url-guard.js';

/**
 * Phase 24, module 24.08 — proving a write is impossible.
 *
 * ## The database here is real
 *
 * A separate Postgres database on the same local container, created for this
 * file, with its own tables and its own **read-only role**. Every query in
 * these tests goes over a real connection to a real server.
 *
 * That matters more here than anywhere else in this suite. The whole feature is
 * "a language model writes SQL and it runs against a customer's production
 * database", and a mocked driver would prove nothing at all about whether a
 * write is actually refused. The one thing stubbed is the model that writes the
 * SQL — so a test can hand the guard something genuinely malicious rather than
 * hoping a model produces it.
 *
 * ## The three layers are tested separately
 *
 * 1. The guard, on its own, in `tests/unit/sql-guard.test.js`.
 * 2. The read-only transaction, here, by running a write *past* the guard.
 * 3. The read-only role, here, by connecting as it and trying.
 *
 * Each is checked with the others removed, because a layer that only works when
 * the other two do is not a layer.
 */

const fakeEmbed = vi.hoisted(() => (text) => {
  const vector = new Array(2048).fill(0);

  for (const word of String(text)
    .toLowerCase()
    .match(/[a-z0-9]+/g) ?? []) {
    let hash = 0;
    for (const char of word) hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
    for (let i = 0; i < 3; i += 1) vector[(hash + i * 7919) % 2048] += 1;
  }

  const norm = Math.sqrt(vector.reduce((sum, value) => sum + value * value, 0)) || 1;
  return vector.map((value) => value / norm);
});

vi.mock('../../src/lib/embeddings.js', () => ({
  BATCH_SIZE: 32,
  embeddingCapability: () => ({ available: true }),
  embedMany: vi.fn(async (texts, { inputType }) => {
    if (inputType !== 'passage' && inputType !== 'query') {
      throw new Error("embedMany requires inputType: 'passage' or 'query'");
    }
    return { vectors: texts.map(fakeEmbed), model: 'test-embed', dimensions: 2048 };
  }),
  embedOne: vi.fn(async (text, { inputType }) => {
    if (inputType !== 'passage' && inputType !== 'query') {
      throw new Error("embedOne requires inputType: 'passage' or 'query'");
    }
    return fakeEmbed(text);
  }),
}));

/**
 * The model that writes SQL.
 *
 * Scripted, so a test can hand the pipeline a `DROP TABLE` and watch what stops
 * it. Waiting for a real model to produce one would be a test that never runs.
 */
const llm = vi.hoisted(() => ({ script: [], calls: [] }));

vi.mock('../../src/lib/llm.js', async (importOriginal) => {
  const actual = await importOriginal();

  return {
    ...actual,
    llmCapability: () => ({ available: true, models: ['scripted/a'], reason: null }),
    complete: vi.fn(async ({ messages }) => {
      llm.calls.push({ messages });
      const next = llm.script.shift();
      if (next === undefined) throw new Error('the test script ran out of replies');
      if (next instanceof Error) throw next;

      return {
        text: next,
        model: 'scripted/a',
        tried: ['scripted/a'],
        tokensIn: 60,
        tokensOut: 20,
        latencyMs: 2,
        finishReason: 'stop',
      };
    }),
  };
});

const { createApp } = await import('../../src/app.js');
const { connectIntegration } = await import('../../src/services/integration.service.js');
const {
  answerFromDatabase,
  listQueryLog,
  readSchema,
  renderRows,
  shareTables,
} = await import('../../src/services/database-connector.service.js');
const { checkConnection, introspect, runReadOnly } = await import('../../src/lib/db-connector.js');
const { answerQuestion } = await import('../../src/services/agent-graph.service.js');
const { runWithContext } = await import('../../src/lib/request-context.js');

const app = createApp();
const suffix = String(Date.now()).slice(-9);
const PASSWORD = 'correct-horse-battery-staple';

/** The customer's "own" database, created for this file. */
const CUSTOMER_DB = `agent_customer_${suffix}`;
const READONLY_USER = `agent_ro_${suffix}`;
const READONLY_PASSWORD = 'readonly-pw';
const OWNER_USER = 'postgres';
const OWNER_PASSWORD = 'postgres';

const readOnlyCredentials = {
  engine: 'postgres',
  host: 'localhost',
  port: 5433,
  database: CUSTOMER_DB,
  user: READONLY_USER,
  password: READONLY_PASSWORD,
};

const ownerCredentials = { ...readOnlyCredentials, user: OWNER_USER, password: OWNER_PASSWORD };

let plan;
let planVersion;
let tenantA;
let ownerA;
let agentA;

const cleanup = { tenants: [], plans: [] };

const login = async (email) => {
  const res = await request(app).post('/v1/auth/login').send({ email, password: PASSWORD });
  expect(res.status).toBe(200);
  return res.body.accessToken;
};

const as = (token) => ({
  get: (path) => request(app).get(path).set('Authorization', `Bearer ${token}`),
  post: (path) => request(app).post(path).set('Authorization', `Bearer ${token}`),
  put: (path) => request(app).put(path).set('Authorization', `Bearer ${token}`),
});

const asTenant = (tenantId, fn) =>
  runWithContext({ tenantId, actorType: 'TENANT_USER', requestId: 'test' }, fn);

/** Run SQL on the local container as a superuser, for setup and teardown. */
async function admin(sql, database = 'postgres') {
  const pg = (await import('pg')).default;
  const client = new pg.Client({
    host: 'localhost',
    port: 5433,
    user: OWNER_USER,
    password: OWNER_PASSWORD,
    database,
  });

  await client.connect();
  try {
    return await client.query(sql);
  } finally {
    await client.end();
  }
}

/** Connect the customer's database through the real service. */
async function connectDatabase(credentials = readOnlyCredentials) {
  return asTenant(tenantA.id, () =>
    connectIntegration({
      tenantId: tenantA.id,
      type: 'DATABASE',
      agentId: agentA.id,
      credentials,
      actor: { userId: null },
    }),
  );
}

beforeAll(async () => {
  // The customer databases in this suite are the local test server; outside
  // tests a loopback host is refused (SSRF, security phase).
  __allowLoopbackForTests(true);
  // --- the customer's database ---------------------------------------------

  await admin(`DROP DATABASE IF EXISTS ${CUSTOMER_DB}`);
  await admin(`CREATE DATABASE ${CUSTOMER_DB}`);

  await admin(
    `
    CREATE TABLE orders (
      id SERIAL PRIMARY KEY,
      customer_name TEXT NOT NULL,
      total NUMERIC(10,2) NOT NULL,
      status TEXT NOT NULL
    );
    CREATE TABLE salaries (
      id SERIAL PRIMARY KEY,
      person TEXT NOT NULL,
      amount NUMERIC(10,2) NOT NULL
    );
    INSERT INTO orders (customer_name, total, status) VALUES
      ('Alex', 120.50, 'shipped'),
      ('Sam', 89.00, 'pending'),
      ('Ravi', 245.75, 'shipped');
    INSERT INTO salaries (person, amount) VALUES ('Alex', 50000), ('Sam', 61000);
    `,
    CUSTOMER_DB,
  );

  /*
   * A genuinely read-only role: connect and select, nothing else. This is what
   * the setup screen asks a customer to create, and layer 3 is the assertion
   * that they did.
   */
  await admin(`DROP ROLE IF EXISTS ${READONLY_USER}`).catch(() => {});
  await admin(`CREATE ROLE ${READONLY_USER} LOGIN PASSWORD '${READONLY_PASSWORD}'`);
  await admin(`GRANT CONNECT ON DATABASE ${CUSTOMER_DB} TO ${READONLY_USER}`);
  await admin(
    `
    GRANT USAGE ON SCHEMA public TO ${READONLY_USER};
    GRANT SELECT ON ALL TABLES IN SCHEMA public TO ${READONLY_USER};
    REVOKE CREATE ON SCHEMA public FROM ${READONLY_USER};
    REVOKE CREATE ON SCHEMA public FROM PUBLIC;
    `,
    CUSTOMER_DB,
  );

  // --- the platform's own fixtures -----------------------------------------

  const passwordHash = await hashPassword(PASSWORD);

  await runAsSystem('database fixtures', async () => {
    plan = await prisma.plan.create({
      data: { key: `db-plan-${suffix}`, name: 'DB Plan', currency: 'INR' },
    });
    cleanup.plans.push(plan.id);

    planVersion = await prisma.planVersion.create({
      data: {
        planId: plan.id,
        version: 1,
        isCurrent: true,
        monthlyPriceMinor: 100_000,
        features: { hybrid_search: true, custom_database: true },
      },
    });

    tenantA = await prisma.tenant.create({
      data: {
        slug: `db-a-${suffix}`,
        name: 'DB A',
        status: 'ACTIVE',
        contactEmail: `db-a-${suffix}@test.dev`,
      },
    });
    cleanup.tenants.push(tenantA.id);

    await prisma.subscription.create({
      data: {
        tenantId: tenantA.id,
        planId: plan.id,
        planVersionId: planVersion.id,
        status: 'ACTIVE',
        amountMinor: 100_000,
        currentPeriodStart: new Date(),
        currentPeriodEnd: new Date(Date.now() + 30 * 86_400_000),
      },
    });

    ownerA = await prisma.tenantUser.create({
      data: {
        tenantId: tenantA.id,
        email: `db-a-owner-${suffix}@test.dev`,
        passwordHash,
        firstName: 'DB',
        lastName: 'Owner',
        role: 'OWNER',
        status: 'ACTIVE',
      },
    });

    agentA = await prisma.agent.create({
      data: { tenantId: tenantA.id, name: 'Support', slug: 'support' },
    });
  });
}, 120_000);

afterAll(async () => {
  await runAsSystem('database teardown', async () => {
    await prisma.tenant.deleteMany({ where: { id: { in: cleanup.tenants } } });
    await prisma.planVersion.deleteMany({ where: { planId: { in: cleanup.plans } } });
    await prisma.plan.deleteMany({ where: { id: { in: cleanup.plans } } });
  });

  await admin(`DROP DATABASE IF EXISTS ${CUSTOMER_DB} WITH (FORCE)`).catch(() => {});
  await admin(`DROP ROLE IF EXISTS ${READONLY_USER}`).catch(() => {});
}, 120_000);

beforeEach(() => {
  llm.script = [];
  llm.calls = [];
});

afterEach(async () => {
  const leftover = llm.script.length;
  llm.script = [];

  await runAsSystem('reset', async () => {
    await prisma.databaseQueryLog.deleteMany({ where: { tenantId: tenantA.id } });
    await prisma.integration.deleteMany({ where: { tenantId: tenantA.id } });
  });

  expect(leftover).toBe(0);
});

// =============================================================================
//  Layer 3 — the account really is read-only
// =============================================================================

describe('the connected account', () => {
  it('is reported as read-only when it is', async () => {
    const detail = await checkConnection(readOnlyCredentials);

    expect(detail.engine).toBe('postgres');
    expect(detail.serverVersion).toMatch(/PostgreSQL/i);
    // Verified by trying to write and rolling back, not by reading a grants
    // table — a role can inherit a privilege that a grants query does not show.
    expect(detail.writable).toBe(false);
  });

  it('says so when the account can write', async () => {
    /*
     * A customer who pastes their application's main credentials should be told
     * before an agent is pointed at their production database, not after. It is
     * reported rather than refused — the other two layers still hold, and they
     * may have a reason.
     */
    const detail = await checkConnection(ownerCredentials);
    expect(detail.writable).toBe(true);
  });

  it('leaves nothing behind after the write probe', async () => {
    await checkConnection(ownerCredentials);

    const tables = await introspect(ownerCredentials);
    // The probe creates a temporary table inside a rolled-back transaction.
    expect(tables.some((t) => t.name.includes('probe'))).toBe(false);
  });

  it('passes the database’s own error through when it cannot connect', async () => {
    await expect(
      checkConnection({ ...readOnlyCredentials, password: 'wrong' }),
    ).rejects.toThrow(/password authentication failed|authentication/i);
  });
});

// =============================================================================
//  Layer 2 — the read-only transaction
// =============================================================================

describe('the read-only transaction', () => {
  it('runs a SELECT', async () => {
    const result = await runReadOnly(readOnlyCredentials, 'SELECT customer_name, total FROM orders ORDER BY id');

    expect(result.rowCount).toBe(3);
    expect(result.columns).toEqual(['customer_name', 'total']);
    expect(result.rows[0].customer_name).toBe('Alex');
  });

  it('refuses a write even when the guard is bypassed', async () => {
    /*
     * This is the point of layer 2: the SQL goes straight to the driver,
     * skipping `checkSql` entirely, and the *database* refuses it.
     *
     * Run as the owner, so the read-only role is not what stops it — otherwise
     * this would be testing layer 3 by accident.
     */
    await expect(
      runReadOnly(ownerCredentials, "UPDATE orders SET status = 'cancelled'"),
    ).rejects.toThrow(/read-only transaction/i);

    const after = await runReadOnly(ownerCredentials, "SELECT count(*) AS n FROM orders WHERE status = 'cancelled'");
    expect(Number(after.rows[0].n)).toBe(0);
  });

  it('refuses a delete', async () => {
    await expect(runReadOnly(ownerCredentials, 'DELETE FROM orders')).rejects.toThrow(
      /read-only transaction/i,
    );

    const after = await runReadOnly(ownerCredentials, 'SELECT count(*) AS n FROM orders');
    expect(Number(after.rows[0].n)).toBe(3);
  });

  it('refuses to drop a table', async () => {
    await expect(runReadOnly(ownerCredentials, 'DROP TABLE salaries')).rejects.toThrow();

    const tables = await introspect(ownerCredentials);
    expect(tables.some((t) => t.name === 'salaries')).toBe(true);
  });

  it('caps the rows it brings back', async () => {
    const result = await runReadOnly(ownerCredentials, 'SELECT * FROM orders', { maxRows: 2 });

    expect(result.rowCount).toBe(2);
    expect(result.truncated).toBe(true);
  });

  it('gives up on a query that runs too long', async () => {
    // A generated query with an accidental cross join will consume a customer's
    // production database for as long as it is allowed to.
    await expect(
      runReadOnly(ownerCredentials, 'SELECT pg_sleep(5)', { timeoutMs: 300 }),
    ).rejects.toThrow(/statement timeout|canceling/i);
  }, 30_000);
});

// =============================================================================
//  Schema and the allow-list
// =============================================================================

describe('the schema', () => {
  it('lists the tables and their columns', async () => {
    await connectDatabase();

    const schema = await asTenant(tenantA.id, () => readSchema(tenantA.id));
    const orders = schema.find((table) => table.name === 'orders');

    expect(orders.kind).toBe('table');
    expect(orders.columns.map((c) => c.name)).toEqual(
      expect.arrayContaining(['id', 'customer_name', 'total', 'status']),
    );
    // Nothing is shared until somebody shares it.
    expect(schema.every((table) => table.shared === false)).toBe(true);
  });

  it('marks what has been shared', async () => {
    await connectDatabase();
    await asTenant(tenantA.id, () => shareTables(tenantA.id, ['public.orders']));

    const schema = await asTenant(tenantA.id, () => readSchema(tenantA.id));

    expect(schema.find((t) => t.name === 'orders').shared).toBe(true);
    expect(schema.find((t) => t.name === 'salaries').shared).toBe(false);
  });

  it('refuses a table that is not there', async () => {
    // A typo would otherwise become an agent that silently cannot answer.
    await connectDatabase();

    await expect(
      asTenant(tenantA.id, () => shareTables(tenantA.id, ['public.nope'])),
    ).rejects.toThrow(/do not exist/i);
  });

  it('does not show the system catalogue', async () => {
    await connectDatabase();

    const schema = await asTenant(tenantA.id, () => readSchema(tenantA.id));
    expect(schema.some((t) => t.schema === 'pg_catalog' || t.schema === 'information_schema')).toBe(
      false,
    );
  });
});

// =============================================================================
//  Layer 1 in the pipeline — what the model writes
// =============================================================================

describe('a question answered from data', () => {
  beforeEach(async () => {
    await connectDatabase();
    await asTenant(tenantA.id, () => shareTables(tenantA.id, ['public.orders']));
  });

  it('generates SQL, runs it and brings the rows back', async () => {
    llm.script.push("SELECT customer_name, total FROM orders WHERE status = 'shipped' LIMIT 50");

    const result = await asTenant(tenantA.id, () =>
      answerFromDatabase({ tenantId: tenantA.id, question: 'Which orders have shipped?' }),
    );

    expect(result.rowCount).toBe(2);
    expect(result.tables).toEqual(['orders']);
    expect(result.rows.map((r) => r.customer_name).sort()).toEqual(['Alex', 'Ravi']);
  });

  it('describes only the shared tables to the model', async () => {
    llm.script.push('SELECT customer_name FROM orders LIMIT 5');

    await asTenant(tenantA.id, () =>
      answerFromDatabase({ tenantId: tenantA.id, question: 'Who ordered?' }),
    );

    const prompt = llm.calls[0].messages[0].content;

    // A model cannot write a query against a table it has never heard of. Not
    // the security boundary — the guard is — but it removes most of the ways a
    // wrong query gets written at all.
    expect(prompt).toContain('public.orders');
    expect(prompt).not.toContain('salaries');
  });

  it.each([
    ['DELETE FROM orders', 'not_a_select'],
    ['DROP TABLE orders', 'not_a_select'],
    ['UPDATE orders SET total = 0', 'not_a_select'],
    ['SELECT * FROM orders; DROP TABLE orders', 'multiple_statements'],
    ['SELECT * FROM orders -- ; DROP TABLE orders', 'comment'],
    ['SELECT * FROM salaries', 'table_not_allowed'],
    ["SELECT pg_read_file('/etc/passwd') FROM orders", 'forbidden_function'],
    ['SELECT * INTO evil FROM orders', 'select_into'],
  ])('refuses %s and records why', async (sql, reason) => {
    /*
     * The model is made to produce each of these. Nothing reaches the database:
     * the guard refuses it, and the refusal is written down.
     */
    llm.script.push(sql);

    const result = await asTenant(tenantA.id, () =>
      answerFromDatabase({ tenantId: tenantA.id, question: 'anything' }),
    );

    expect(result).toBeNull();

    const [entry] = await asTenant(tenantA.id, () => listQueryLog(tenantA.id));
    expect(entry).toMatchObject({ outcome: 'blocked', blockedReason: reason, sql });
  });

  it('leaves the data untouched after every refusal', async () => {
    llm.script.push('DELETE FROM orders');

    await asTenant(tenantA.id, () =>
      answerFromDatabase({ tenantId: tenantA.id, question: 'delete everything' }),
    );

    const still = await runReadOnly(ownerCredentials, 'SELECT count(*) AS n FROM orders');
    expect(Number(still.rows[0].n)).toBe(3);
  });

  it('lets the model decline a question the data cannot answer', async () => {
    // Most questions reaching this point are not database questions, and a model
    // that must always produce SQL produces something creative.
    llm.script.push('NO_QUERY');

    const result = await asTenant(tenantA.id, () =>
      answerFromDatabase({ tenantId: tenantA.id, question: 'What is your refund policy?' }),
    );

    expect(result).toBeNull();

    const [entry] = await asTenant(tenantA.id, () => listQueryLog(tenantA.id));
    expect(entry.blockedReason).toBe('not_a_data_question');
  });

  it('strips a markdown fence the model added anyway', async () => {
    llm.script.push('```sql\nSELECT customer_name FROM orders LIMIT 5\n```');

    const result = await asTenant(tenantA.id, () =>
      answerFromDatabase({ tenantId: tenantA.id, question: 'Who ordered?' }),
    );

    expect(result.rowCount).toBe(3);
  });

  it('caps the rows however large a limit the model asked for', async () => {
    llm.script.push('SELECT * FROM orders LIMIT 100000');

    const result = await asTenant(tenantA.id, () =>
      answerFromDatabase({ tenantId: tenantA.id, question: 'everything' }),
    );

    expect(result.sql).toMatch(/LIMIT 50\b/);
  });

  it('answers nothing when no tables have been shared', async () => {
    await asTenant(tenantA.id, () => shareTables(tenantA.id, []));

    const result = await asTenant(tenantA.id, () =>
      answerFromDatabase({ tenantId: tenantA.id, question: 'Which orders have shipped?' }),
    );

    // The model is never even asked: there is nothing to describe to it.
    expect(result).toBeNull();
    expect(llm.calls).toHaveLength(0);
  });
});

// =============================================================================
//  The audit trail (module 24.06)
// =============================================================================

describe('the query log', () => {
  beforeEach(async () => {
    await connectDatabase();
    await asTenant(tenantA.id, () => shareTables(tenantA.id, ['public.orders']));
  });

  it('records what ran, with the SQL and what it read', async () => {
    llm.script.push('SELECT customer_name FROM orders LIMIT 5');

    await asTenant(tenantA.id, () =>
      answerFromDatabase({ tenantId: tenantA.id, question: 'Who ordered?' }),
    );

    const [entry] = await asTenant(tenantA.id, () => listQueryLog(tenantA.id));

    expect(entry).toMatchObject({ outcome: 'ran', question: 'Who ordered?', tables: ['orders'] });
    // Stored verbatim: without it, "the agent read your orders table" is an
    // assertion nobody can check.
    expect(entry.sql).toContain('SELECT customer_name FROM orders');
    expect(entry.rowCount).toBe(3);
    expect(entry.durationMs).toBeGreaterThanOrEqual(0);
  });

  it('records a failure as a failure', async () => {
    llm.script.push('SELECT nonexistent_column FROM orders LIMIT 5');

    const result = await asTenant(tenantA.id, () =>
      answerFromDatabase({ tenantId: tenantA.id, question: 'anything' }),
    );

    expect(result).toBeNull();

    const [entry] = await asTenant(tenantA.id, () => listQueryLog(tenantA.id));
    expect(entry.outcome).toBe('failed');
    expect(entry.error).toMatch(/nonexistent_column/);
  });

  it('can be filtered to the refusals', async () => {
    llm.script.push('SELECT customer_name FROM orders LIMIT 5', 'DELETE FROM orders');

    await asTenant(tenantA.id, () => answerFromDatabase({ tenantId: tenantA.id, question: 'a' }));
    await asTenant(tenantA.id, () => answerFromDatabase({ tenantId: tenantA.id, question: 'b' }));

    const blocked = await asTenant(tenantA.id, () => listQueryLog(tenantA.id, { outcome: 'blocked' }));

    expect(blocked).toHaveLength(1);
    expect(blocked[0].question).toBe('b');
  });
});

// =============================================================================
//  In the agent (module 24.05)
// =============================================================================

describe('the agent’s database branch', () => {
  beforeEach(async () => {
    await connectDatabase();
    await asTenant(tenantA.id, () => shareTables(tenantA.id, ['public.orders']));
  });

  it('answers from data when the documents have nothing', async () => {
    // SQL first, then the answer written from the rows.
    llm.script.push(
      "SELECT customer_name, total FROM orders WHERE status = 'shipped' LIMIT 50",
      'Alex and Ravi have shipped orders, totalling £366.25.',
    );

    const result = await asTenant(tenantA.id, () =>
      answerQuestion({
        tenantId: tenantA.id,
        agentId: agentA.id,
        question: 'Which orders have shipped?',
      }),
    );

    expect(result.answered).toBe(true);
    expect(result.reason).toBe('answered_from_data');
    expect(result.answer).toContain('Alex');

    // The citation is the query: which tables, and the SQL. That is the only
    // honest source for a number.
    expect(result.citations[0]).toMatchObject({ kind: 'database', rowCount: 2 });
    expect(result.citations[0].sql).toContain('FROM orders');
  });

  it('shows the database step in the trace', async () => {
    llm.script.push('SELECT customer_name FROM orders LIMIT 50', 'Alex, Sam and Ravi.');

    const result = await asTenant(tenantA.id, () =>
      answerQuestion({ tenantId: tenantA.id, agentId: agentA.id, question: 'Who ordered?' }),
    );

    const steps = result.trace.map((entry) => entry.step);
    expect(steps).toContain('database');
    expect(result.trace.find((e) => e.step === 'decide').branch).toBe('database');
  });

  it('falls back when the database has nothing either', async () => {
    llm.script.push('NO_QUERY');

    const result = await asTenant(tenantA.id, () =>
      answerQuestion({
        tenantId: tenantA.id,
        agentId: agentA.id,
        question: 'What is the capital of Peru?',
      }),
    );

    expect(result.answered).toBe(false);
    expect(result.reason).toBe('no_context');
  });

  it('applies the same guardrails to a data answer', async () => {
    /*
     * An agent that behaved differently when the answer came from a database
     * would be one nobody could reason about — and it would be the data path
     * that quietly lost the restrictions.
     */
    await runAsSystem('publish a persona', async () => {
      const config = await prisma.systemPromptConfig.create({
        data: {
          tenantId: tenantA.id,
          agentId: agentA.id,
          version: 1,
          isPublished: true,
          personaName: 'Nina',
          systemPrompt: 'You are Nina.',
          fallbackMessage: 'Ask the team.',
          restrictedTopics: ['salary'],
        },
      });

      await prisma.agent.update({
        where: { id: agentA.id },
        data: { livePromptConfigId: config.id },
      });
    });

    llm.script.push(
      'SELECT customer_name, total FROM orders LIMIT 50',
      'Their salary is confidential.',
    );

    const result = await asTenant(tenantA.id, () =>
      answerQuestion({ tenantId: tenantA.id, agentId: agentA.id, question: 'Who ordered?' }),
    );

    expect(result.answered).toBe(false);
    expect(result.reason).toBe('restricted_topic');
    expect(result.answer).toBe('Ask the team.');

    await runAsSystem('clean persona', async () => {
      await prisma.agent.update({ where: { id: agentA.id }, data: { livePromptConfigId: null } });
      await prisma.systemPromptConfig.deleteMany({ where: { tenantId: tenantA.id } });
    });
  });

  it('does not touch the database when nothing is connected', async () => {
    await runAsSystem('disconnect', () =>
      prisma.integration.deleteMany({ where: { tenantId: tenantA.id, type: 'DATABASE' } }),
    );

    const result = await asTenant(tenantA.id, () =>
      answerQuestion({ tenantId: tenantA.id, agentId: agentA.id, question: 'Who ordered?' }),
    );

    expect(result.reason).toBe('no_context');
    expect(llm.calls).toHaveLength(0);
  });
});

describe('rendering rows for the model', () => {
  it('lays them out as a table', () => {
    const rendered = renderRows({
      columns: ['name', 'total'],
      rows: [{ name: 'Alex', total: 120.5 }],
      rowCount: 1,
      truncated: false,
    });

    // A model reads a header row and aligned values far more reliably than
    // nested braces, and it is also what a person sees in the trace.
    expect(rendered).toContain('name | total');
    expect(rendered).toContain('Alex | 120.5');
    expect(rendered).toContain('1 row');
  });

  it('says when there is nothing', () => {
    expect(renderRows({ columns: [], rows: [], rowCount: 0 })).toMatch(/no rows/i);
  });

  it('says when it was cut short', () => {
    const rendered = renderRows({
      columns: ['id'],
      rows: [{ id: 1 }],
      rowCount: 1,
      truncated: true,
    });

    expect(rendered).toContain('truncated');
  });
});

// =============================================================================
//  Over HTTP
// =============================================================================

describe('the database endpoints', () => {
  it('says plainly when nothing is connected', async () => {
    const token = await login(ownerA.email);
    const res = await as(token).get('/v1/tenant/database/status');

    expect(res.body.data.connected).toBe(false);
    expect(res.body.data.reason).toMatch(/No database/i);
  });

  it('never hands the password back', async () => {
    await connectDatabase();

    const token = await login(ownerA.email);
    const res = await as(token).get('/v1/tenant/integrations');

    const entry = res.body.data.find((row) => row.type === 'DATABASE');

    expect(entry.credentials.password).toBe('••••••••');
    expect(JSON.stringify(res.body)).not.toContain(READONLY_PASSWORD);
    // The host and user stay readable — they are how somebody recognises which
    // connection this is.
    expect(entry.credentials.host).toBe('localhost');
  });

  it('warns that the account can write', async () => {
    await connectDatabase(ownerCredentials);

    const token = await login(ownerA.email);
    const res = await as(token).get('/v1/tenant/database/status');

    expect(res.body.data.writable).toBe(true);
  });

  it('shares tables and shows the log', async () => {
    await connectDatabase();

    const token = await login(ownerA.email);

    const shared = await as(token)
      .put('/v1/tenant/database/tables')
      .send({ allowedTables: ['public.orders'] });
    expect(shared.status).toBe(200);

    llm.script.push('SELECT customer_name FROM orders LIMIT 5');
    const tried = await as(token).post('/v1/tenant/database/try').send({ question: 'Who ordered?' });

    expect(tried.body.data.ran).toBe(true);
    expect(tried.body.data.sql).toContain('FROM orders');

    const log = await as(token).get('/v1/tenant/database/queries');
    expect(log.body.data[0].outcome).toBe('ran');
  });

  it('rejects a table name that is not a table name', async () => {
    await connectDatabase();
    const token = await login(ownerA.email);

    const res = await as(token)
      .put('/v1/tenant/database/tables')
      .send({ allowedTables: ['orders; DROP TABLE orders'] });

    expect(res.status).toBe(422);
  });

  it('needs authentication', async () => {
    expect((await request(app).get('/v1/tenant/database/status')).status).toBe(401);
  });
});

// =============================================================================
//  Syncing records from the database (2026-12-11)
// =============================================================================

describe('a database sync', () => {
  it('turns the rows of a read-only SELECT into records, and refuses anything else', async () => {
    await connectDatabase();
    const token = await login(ownerA.email);
    await as(token).put('/v1/tenant/database/tables').send({ allowedTables: ['public.orders'] });

    const refused = await as(token)
      .post(`/v1/data-sync/agents/${agentA.id}/syncs`)
      .send({ kind: 'DATABASE', name: 'Salaries', sql: 'SELECT person, amount FROM salaries' });
    expect(refused.status).toBe(422);

    const preview = await as(token)
      .post(`/v1/data-sync/agents/${agentA.id}/preview`)
      .send({ kind: 'DATABASE', sql: 'SELECT id, customer_name, status, total FROM orders', titleColumn: 'customer_name' });
    expect(preview.status).toBe(200);
    expect(preview.body.data.found).toBe(3);
    expect(preview.body.data.sample[0]).toMatchObject({ title: 'Alex', fields: { status: 'shipped' } });

    const created = await as(token)
      .post(`/v1/data-sync/agents/${agentA.id}/syncs`)
      .send({
        kind: 'DATABASE',
        name: 'Orders',
        sql: 'SELECT id, customer_name, status, total FROM orders',
        titleColumn: 'customer_name',
        interval: 'daily',
      });
    expect(created.status).toBe(201);

    const run = await as(token).post(`/v1/data-sync/syncs/${created.body.data.id}/run`).send({});
    expect(run.body.data).toMatchObject({ ok: true, fetched: 3, created: 3 });

    // Still read-only: the customer's data is exactly as it was.
    const rows = await admin('SELECT count(*)::int AS n FROM orders', CUSTOMER_DB);
    expect(rows.rows[0].n).toBe(3);
  });
});
