/* eslint-disable require-atomic-updates -- fixtures are built once, in order, in beforeAll. */
import net from 'node:net';

import pg from 'pg';
import request from 'supertest';
import ssh2 from 'ssh2';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

/**
 * The Databases tab (2026-12-22), end to end against a real PostgreSQL: a
 * shop database with customers, products, orders and a view, read through a
 * read-only account — directly and through an SSH tunnel — learned table by
 * table, viewed, changed, synced again and removed. MongoDB is covered in
 * knowledge-databases-mongo.test.js.
 */

process.env.DATABASE_ALLOW_PRIVATE_HOSTS = 'true';

vi.mock('../../src/lib/embeddings.js', async () => {
  const { fakeEmbeddingModule } = await import('../helpers/fake-embeddings.js');
  return fakeEmbeddingModule();
});

const { createApp } = await import('../../src/app.js');
const { env, productionProblems } = await import('../../src/config/env.js');
const { hashPassword } = await import('../../src/lib/crypto.js');
const { prisma } = await import('../../src/lib/prisma.js');
const { runAsSystem } = await import('../../src/lib/tenant-scope.js');
const { runIngestionJob } = await import('../../src/services/ingestion.service.js');
const { isSensitiveColumn } = await import('../../src/services/knowledge-database.service.js');
await import('../../src/services/parsing.service.js');
await import('../../src/services/embedding.service.js');

const app = createApp();
const suffix = String(Date.now()).slice(-8);
const PASSWORD = 'correct-horse-battery-staple';
const SHOP = `kdb_shop_${suffix}`;
const READER = `kdb_reader_${suffix}`;
const READER_PASSWORD = 'reader-pass-for-tests';
const server = new URL(env.DATABASE_URL);
const f = {};

const as = (token) =>
  Object.fromEntries(
    ['get', 'post', 'patch', 'delete'].map((method) => [
      method,
      (path) => request(app)[method](`/v1${path}`).set('Authorization', `Bearer ${token}`),
    ]),
  );
const system = (fn) => runAsSystem('knowledge database test', fn);
const admin = (database = 'postgres') => {
  const client = new pg.Client({ connectionString: Object.assign(new URL(server), { pathname: `/${database}` }).href });
  return client.connect().then(() => client);
};
const connection = (overrides = {}) => ({
  engine: 'postgres',
  host: server.hostname,
  port: Number(server.port) || 5432,
  database: SHOP,
  username: READER,
  password: READER_PASSWORD,
  ...overrides,
});

/** Run every queued job of a database's tables, as the worker would. */
async function learn(databaseId) {
  const jobs = await system(() =>
    prisma.ingestionJob.findMany({
      where: { status: { in: ['QUEUED', 'RUNNING'] }, dataSource: { knowledgeDatabaseId: databaseId } },
      select: { id: true },
    }),
  );
  for (const job of jobs) await runIngestionJob(job.id);
  return jobs.length;
}
const chunksOf = (databaseId) =>
  system(() =>
    prisma.knowledgeChunk.findMany({
      where: { dataSource: { knowledgeDatabaseId: databaseId, deletedAt: null } },
      select: { content: true },
    }),
  ).then((rows) => rows.map((row) => row.content).join('\n'));

