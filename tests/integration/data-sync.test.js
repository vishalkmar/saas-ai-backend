/* eslint-disable require-atomic-updates -- fixtures are built once, in order, in beforeAll. */
import http from 'node:http';

import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { createApp } from '../../src/app.js';
import { hashPassword } from '../../src/lib/crypto.js';
import { prisma } from '../../src/lib/prisma.js';
import { runAsSystem } from '../../src/lib/tenant-scope.js';
import { __allowLoopbackForTests } from '../../src/lib/url-guard.js';
import { itemToRecord, runDueSyncs } from '../../src/services/data-sync.service.js';
import { runIngestionJob } from '../../src/services/ingestion.service.js';
import '../../src/services/parsing.service.js';
import '../../src/services/embedding.service.js';

vi.mock('../../src/lib/embeddings.js', async () => {
  const { fakeEmbeddingModule } = await import('../helpers/fake-embeddings.js');
  return fakeEmbeddingModule();
});

/**
 * Keeping an agent in step with the customer's platform (2026-12-11):
 * the push API, a URL feed on a schedule, and the boundaries around both.
 * The feed is a real HTTP server on loopback, like the crawler's tests.
 */

const app = createApp();
const suffix = String(Date.now()).slice(-9);
const PASSWORD = 'correct-horse-battery-staple';
const f = {};
const feed = { body: null, status: 200, hits: 0, auth: [] };
let server;
let origin;

const as = (token) => ({
  get: (path) => request(app).get(path).set('Authorization', `Bearer ${token}`),
  post: (path) => request(app).post(path).set('Authorization', `Bearer ${token}`),
  patch: (path) => request(app).patch(path).set('Authorization', `Bearer ${token}`),
  delete: (path) => request(app).delete(path).set('Authorization', `Bearer ${token}`),
});
const withKey = (key) => ({
  put: (path) => request(app).put(path).set('Authorization', `Bearer ${key}`),
  get: (path) => request(app).get(path).set('Authorization', `Bearer ${key}`),
  delete: (path) => request(app).delete(path).set('Authorization', `Bearer ${key}`),
  post: (path) => request(app).post(path).set('Authorization', `Bearer ${key}`),
});

/** Run every queued learning job, as the worker would. */
async function learn() {
  const jobs = await runAsSystem('queued jobs', () =>
    prisma.ingestionJob.findMany({ where: { tenantId: f.tenant.id, status: 'QUEUED' }, select: { id: true } }),
  );
  for (const job of jobs) await runIngestionJob(job.id);
}

const records = (agentId) =>
  runAsSystem('records', () =>
    prisma.dataSource.findMany({ where: { agentId, type: 'RECORD', deletedAt: null }, orderBy: { externalId: 'asc' } }),
  );

