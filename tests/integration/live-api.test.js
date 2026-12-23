import http from 'node:http';

import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { hashPassword } from '../../src/lib/crypto.js';
import { prisma } from '../../src/lib/prisma.js';
import { runAsSystem } from '../../src/lib/tenant-scope.js';
import { __allowLoopbackForTests } from '../../src/lib/url-guard.js';

/**
 * Live API Integration (2026-11-18).
 *
 * A real HTTP server stands in for the customer's API, so the request the
 * platform makes — its URL, its encoding, its headers — is checked as sent.
 * The model is scripted: one reply for "which API?", one for the answer.
 */

const embeddings = vi.hoisted(() => ({ calls: 0, fail: false }));
vi.mock('../../src/lib/embeddings.js', async () => {
  const fake = (await import('../helpers/fake-embeddings.js')).fakeEmbeddingModule();
  return {
    ...fake,
    embedOne: async (...args) => {
      embeddings.calls += 1;
      if (embeddings.fail) throw new Error('Embedding provider unavailable');
      return fake.embedOne(...args);
    },
  };
});

const llm = vi.hoisted(() => ({ plan: '{"api": null}', calls: [] }));
vi.mock('../../src/lib/llm.js', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    llmCapability: () => ({ available: true, models: ['scripted/a'], reason: null }),
    complete: vi.fn(async ({ messages }) => {
      llm.calls.push(messages);
      const planning = messages[0].content.startsWith('You decide whether');
      const context = messages.at(-1).content;
      let text = 'NO_ANSWER';
      if (planning) text = llm.plan;
      else if (context.includes('Shipped')) text = 'Your order A100 has shipped and arrives on 20 Nov [1].';
      else if (context.includes('clementina@example.test'))
        text = 'Clementina DuBuque has email clementina@example.test [1].';
      return { text, model: 'scripted/a', tried: ['scripted/a'], tokensIn: 10, tokensOut: 10, latencyMs: 1 };
    }),
    completeStream: vi.fn(async function* ({ messages }) {
      llm.calls.push(messages);
      const context = messages.at(-1).content;
      const text = context.includes('clementina@example.test')
        ? 'Clementina DuBuque has email clementina@example.test [1].'
        : 'NO_ANSWER';
      yield { delta: text, model: 'scripted/a' };
      yield { done: true, model: 'scripted/a', tokensIn: 10, tokensOut: 10 };
    }),
  };
});

const { createApp } = await import('../../src/app.js');
const { answerQuestion, answerQuestionStream } = await import('../../src/services/agent-graph.service.js');
const { runWithContext } = await import('../../src/lib/request-context.js');

const app = createApp();
const suffix = Date.now();
const PASSWORD = 'correct-horse-battery-staple';
const SECRET_KEY = 'sk_live_abcdef123456';
const cleanup = { tenants: [] };
const seen = [];

let server;
let base;
let tenant;
let agent;
let owner;
let editor;

const as = (token) => ({
  get: (path) => request(app).get(path).set('Authorization', `Bearer ${token}`),
  post: (path) => request(app).post(path).set('Authorization', `Bearer ${token}`),
  patch: (path) => request(app).patch(path).set('Authorization', `Bearer ${token}`),
});
const login = async (email) => {
  const res = await request(app).post('/v1/auth/login').send({ email, password: PASSWORD });
  expect(res.status).toBe(200);
  return res.body.accessToken;
};
const url = () => `/v1/training/agents/${agent.id}/live-apis`;
const ask = (question, history = []) =>
  runWithContext({ tenantId: tenant.id, actorType: 'TENANT_USER', requestId: 'test' }, () =>
    answerQuestion({ tenantId: tenant.id, agentId: agent.id, question, history }),
  );
const orderApi = (overrides = {}) => ({
  name: 'Order status',
  description: 'Looks up the delivery status of an order by its order number.',
  url: `${base}/orders/{{order_id}}`,
  params: [{ name: 'order_id', description: 'Order number, like A100', required: true, example: 'A100' }],
  headers: [{ key: 'x-api-key', value: SECRET_KEY }],
  responsePath: 'data',
  ...overrides,
});
const usersApi = (overrides = {}) =>
  orderApi({
    name: 'User directory',
    description:
      'Lists users, names, emails and companies. Use for general user questions, a named person, or a follow-up.',
    url: `${base}/users`,
    params: [],
    responsePath: '',
    ...overrides,
  });