beforeAll(async () => {
  // A shop of its own, and an account that can only read it.
  const root = await admin();
  await root.query(`CREATE DATABASE ${SHOP}`);
  await root.query(`DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${READER}') THEN CREATE ROLE ${READER} LOGIN PASSWORD '${READER_PASSWORD}'; END IF; END $$`);
  await root.end();
  const shop = await admin(SHOP);
  await shop.query(`
    REVOKE CREATE ON SCHEMA public FROM PUBLIC;
    CREATE TABLE customers (id serial PRIMARY KEY, name text, email text, city text, password_hash text, api_token text, joined_on date);
    INSERT INTO customers (name, email, city, password_hash, api_token, joined_on) VALUES
      ('Meera Nair', 'meera@example.test', 'Pune', '$2b$10$hash', 'tok_live_SECRET_1', '2025-02-11'),
      ('Ravi Shah', 'ravi@example.test', 'Ahmedabad', '$2b$10$hash2', 'tok_live_SECRET_2', '2025-06-30');
    CREATE TABLE products (sku text PRIMARY KEY, name text, price_inr numeric(10,2), stock int);
    INSERT INTO products VALUES ('RUN-X2', 'Runner X2', 4999.00, 42), ('TRK-90', 'Trek 90 Backpack', 2499.00, 8);
    CREATE TABLE orders (id serial PRIMARY KEY, customer_id int, sku text, status text);
    INSERT INTO orders (customer_id, sku, status) VALUES (1, 'RUN-X2', 'delivered'), (2, 'TRK-90', 'shipped');
    CREATE VIEW order_summary AS SELECT o.id, c.name AS customer, o.status FROM orders o JOIN customers c ON c.id = o.customer_id;
    GRANT USAGE ON SCHEMA public TO ${READER};
    GRANT SELECT ON ALL TABLES IN SCHEMA public TO ${READER};
  `);
  await shop.end();

  const passwordHash = await hashPassword(PASSWORD);
  await system(async () => {
    for (const key of ['tenant', 'other']) {
      f[key] = await prisma.tenant.create({
        data: { slug: `kdb-${key}-${suffix}`, name: `KDB ${key}`, status: 'ACTIVE', contactEmail: `kdb-${key}-${suffix}@test.dev`, activatedAt: new Date() },
      });
      // No subscription means the Free limits (48.4), which include no databases.
      await prisma.tenantLimitOverride.create({ data: { tenantId: f[key].id, key: 'knowledge_databases', unlimited: true, reason: 'test' } });
      f[`${key}Agent`] = await prisma.agent.create({ data: { tenantId: f[key].id, name: 'Shop AI', slug: `shop-${suffix}` } });
      f[`${key}Owner`] = await prisma.tenantUser.create({
        data: { tenantId: f[key].id, email: `kdb-${key}-${suffix}@test.dev`, passwordHash, firstName: 'O', lastName: 'W', role: 'OWNER', status: 'ACTIVE' },
      });
    }
    f.developer = await prisma.tenantUser.create({
      data: { tenantId: f.tenant.id, email: `kdb-dev-${suffix}@test.dev`, passwordHash, firstName: 'D', lastName: 'V', role: 'DEVELOPER', status: 'ACTIVE' },
    });
    // A member who may read knowledge, but not add or remove it.
    const denied = await prisma.permission.findMany({ where: { key: { in: ['knowledge:add', 'knowledge:delete'] }, side: 'TENANT' } });
    await prisma.tenantUserPermission.createMany({
      data: denied.map((permission) => ({ tenantUserId: f.developer.id, permissionId: permission.id, effect: 'DENY' })),
    });
  });
  for (const [key, user] of [['owner', f.tenantOwner], ['otherOwner', f.otherOwner], ['developer', f.developer]]) {
    f[key] = (await request(app).post('/v1/auth/login').send({ email: user.email, password: PASSWORD })).body.accessToken;
  }
}, 60_000);

afterAll(async () => {
  await system(() => prisma.tenant.deleteMany({ where: { id: { in: [f.tenant?.id, f.other?.id].filter(Boolean) } } }));
  const root = await admin();
  await root.query(`DROP DATABASE IF EXISTS ${SHOP} WITH (FORCE)`);
  await root.query(`DROP ROLE IF EXISTS ${READER}`);
  await root.end();
});

// -----------------------------------------------------------------------------

describe('connecting', () => {
  it('says plainly why a connection failed', async () => {
    const res = await as(f.owner).post(`/knowledge-databases/agents/${f.tenantAgent.id}/test`).send(connection({ password: 'wrong' }));
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(res.body.error.message).toMatch(/password authentication failed/);
  });

  it('lists every table and view with its rows, and marks the columns that hold secrets', async () => {
    const res = await as(f.owner).post(`/knowledge-databases/agents/${f.tenantAgent.id}/test`).send(connection());
    expect(res.status).toBe(200);
    expect(res.body.data.check).toMatchObject({ writable: false, viaSsh: false });
    const byName = Object.fromEntries(res.body.data.tables.map((table) => [table.name, table]));
    expect(Object.keys(byName).sort()).toEqual(['customers', 'order_summary', 'orders', 'products']);
    expect(byName.order_summary.kind).toBe('view');
    expect(byName.customers.rowCount).toBe(2);
    const hidden = byName.customers.columns.filter((column) => column.hidden).map((column) => column.name);
    expect(hidden).toEqual(['password_hash', 'api_token']);
  });

  it('warns when the account can write', async () => {
    const res = await as(f.owner)
      .post(`/knowledge-databases/agents/${f.tenantAgent.id}/test`)
      .send(connection({ username: server.username, password: decodeURIComponent(server.password) }));
    expect(res.body.data.check.writable).toBe(true);
  });

  it('is for those who may add knowledge', async () => {
    const res = await as(f.developer).post(`/knowledge-databases/agents/${f.tenantAgent.id}`).send(connection());
    expect(res.status).toBe(403);
    expect((await as(f.developer).get(`/knowledge-databases/agents/${f.tenantAgent.id}`)).status).toBe(200);
  });
});