beforeAll(async () => {
  __allowLoopbackForTests(true);
  server = http.createServer((req, res) => {
    feed.hits += 1;
    feed.auth.push(req.headers['x-feed-token'] ?? null);
    res.writeHead(feed.status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(feed.body));
  });
  await new Promise((resolve) => {
    server.listen(0, '127.0.0.1', resolve);
  });
  origin = `http://127.0.0.1:${server.address().port}`;

  const passwordHash = await hashPassword(PASSWORD);
  await runAsSystem('data sync fixtures', async () => {
    f.tenant = await prisma.tenant.create({
      data: { slug: `sync-co-${suffix}`, name: 'Sync Co', status: 'ACTIVE', contactEmail: `sync-${suffix}@test.dev`, activatedAt: new Date() },
    });
    f.other = await prisma.tenant.create({
      data: { slug: `sync-other-${suffix}`, name: 'Other Co', status: 'ACTIVE', contactEmail: `so-${suffix}@test.dev`, activatedAt: new Date() },
    });
    f.agent = await prisma.agent.create({ data: { tenantId: f.tenant.id, name: 'Shop AI', slug: 'shop-ai' } });
    f.second = await prisma.agent.create({ data: { tenantId: f.tenant.id, name: 'Blog AI', slug: 'blog-ai' } });
    f.otherAgent = await prisma.agent.create({ data: { tenantId: f.other.id, name: 'Theirs', slug: 'theirs' } });
    f.owner = await prisma.tenantUser.create({
      data: { tenantId: f.tenant.id, email: `sync-owner-${suffix}@test.dev`, passwordHash, firstName: 'S', lastName: 'O', role: 'OWNER', status: 'ACTIVE' },
    });
    f.otherOwner = await prisma.tenantUser.create({
      data: { tenantId: f.other.id, email: `sync-other-${suffix}@test.dev`, passwordHash, firstName: 'O', lastName: 'O', role: 'OWNER', status: 'ACTIVE' },
    });
  });
  f.token = (await request(app).post('/v1/auth/login').send({ email: f.owner.email, password: PASSWORD })).body.accessToken;
  f.otherToken = (await request(app).post('/v1/auth/login').send({ email: f.otherOwner.email, password: PASSWORD })).body
    .accessToken;
}, 60_000);

afterAll(async () => {
  __allowLoopbackForTests(false);
  await new Promise((resolve) => {
    server.close(resolve);
  });
  await runAsSystem('data sync teardown', async () => {
    await prisma.tenant.deleteMany({ where: { id: { in: [f.tenant?.id, f.other?.id].filter(Boolean) } } });
  });
});

beforeEach(() => {
  feed.body = null;
  feed.status = 200;
  feed.hits = 0;
  feed.auth = [];
});

// -----------------------------------------------------------------------------

describe('the sync key', () => {
  it('is made for one agent, shown once, and replaced when made again', async () => {
    const first = await as(f.token).post(`/v1/data-sync/agents/${f.agent.id}/key`).send({});
    expect(first.status).toBe(201);
    expect(first.body.data.key).toMatch(/^sk_live_/);
    f.syncKey = first.body.data.key;

    const tab = await as(f.token).get(`/v1/data-sync/agents/${f.agent.id}`);
    expect(tab.body.data.push.key.keyPrefix).toBe(first.body.data.keyPrefix);
    expect(JSON.stringify(tab.body)).not.toContain(f.syncKey);

    const second = await as(f.token).post(`/v1/data-sync/agents/${f.agent.id}/key`).send({});
    expect((await withKey(f.syncKey).get('/v1/knowledge/records')).status).toBe(401);
    f.syncKey = second.body.data.key;
  });

  it('can only train: it cannot chat or read conversations', async () => {
    expect((await withKey(f.syncKey).post('/v1/chat').send({ question: 'hi' })).status).toBe(403);
    expect((await withKey(f.syncKey).get('/v1/conversations')).status).toBe(403);
  });

  it('is not one of the agent’s chat keys, and a chat-key rotation leaves it alone', async () => {
    const listed = (await as(f.token).get('/v1/ai-agents')).body.data.agents.find((a) => a.id === f.agent.id);
    expect(listed.keys.every((key) => !key.keyPrefix || !f.syncKey.startsWith(key.keyPrefix))).toBe(true);
    await as(f.token).post(`/v1/ai-agents/${f.agent.id}/keys`).send({ type: 'LIVE' });
    expect((await withKey(f.syncKey).get('/v1/knowledge/records')).status).toBe(200);
  });
});