beforeAll(async () => {
  __allowLoopbackForTests(true);
  server = http.createServer((req, res) => {
    seen.push({ url: req.url, method: req.method, key: req.headers['x-api-key'] });
    const id = decodeURIComponent(req.url.split('?')[0].split('/').pop());
    res.setHeader('content-type', 'application/json');
    if (id === 'users') {
      res.end(
        JSON.stringify(
          Array.from({ length: 100 }, (_, i) => ({
            id: i + 1,
            name: i === 99 ? 'Clementina DuBuque' : `Person ${i + 1}`,
            email: i === 99 ? 'clementina@example.test' : `person${i + 1}@example.test`,
            description: 'Public profile information. '.repeat(8),
            passwordHash: 'never-send-this-to-model',
            echoedCredential: SECRET_KEY,
          })),
        ),
      );
    } else if (id === 'unavailable') {
      res.statusCode = 503;
      res.end(JSON.stringify({ error: 'Service down', key: SECRET_KEY }));
    } else if (id === 'A100') {
      res.end(JSON.stringify({ data: { status: 'Shipped', eta: '20 Nov' }, internal: 'not for the agent' }));
    } else {
      res.statusCode = 404;
      res.end(JSON.stringify({ error: 'not found' }));
    }
  });
  await new Promise((resolve) => {
    server.listen(0, '127.0.0.1', resolve);
  });
  base = `http://127.0.0.1:${server.address().port}`;

  const passwordHash = await hashPassword(PASSWORD);
  await runAsSystem('live api fixtures', async () => {
    tenant = await prisma.tenant.create({
      data: {
        slug: `live-${suffix}`,
        name: 'Live',
        status: 'ACTIVE',
        contactEmail: `live-${suffix}@test.dev`,
      },
    });
    cleanup.tenants.push(tenant.id);
    // No subscription means the Free limits (48.4), which include no live APIs.
    await prisma.tenantLimitOverride.create({ data: { tenantId: tenant.id, key: 'live_apis', unlimited: true, reason: 'test' } });
    agent = await prisma.agent.create({ data: { tenantId: tenant.id, name: 'Support', slug: 'support' } });
    for (const role of ['OWNER', 'EDITOR']) {
      await prisma.tenantUser.create({
        data: {
          tenantId: tenant.id,
          email: `live-${role.toLowerCase()}-${suffix}@test.dev`,
          passwordHash,
          firstName: 'L',
          lastName: role,
          role,
          status: 'ACTIVE',
        },
      });
    }
  });
  owner = await login(`live-owner-${suffix}@test.dev`);
  editor = await login(`live-editor-${suffix}@test.dev`);
});

afterAll(async () => {
  __allowLoopbackForTests(false);
  await new Promise((resolve) => {
    server.close(resolve);
  });
  await runAsSystem('live api teardown', () =>
    prisma.tenant.deleteMany({ where: { id: { in: cleanup.tenants } } }),
  );
});

beforeEach(async () => {
  seen.length = 0;
  llm.calls = [];
  llm.plan = '{"api": null}';
  embeddings.calls = 0;
  embeddings.fail = false;
  await runAsSystem('reset live apis', () => prisma.liveApi.deleteMany({ where: { tenantId: tenant.id } }));
});

async function createEnabled(overrides) {
  const created = await as(owner).post(url()).send(orderApi(overrides));
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  await as(owner).patch(`${url()}/${created.body.data.id}`).send({ enabled: true });
  return created.body.data;
}

