/* eslint-disable require-atomic-updates -- fixtures are built once, in order, in beforeAll. */
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { MongoClient } from 'mongodb';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

/**
 * The Databases tab with a non-relational database (2026-12-22): a real
 * MongoDB (in memory) with products and orders, learned collection by
 * collection and viewed, secrets left out. The binary is cached under
 * node_modules/.cache, downloaded on the first run.
 */

process.env.DATABASE_ALLOW_PRIVATE_HOSTS = 'true';
process.env.MONGOMS_DOWNLOAD_DIR ??= path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../node_modules/.cache/mongodb-binaries',
);

vi.mock('../../src/lib/embeddings.js', async () => {
  const { fakeEmbeddingModule } = await import('../helpers/fake-embeddings.js');
  return fakeEmbeddingModule();
});

const { MongoMemoryServer } = await import('mongodb-memory-server-core');
const { createApp } = await import('../../src/app.js');
const { hashPassword } = await import('../../src/lib/crypto.js');
const { prisma } = await import('../../src/lib/prisma.js');
const { runAsSystem } = await import('../../src/lib/tenant-scope.js');
const { runIngestionJob } = await import('../../src/services/ingestion.service.js');
await import('../../src/services/parsing.service.js');
await import('../../src/services/embedding.service.js');

const app = createApp();
const suffix = String(Date.now()).slice(-8);
const PASSWORD = 'correct-horse-battery-staple';
const f = {};
const system = (fn) => runAsSystem('mongo database test', fn);
const as = (token) =>
  Object.fromEntries(
    ['get', 'post', 'patch', 'delete'].map((method) => [
      method,
      (route) => request(app)[method](`/v1${route}`).set('Authorization', `Bearer ${token}`),
    ]),
  );

beforeAll(async () => {
  f.mongo = await MongoMemoryServer.create();
  const uri = new URL(f.mongo.getUri());
  f.port = Number(uri.port);
  const client = new MongoClient(f.mongo.getUri());
  await client.connect();
  const db = client.db('shop');
  await db.collection('products').insertMany([
    { sku: 'RUN-X2', name: 'Runner X2', price: 4999, tags: ['shoes', 'running'], stock: { warehouse: 'Pune', units: 42 } },
    { sku: 'TRK-90', name: 'Trek 90 Backpack', price: 2499, tags: ['bags'], stock: { warehouse: 'Delhi', units: 8 } },
  ]);
  await db.collection('customers').insertMany([
    { name: 'Meera Nair', email: 'meera@example.test', passwordHash: '$2b$10$secret', since: new Date('2025-02-11T00:00:00Z') },
  ]);
  await client.close();

  const passwordHash = await hashPassword(PASSWORD);
  await system(async () => {
    f.tenant = await prisma.tenant.create({
      data: { slug: `kdbm-${suffix}`, name: 'KDB Mongo', status: 'ACTIVE', contactEmail: `kdbm-${suffix}@test.dev`, activatedAt: new Date() },
    });
    // No subscription means the Free limits (48.4), which include no databases.
    await prisma.tenantLimitOverride.create({ data: { tenantId: f.tenant.id, key: 'knowledge_databases', unlimited: true, reason: 'test' } });
    f.agent = await prisma.agent.create({ data: { tenantId: f.tenant.id, name: 'Shop AI', slug: `shop-m-${suffix}` } });
    f.owner = await prisma.tenantUser.create({
      data: { tenantId: f.tenant.id, email: `kdbm-${suffix}@test.dev`, passwordHash, firstName: 'O', lastName: 'W', role: 'OWNER', status: 'ACTIVE' },
    });
  });
  f.token = (await request(app).post('/v1/auth/login').send({ email: f.owner.email, password: PASSWORD })).body.accessToken;
}, 240_000);

afterAll(async () => {
  await system(() => prisma.tenant.deleteMany({ where: { id: f.tenant?.id } }));
  await f.mongo?.stop();
});

describe('a MongoDB', () => {
  it('lists its collections with their fields, and learns them without secrets', async () => {
    const tested = await as(f.token)
      .post(`/knowledge-databases/agents/${f.agent.id}/test`)
      .send({ engine: 'mongodb', host: '127.0.0.1', port: f.port, database: 'shop' });
    expect(tested.status).toBe(200);
    // No authentication on this server: anyone could write, and it says so.
    expect(tested.body.data.check).toMatchObject({ engine: 'mongodb', writable: true });
    const byName = Object.fromEntries(tested.body.data.tables.map((table) => [table.name, table]));
    expect(byName.products).toMatchObject({ kind: 'collection', rowCount: 2 });
    expect(byName.customers.columns.find((column) => column.name === 'passwordHash').hidden).toBe(true);

    const made = await as(f.token)
      .post(`/knowledge-databases/agents/${f.agent.id}`)
      .send({ engine: 'mongodb', host: '127.0.0.1', port: f.port, database: 'shop', name: 'Shop (Mongo)', interval: 'manual' });
    expect(made.status).toBe(201);
    f.database = made.body.data.id;

    const jobs = await system(() =>
      prisma.ingestionJob.findMany({ where: { status: 'QUEUED', dataSource: { knowledgeDatabaseId: f.database } }, select: { id: true } }),
    );
    for (const job of jobs) await runIngestionJob(job.id);
    const text = (
      await system(() => prisma.knowledgeChunk.findMany({ where: { dataSource: { knowledgeDatabaseId: f.database } }, select: { content: true } }))
    )
      .map((row) => row.content)
      .join('\n');
    expect(text).toContain('Runner X2');
    expect(text).toContain('"warehouse":"Pune"');
    expect(text).toContain('since: 2025-02-11T00:00:00.000Z');
    expect(text).not.toContain('$2b$10$secret');

    const listed = (await as(f.token).get(`/knowledge-databases/${f.database}`)).body.data;
    expect(listed.totals).toMatchObject({ tables: 2, learned: 2, rowsLearned: 3 });
  });

  it('shows a collection’s documents, ids as text', async () => {
    const res = await as(f.token).get(`/knowledge-databases/${f.database}/rows?table=products&limit=1`);
    expect(res.body.data.rows).toHaveLength(1);
    expect(res.body.data.rows[0]).toMatchObject({ sku: 'RUN-X2', name: 'Runner X2', price: '4999' });
    expect(res.body.data.rows[0]._id).toMatch(/^[0-9a-f]{24}$/);
  });
});