describe('pushing records', () => {
  it('learns new records, skips unchanged ones and re-learns changed ones', async () => {
    const batch = [
      { id: 'sku-1', title: 'Blue mug', content: 'A blue ceramic mug.', url: 'https://shop.example/mug', fields: { price: 499, stock: 12 } },
      { id: 'sku-2', title: 'Red mug', content: 'A red ceramic mug.' },
    ];
    const first = await withKey(f.syncKey).put('/v1/knowledge/records').send({ records: batch });
    expect(first.status).toBe(202);
    expect(first.body.data).toMatchObject({ agentId: f.agent.id, created: 2, updated: 0, unchanged: 0 });
    await learn();

    const stored = await records(f.agent.id);
    expect(stored.map((row) => [row.externalId, row.status])).toEqual([
      ['sku-1', 'INDEXED'],
      ['sku-2', 'INDEXED'],
    ]);
    const chunks = await runAsSystem('chunks', () =>
      prisma.knowledgeChunk.findMany({ where: { dataSourceId: stored[0].id } }),
    );
    const text = chunks.map((chunk) => chunk.content).join('\n');
    expect(text).toContain('Blue mug');
    expect(text).toContain('price: 499');

    const again = await withKey(f.syncKey).put('/v1/knowledge/records').send({ records: batch });
    expect(again.body.data).toMatchObject({ created: 0, updated: 0, unchanged: 2 });

    const changed = await withKey(f.syncKey)
      .put('/v1/knowledge/records')
      .send({ records: [{ ...batch[0], fields: { price: 399, stock: 12 } }] });
    expect(changed.body.data).toMatchObject({ updated: 1 });
    await learn();
    const after = await runAsSystem('chunks', () =>
      prisma.knowledgeChunk.findMany({ where: { dataSourceId: stored[0].id } }),
    );
    expect(after.map((chunk) => chunk.content).join('\n')).toContain('price: 399');
  });

  it('forgets deleted records at once', async () => {
    const res = await withKey(f.syncKey).delete('/v1/knowledge/records').send({ ids: ['sku-2'] });
    expect(res.body.data.removed).toBe(1);
    expect((await records(f.agent.id)).map((row) => row.externalId)).toEqual(['sku-1']);
  });

  it('keeps records out of the Documents list', async () => {
    const docs = await as(f.token).get(`/v1/tenant/data-sources?agentId=${f.agent.id}`);
    expect(docs.status).toBe(200);
    expect(docs.body.data.every((source) => source.type !== 'RECORD')).toBe(true);
  });

  it('refuses a record without an id, and a batch that is too big', async () => {
    expect((await withKey(f.syncKey).put('/v1/knowledge/records').send({ records: [{ title: 'x' }] })).status).toBe(422);
    const many = Array.from({ length: 201 }, (_, i) => ({ id: `n${i}`, title: 'x' }));
    expect((await withKey(f.syncKey).put('/v1/knowledge/records').send({ records: many })).status).toBe(422);
  });

  it('cannot push to another agent with this agent’s key', async () => {
    const res = await withKey(f.syncKey)
      .put('/v1/knowledge/records')
      .send({ agentId: f.second.id, records: [{ id: 'x', title: 'x' }] });
    expect(res.status).toBe(403);
  });
});