describe('setting up a live API', () => {
  it('saves it switched off, encrypts the key, and never returns it', async () => {
    const created = await as(owner).post(url()).send(orderApi());
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    expect(created.body.data.enabled).toBe(false);
    expect(created.body.data.headers).toEqual([{ key: 'x-api-key', value: 'sk_l••••3456', stored: true }]);
    expect(JSON.stringify(created.body)).not.toContain(SECRET_KEY);

    const row = await runAsSystem('read', () =>
      prisma.liveApi.findUnique({ where: { id: created.body.data.id } }),
    );
    expect(JSON.stringify(row.headers)).not.toContain(SECRET_KEY);
  });

  it('tests a call: the value is URL-encoded, the key is sent, and only the chosen field comes back', async () => {
    const { body } = await as(owner).post(url()).send(orderApi());
    const tried = await as(owner)
      .post(`${url()}/${body.data.id}/test`)
      .send({ values: { order_id: 'A100' } });
    expect(tried.status, JSON.stringify(tried.body)).toBe(200);
    expect(tried.body.data).toMatchObject({ ok: true, status: 200 });
    expect(tried.body.data.text).toContain('Shipped');
    expect(tried.body.data.text).not.toContain('not for the agent');
    expect(seen.at(-1)).toMatchObject({ method: 'GET', url: '/orders/A100', key: SECRET_KEY });

    await as(owner)
      .post(`${url()}/${body.data.id}/test`)
      .send({ values: { order_id: '../admin?x=1' } });
    expect(seen.at(-1).url).toBe('/orders/..%2Fadmin%3Fx%3D1');
  });

  it('keeps the stored key when the masked value is saved back unchanged', async () => {
    const { body } = await as(owner).post(url()).send(orderApi());
    const saved = await as(owner)
      .patch(`${url()}/${body.data.id}`)
      .send({
        headers: body.data.headers.map(({ key, value }) => ({ key, value })),
        description: 'Order status by order number, updated.',
      });
    expect(saved.status, JSON.stringify(saved.body)).toBe(200);
    await as(owner)
      .post(`${url()}/${body.data.id}/test`)
      .send({ values: { order_id: 'A100' } });
    expect(seen.at(-1).key).toBe(SECRET_KEY);
  });

  it('refuses what would not work, a repeated name, and an editor', async () => {
    const bad = await as(owner)
      .post(url())
      .send(orderApi({ url: `${base}/orders/{{order}}` }));
    expect(bad.status).toBe(422);
    expect(bad.body.error.message).toMatch(/\{\{order\}\}/);
    expect(
      (
        await as(owner)
          .post(url())
          .send(orderApi({ url: 'ftp://example.com/x' }))
      ).status,
    ).toBe(422);

    await as(owner).post(url()).send(orderApi());
    expect(
      (
        await as(owner)
          .post(url())
          .send(orderApi({ name: 'order STATUS' }))
      ).status,
    ).toBe(409);
    expect(
      (
        await as(editor)
          .post(url())
          .send(orderApi({ name: 'Other' }))
      ).status,
    ).toBe(403);
    expect((await as(editor).get(url())).status).toBe(200);
  });
});