describe('learning a database', () => {
  it('learns every table, row by row, and never a secret', async () => {
    const res = await as(f.owner)
      .post(`/knowledge-databases/agents/${f.tenantAgent.id}`)
      .send({ ...connection(), name: 'Shop', rowLimit: 500, interval: 'manual' });
    expect(res.status).toBe(201);
    f.database = res.body.data.id;
    // Not one secret in what comes back.
    expect(JSON.stringify(res.body)).not.toContain(READER_PASSWORD);
    expect(res.body.data).toMatchObject({ hasPassword: true, writable: false, totals: { tables: 4, enabled: 4 } });

    expect(await learn(f.database)).toBe(4);
    const text = await chunksOf(f.database);
    expect(text).toContain('Runner X2');
    expect(text).toContain('price_inr: 4999.00');
    expect(text).toContain('joined_on: 2025-02-11');
    expect(text).toContain('customer: Meera Nair');
    expect(text).not.toMatch(/tok_live_SECRET|\$2b\$10/);

    const listed = (await as(f.owner).get(`/knowledge-databases/agents/${f.tenantAgent.id}`)).body.data[0];
    expect(listed.status).toBe('CONNECTED');
    expect(listed.totals).toMatchObject({ learned: 4, rowsLearned: 8 });
    const customers = listed.tables.find((table) => table.name === 'customers');
    expect(customers.learned).toMatchObject({ status: 'INDEXED', rows: 2 });

    // Phase 48.1: rows read and sources learned are metered as the agent's training.
    const usage = await runAsSystem('read training usage', () =>
      prisma.usageRecord.groupBy({
        by: ['metric', 'feature'],
        where: { agentId: f.tenantAgent.id, metric: { in: ['DATABASE_ROWS_READ', 'DOCUMENTS_INGESTED'] } },
        _sum: { quantity: true },
      }),
    );
    expect(Object.fromEntries(usage.map((row) => [`${row.metric}/${row.feature}`, row._sum.quantity]))).toEqual({
      'DATABASE_ROWS_READ/TRAINING': 8,
      'DOCUMENTS_INGESTED/TRAINING': 4,
    });
  });

  it('shows a table’s data, live, without the secret columns', async () => {
    const res = await as(f.owner).get(`/knowledge-databases/${f.database}/rows?table=public.customers&limit=1`);
    expect(res.body.data.columns).toEqual(['id', 'name', 'email', 'city', 'joined_on']);
    expect(res.body.data.hiddenColumns).toEqual(['password_hash', 'api_token']);
    expect(res.body.data.rows).toEqual([{ id: '1', name: 'Meera Nair', email: 'meera@example.test', city: 'Pune', joined_on: '2025-02-11' }]);
    const next = await as(f.owner).get(`/knowledge-databases/${f.database}/rows?table=public.customers&limit=1&offset=1`);
    expect(next.body.data.rows[0].name).toBe('Ravi Shah');
  });

  it('reads only the tables it listed: a made-up name is not a table', async () => {
    const res = await as(f.owner).get(`/knowledge-databases/${f.database}/rows?table=${encodeURIComponent('public.customers; DROP TABLE orders')}`);
    expect(res.status).toBe(404);
  });

  it('forgets a table switched off, and learns what changed on the next sync', async () => {
    const off = await as(f.owner)
      .patch(`/knowledge-databases/${f.database}`)
      .send({ tables: ['public.customers', 'public.products', 'public.order_summary'] });
    expect(off.body.data.totals.enabled).toBe(3);
    await learn(f.database);
    expect(await chunksOf(f.database)).not.toContain('status: shipped\n- sku');

    const shop = await admin(SHOP);
    await shop.query(`INSERT INTO products VALUES ('YOG-M1', 'Yoga Mat Pro', 1299.00, 0)`);
    await shop.end();
    expect((await as(f.owner).post(`/knowledge-databases/${f.database}/sync`).send({})).status).toBe(200);
    await learn(f.database);
    expect(await chunksOf(f.database)).toContain('Yoga Mat Pro');
  });

  it('keeps its tables out of the document list', async () => {
    const res = await as(f.owner).get(`/tenant/data-sources?agentId=${f.tenantAgent.id}`);
    expect(res.body.data.map((source) => source.type)).not.toContain('DATABASE_TABLE');
  });

  it('is invisible to another workspace', async () => {
    expect((await as(f.otherOwner).get(`/knowledge-databases/${f.database}`)).status).toBe(404);
    expect((await as(f.otherOwner).get(`/knowledge-databases/${f.database}/rows?table=public.customers`)).status).toBe(404);
    expect((await as(f.otherOwner).get(`/knowledge-databases/agents/${f.tenantAgent.id}`)).status).toBe(404);
  });
});