describe('syncing from a URL', () => {
  it('previews what the feed holds, mapped, without keeping anything', async () => {
    feed.body = { data: { items: [{ sku: 'p1', name: 'Lamp', summary: 'A desk lamp', colour: 'black' }] } };
    const res = await as(f.token)
      .post(`/v1/data-sync/agents/${f.agent.id}/preview`)
      .send({ kind: 'URL', url: `${origin}/products`, recordsPath: 'data.items', idField: 'sku', contentField: 'summary' });
    expect(res.status).toBe(200);
    expect(res.body.data.sample[0]).toEqual({
      id: 'p1',
      title: 'Lamp',
      content: 'A desk lamp',
      url: null,
      fields: { colour: 'black' },
    });
  });

  it('runs on demand with its secret header, and removes what disappeared when asked to', async () => {
    feed.body = [
      { id: 1, title: 'Post one', body: 'First post.' },
      { id: 2, title: 'Post two', body: 'Second post.' },
    ];
    const created = await as(f.token)
      .post(`/v1/data-sync/agents/${f.second.id}/syncs`)
      .send({
        kind: 'URL',
        name: 'Blog feed',
        url: `${origin}/posts`,
        headerName: 'X-Feed-Token',
        headerValue: 'feed-secret-123',
        interval: 'hourly',
        deleteMissing: true,
      });
    expect(created.status).toBe(201);
    expect(JSON.stringify(created.body)).not.toContain('feed-secret-123');
    expect(created.body.data.config.hasSecret).toBe(true);
    f.urlSync = created.body.data.id;

    const run = await as(f.token).post(`/v1/data-sync/syncs/${f.urlSync}/run`).send({});
    expect(run.body.data).toMatchObject({ ok: true, fetched: 2, created: 2 });
    expect(feed.auth).toContain('feed-secret-123');
    await learn();

    feed.body = [{ id: 2, title: 'Post two', body: 'Second post.' }];
    const second = await as(f.token).post(`/v1/data-sync/syncs/${f.urlSync}/run`).send({});
    expect(second.body.data).toMatchObject({ ok: true, unchanged: 1, removed: 1 });
    expect((await records(f.second.id)).map((row) => row.externalId)).toEqual(['2']);
  });

  it('records a failure on the sync instead of throwing', async () => {
    feed.status = 500;
    feed.body = { error: 'down' };
    const run = await as(f.token).post(`/v1/data-sync/syncs/${f.urlSync}/run`).send({});
    expect(run.status).toBe(200);
    expect(run.body.data.ok).toBe(false);
    expect(run.body.data.error).toMatch(/answered 500/);
  });

  it('runs due syncs from the scheduler', async () => {
    feed.body = [{ id: 2, title: 'Post two', body: 'Second post, edited.' }];
    await runAsSystem('make due', () =>
      prisma.dataSync.update({ where: { id: f.urlSync }, data: { nextRunAt: new Date(Date.now() - 1000) } }),
    );
    const swept = await runDueSyncs();
    expect(swept.ran).toBeGreaterThanOrEqual(1);
    const sync = await runAsSystem('read', () => prisma.dataSync.findUnique({ where: { id: f.urlSync } }));
    expect(sync.lastResult).toMatchObject({ ok: true, updated: 1 });
    expect(sync.nextRunAt.getTime()).toBeGreaterThan(Date.now() + 50 * 60_000);
  });

  it('refuses a private-network feed address', async () => {
    __allowLoopbackForTests(false);
    const res = await as(f.token)
      .post(`/v1/data-sync/agents/${f.agent.id}/syncs`)
      .send({ kind: 'URL', name: 'Internal', url: 'http://169.254.169.254/latest/meta-data/' });
    __allowLoopbackForTests(true);
    expect(res.status).toBe(422);
  });

  it('is not visible or runnable from another workspace', async () => {
    expect((await as(f.otherToken).post(`/v1/data-sync/syncs/${f.urlSync}/run`).send({})).status).toBe(404);
    expect((await as(f.otherToken).get(`/v1/data-sync/agents/${f.second.id}`)).status).toBe(404);
    expect((await as(f.otherToken).delete(`/v1/data-sync/syncs/${f.urlSync}`)).status).toBe(404);
  });

  it('forgets everything it brought in when deleted', async () => {
    const res = await as(f.token).delete(`/v1/data-sync/syncs/${f.urlSync}`);
    expect(res.body.data.removed).toBe(1);
    expect(await records(f.second.id)).toEqual([]);
  });
});

describe('mapping an item', () => {
  it('uses common names when no mapping is given, and keeps the rest as fields', () => {
    expect(itemToRecord({ id: 7, name: 'Chair', description: 'Oak', price: 10, tags: ['a'] }, {})).toEqual({
      id: '7',
      title: 'Chair',
      content: 'Oak',
      url: null,
      fields: { price: 10, tags: ['a'] },
    });
    expect(itemToRecord({ name: 'no id' }, {})).toBeNull();
  });
});