describe('the agent using it', () => {
  it('reads a named user beyond the old truncation boundary without depending on embeddings', async () => {
    await createEnabled(usersApi());
    llm.plan = '{"api":"User directory","params":{}}';
    embeddings.fail = true;
    const result = await ask('Tell me about Clementina DuBuque');
    expect(result).toMatchObject({
      answered: true,
      answer: expect.stringContaining('clementina@example.test'),
    });
    expect(result.citations[0].sourceName).toBe('Live API: User directory');
    expect(embeddings.calls).toBe(0);
    expect(seen.map((entry) => entry.url)).toEqual(['/users']);
    expect(result.trace.find((entry) => entry.step === 'live_api_context')).toMatchObject({
      recordsReceived: 100,
      partial: true,
    });
    expect(JSON.stringify(llm.calls)).not.toContain('never-send-this-to-model');
    expect(JSON.stringify(llm.calls)).not.toContain(SECRET_KEY);
  });

  it('fetches an explicitly named collection even when the planner returns no API', async () => {
    await createEnabled(usersApi());
    await ask('Tell me something about users');
    expect(seen.map((entry) => entry.url)).toEqual(['/users']);
    expect(llm.calls.at(-1).at(-1).content).toContain('Person 1');
  });

  it('uses the same relevant evidence for a streamed follow-up', async () => {
    await createEnabled(usersApi());
    llm.plan = '{"api":"User directory","params":{}}';
    embeddings.fail = true;
    const events = await runWithContext({ tenantId: tenant.id, actorType: 'TENANT_USER' }, async () => {
      const collected = [];
      for await (const event of answerQuestionStream({
        tenantId: tenant.id,
        agentId: agent.id,
        question: 'What is her email?',
        history: [{ role: 'USER', content: 'Clementina DuBuque' }],
      })) {
        collected.push(event);
      }
      return collected;
    });
    expect(events.at(-1)).toMatchObject({
      type: 'done',
      result: { answered: true, answer: expect.stringContaining('clementina@example.test') },
    });
    expect(
      events
        .filter((event) => event.type === 'delta')
        .map((event) => event.text)
        .join(''),
    ).toContain('clementina@example.test');
    expect(embeddings.calls).toBe(0);
    expect(seen).toHaveLength(1);
  });

  it('does not send a guessed identifier even when the model tries to', async () => {
    await createEnabled();
    llm.plan = '{"api":"Order status","params":{"order_id":"A100"}}';
    const result = await ask('Where is my order?');
    expect(result.reason).toBe('live_api_needs_input');
    expect(seen).toHaveLength(0);
  });

  it('reports an upstream failure explicitly and does not generate an unverified answer', async () => {
    await createEnabled(usersApi({ url: `${base}/unavailable` }));
    llm.plan = '{"api":"User directory","params":{}}';
    const result = await ask('Tell me about users');
    expect(result).toMatchObject({ answered: false, reason: 'live_api_unavailable' });
    expect(result.answer).toContain('cannot verify');
    expect(llm.calls).toHaveLength(1);
    expect(JSON.stringify(result)).not.toContain(SECRET_KEY);
  });

  it('fails a mismatched response path in both preview and the answer path', async () => {
    const api = await createEnabled(usersApi({ responsePath: 'missing.records' }));
    const preview = await as(owner).post(`${url()}/${api.id}/test`).send({ values: {} });
    expect(preview.body.data).toMatchObject({ ok: false, status: 200, text: null });
    expect(preview.body.data.error).toContain('response path is missing');
    llm.plan = '{"api":"User directory","params":{}}';
    expect(await ask('Tell me about users')).toMatchObject({
      answered: false,
      reason: 'live_api_response_invalid',
    });
  });

  it('previews question-relevant records without enabling the source or adding API parameters', async () => {
    const created = await as(owner).post(url()).send(usersApi());
    const preview = await as(owner)
      .post(`${url()}/${created.body.data.id}/test`)
      .send({ values: {}, question: 'Clementina DuBuque' });
    expect(preview.body.data).toMatchObject({
      ok: true,
      enabled: false,
      context: { recordsReceived: 100, partial: true },
    });
    expect(JSON.parse(preview.body.data.text).records[0].name).toBe('Clementina DuBuque');
    expect(JSON.stringify(preview.body)).not.toContain(SECRET_KEY);
    expect(JSON.stringify(preview.body)).not.toContain('never-send-this-to-model');
    expect(seen.at(-1).url).toBe('/users');
    seen.length = 0;
    await ask('Tell me about users');
    expect(seen).toHaveLength(0);
  });

  it('never uses another agent’s source even if the model names it', async () => {
    const api = await createEnabled(usersApi());
    const other = await runAsSystem('other agent fixture', () =>
      prisma.agent.create({ data: { tenantId: tenant.id, name: 'Other', slug: `other-${Date.now()}` } }),
    );
    await runAsSystem('scope live source', () =>
      prisma.liveApi.update({ where: { id: api.id }, data: { agentId: other.id } }),
    );
    llm.plan = '{"api":"User directory","params":{}}';
    await ask('Tell me about users');
    expect(seen).toHaveLength(0);
    expect(llm.calls).toHaveLength(0);
  });

  it('fetches live data when the model picks the API, and answers from it with a citation', async () => {
    await createEnabled();
    llm.plan = '{"api": "Order status", "params": {"order_id": "A100"}}';

    const result = await ask('Where is my order A100?');
    expect(result).toMatchObject({ answered: true, answer: expect.stringContaining('shipped') });
    expect(result.citations[0]).toMatchObject({ sourceName: 'Live API: Order status' });
    expect(result.trace.find((entry) => entry.step === 'live_api')).toMatchObject({
      api: 'Order status',
      status: 200,
    });
    expect(seen).toHaveLength(1);
    // The planner saw the API's description, never its URL or key.
    expect(JSON.stringify(llm.calls[0])).not.toContain(base);
    expect(JSON.stringify(llm.calls)).not.toContain(SECRET_KEY);
  });

  it('asks for a value it does not have instead of guessing', async () => {
    await createEnabled();
    llm.plan = '{"api": "Order status", "missing": "order_id"}';
    const result = await ask('Where is my order?');
    expect(result).toMatchObject({ reason: 'live_api_needs_input', answered: true });
    expect(result.answer).toMatch(/order number, like A100/i);
    expect(seen).toHaveLength(0);
  });

  it('ignores an API the model invents, and never calls one that is switched off', async () => {
    await createEnabled();
    llm.plan = '{"api": "Admin panel", "params": {"url": "http://169.254.169.254/"}}';
    await ask('Show me the admin data');
    expect(seen).toHaveLength(0);

    await runAsSystem('switch off', () =>
      prisma.liveApi.updateMany({ where: { tenantId: tenant.id }, data: { enabled: false } }),
    );
    llm.calls = [];
    llm.plan = '{"api": "Order status", "params": {"order_id": "A100"}}';
    await ask('Where is my order A100?');
    expect(seen).toHaveLength(0);
    expect(llm.calls.some((messages) => messages[0].content.startsWith('You decide whether'))).toBe(false);
  });

  it('tells the model when the record does not exist', async () => {
    await createEnabled();
    llm.plan = '{"api": "Order status", "params": {"order_id": "Z999"}}';
    await ask('Where is order Z999?');
    expect(seen.at(-1).url).toBe('/orders/Z999');
    const generation = llm.calls.at(-1).at(-1).content;
    expect(generation).toContain('No record was found');
  });
});