describe('through an SSH tunnel', () => {
  let sshServer;
  let sshPort;
  const hostKey = ssh2.utils.generateKeyPairSync('ed25519').private;

  beforeAll(async () => {
    sshServer = new ssh2.Server({ hostKeys: [hostKey] }, (client) => {
      client.on('authentication', (ctx) => {
        if (ctx.method === 'password' && ctx.username === 'tunnel' && ctx.password === 'tunnel-pass') ctx.accept();
        else ctx.reject(['password']);
      });
      client.on('ready', () => {
        // Port forwarding only: a shell or a command is refused.
        client.on('session', (accept, reject) => reject());
        client.on('tcpip', (accept, reject, info) => {
          const upstream = net.connect(info.destPort, info.destIP, () => {
            const channel = accept();
            channel.pipe(upstream).pipe(channel);
          });
          upstream.on('error', () => reject());
        });
      });
    });
    await new Promise((done) => sshServer.listen(0, '127.0.0.1', done));
    sshPort = sshServer.address().port;
  });
  afterAll(() => sshServer?.close());

  it('reaches a database that is only on the far side, and pins the server’s key', async () => {
    const ssh = { host: '127.0.0.1', port: sshPort, user: 'tunnel', password: 'tunnel-pass' };
    const res = await as(f.owner)
      .post(`/knowledge-databases/agents/${f.tenantAgent.id}`)
      .send({ ...connection({ host: server.hostname === 'localhost' ? '127.0.0.1' : server.hostname }), ssh, name: 'Shop via SSH', interval: 'manual' });
    expect(res.status).toBe(201);
    expect(res.body.data.ssh.hostKey).toMatch(/^SHA256:/);
    expect(JSON.stringify(res.body)).not.toContain('tunnel-pass');
    f.tunnelled = res.body.data.id;
    await learn(f.tunnelled);
    expect(await chunksOf(f.tunnelled)).toContain('Runner X2');
  });

  it('refuses a server whose key changed', async () => {
    await system(() => prisma.knowledgeDatabase.update({ where: { id: f.tunnelled }, data: { sshHostKey: 'SHA256:somebodyelse' } }));
    const res = await as(f.owner).post(`/knowledge-databases/${f.tunnelled}/sync`).send({});
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(res.body.error.message).toMatch(/host key has changed/);
    const listed = (await as(f.owner).get(`/knowledge-databases/${f.tunnelled}`)).body.data;
    expect(listed.status).toBe('ERROR');
  });
});

describe('removing', () => {
  it('forgets the database and everything learned from it', async () => {
    expect((await as(f.developer).delete(`/knowledge-databases/${f.database}`)).status).toBe(403);
    expect((await as(f.owner).delete(`/knowledge-databases/${f.database}`)).status).toBe(200);
    expect(await chunksOf(f.database)).toBe('');
    expect((await as(f.owner).get(`/knowledge-databases/${f.database}`)).status).toBe(404);
    const row = await system(() => prisma.knowledgeDatabase.findUnique({ where: { id: f.database } }));
    expect(row.password).toBeNull();
  });
});

describe('small things that would be big', () => {
  it('spots the columns that hold secrets, and only those', () => {
    for (const name of ['password', 'password_hash', 'passwordHash', 'api_key', 'apiKey', 'refresh_token', 'otp', 'card_number', 'salt']) {
      expect(isSensitiveColumn(name), name).toBe(true);
    }
    for (const name of ['name', 'shipping_address', 'description', 'stock', 'pincode', 'token_count_display']) {
      expect(isSensitiveColumn(name), name).toBe(name === 'token_count_display');
    }
  });

  it('never lets production reach private databases', () => {
    expect(productionProblems({ ...env, NODE_ENV: 'production', DATABASE_ALLOW_PRIVATE_HOSTS: true }).join(' ')).toMatch(/DATABASE_ALLOW_PRIVATE_HOSTS/);
  });
});
