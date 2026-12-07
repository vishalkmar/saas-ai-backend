import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { hashPassword } from '../../src/lib/crypto.js';
import { prisma } from '../../src/lib/prisma.js';
import { runAsSystem } from '../../src/lib/tenant-scope.js';
import { makeXlsx } from '../helpers/fixtures.js';

/**
 * AI Questions Training (2026-11-18).
 *
 * The model is stubbed to *fail*: every assertion that a trained answer was
 * sent is also an assertion that no model was asked, which is the point of a
 * trained answer — it is the workspace's own words, and it works when every
 * model is down.
 */

vi.mock('../../src/lib/embeddings.js', async () =>
  (await import('../helpers/fake-embeddings.js')).fakeEmbeddingModule(),
);

const llm = vi.hoisted(() => ({ calls: 0 }));
vi.mock('../../src/lib/llm.js', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    llmCapability: () => ({ available: true, models: ['scripted/a'], reason: null }),
    complete: vi.fn(async () => {
      llm.calls += 1;
      throw new Error('no model in this test');
    }),
    completeStream: vi.fn(async function* stream() {
      llm.calls += 1;
      yield* [];
      throw new Error('no model in this test');
    }),
  };
});

const { createApp } = await import('../../src/app.js');
const { answerQuestion, answerQuestionStream } = await import('../../src/services/agent-graph.service.js');
const { runWithContext } = await import('../../src/lib/request-context.js');

const app = createApp();
const suffix = Date.now();
const PASSWORD = 'correct-horse-battery-staple';
const cleanup = { tenants: [] };

let tenantA;
let agentA;
let tokenOwner;
let tokenDeveloper;
let tokenOther;

const as = (token) => ({
  get: (path) => request(app).get(path).set('Authorization', `Bearer ${token}`),
  post: (path) => request(app).post(path).set('Authorization', `Bearer ${token}`),
  patch: (path) => request(app).patch(path).set('Authorization', `Bearer ${token}`),
  del: (path) => request(app).delete(path).set('Authorization', `Bearer ${token}`),
});
const login = async (email) => {
  const res = await request(app).post('/v1/auth/login').send({ email, password: PASSWORD });
  expect(res.status).toBe(200);
  return res.body.accessToken;
};
const url = (agentId = agentA.id) => `/v1/training/agents/${agentId}/answers`;
const ask = (question) =>
  runWithContext({ tenantId: tenantA.id, actorType: 'TENANT_USER', requestId: 'test' }, () =>
    answerQuestion({ tenantId: tenantA.id, agentId: agentA.id, question }),
  );

beforeAll(async () => {
  const passwordHash = await hashPassword(PASSWORD);
  await runAsSystem('training fixtures', async () => {
    const make = async (label) => {
      const tenant = await prisma.tenant.create({
        data: {
          slug: `train-${label}-${suffix}`,
          name: `Train ${label}`,
          status: 'ACTIVE',
          contactEmail: `train-${label}-${suffix}@test.dev`,
        },
      });
      cleanup.tenants.push(tenant.id);
      return tenant;
    };
    tenantA = await make('a');
    const tenantB = await make('b');
    agentA = await prisma.agent.create({ data: { tenantId: tenantA.id, name: 'Support', slug: 'support' } });
    const user = (tenant, role, email) =>
      prisma.tenantUser.create({
        data: {
          tenantId: tenant.id,
          email,
          passwordHash,
          firstName: 'T',
          lastName: role,
          role,
          status: 'ACTIVE',
        },
      });
    await user(tenantA, 'OWNER', `train-owner-${suffix}@test.dev`);
    await user(tenantA, 'DEVELOPER', `train-dev-${suffix}@test.dev`);
    await user(tenantB, 'OWNER', `train-other-${suffix}@test.dev`);
  });
  tokenOwner = await login(`train-owner-${suffix}@test.dev`);
  tokenDeveloper = await login(`train-dev-${suffix}@test.dev`);
  tokenOther = await login(`train-other-${suffix}@test.dev`);
});

afterAll(async () => {
  await runAsSystem('training teardown', () =>
    prisma.tenant.deleteMany({ where: { id: { in: cleanup.tenants } } }),
  );
});

beforeEach(async () => {
  llm.calls = 0;
  await runAsSystem('reset answers', () =>
    prisma.trainedAnswer.deleteMany({ where: { tenantId: tenantA.id } }),
  );
});

describe('trained answers', () => {
  it('answers word for word, without a model, once a pair is saved', async () => {
    const created = await as(tokenOwner)
      .post(url())
      .send({
        question: 'What are your timings?',
        answer: 'We are open 10am–7pm, Monday to Saturday.',
        variations: ['When are you open?'],
      });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    expect(created.body.data).toMatchObject({ status: 'PUBLISHED', source: 'manual' });

    const result = await ask('timmings kya hai');
    expect(result).toMatchObject({
      answer: 'We are open 10am–7pm, Monday to Saturday.',
      answered: true,
      reason: 'trained_answer',
    });
    expect(result.trace.find((entry) => entry.step === 'trained')).toMatchObject({ matched: true });
    expect(llm.calls).toBe(0);

    const variation = await ask('when r u open?');
    expect(variation.reason).toBe('trained_answer');

    const list = await as(tokenOwner).get(url());
    expect(list.body.data.items[0].hits).toBeGreaterThanOrEqual(1);
  });

  it('streams a trained answer as one delta and a done', async () => {
    await as(tokenOwner)
      .post(url())
      .send({ question: 'Is parking available?', answer: 'Yes — free parking at the back.' });
    const events = [];
    await runWithContext({ tenantId: tenantA.id, actorType: 'TENANT_USER', requestId: 'test' }, async () => {
      for await (const event of answerQuestionStream({
        tenantId: tenantA.id,
        agentId: agentA.id,
        question: 'parking available hai kya',
      })) {
        events.push(event);
      }
    });
    expect(events.map((event) => event.type)).toEqual(['delta', 'done']);
    expect(events[1].result).toMatchObject({
      answer: 'Yes — free parking at the back.',
      reason: 'trained_answer',
    });
  });

  it('does not answer a different question, and refuses a duplicate', async () => {
    await as(tokenOwner).post(url()).send({ question: 'What are your timings?', answer: 'Ten to seven.' });
    const other = await ask('What are your timings on Sunday?');
    expect(other.reason).not.toBe('trained_answer');

    const duplicate = await as(tokenOwner)
      .post(url())
      .send({ question: 'what are your timings', answer: 'Again' });
    expect(duplicate.status).toBe(409);
  });

  it('keeps pasted pairs as drafts until they are published', async () => {
    const pasted = await as(tokenOwner).post(`${url()}/bulk`).send({
      text: 'Q: Do you deliver to Pune?\nA: Yes, in two days.\nV: Pune delivery\n\nQ: Do you take UPI?\nA: Yes, every UPI app.\n\nQ: Broken pair with no answer',
    });
    expect(pasted.status, JSON.stringify(pasted.body)).toBe(201);
    expect(pasted.body.data).toMatchObject({ added: 2, skipped: 1, status: 'DRAFT' });

    expect((await ask('Do you deliver to Pune?')).reason).not.toBe('trained_answer');

    // "Test" sees drafts, so a pair can be tried before it goes live.
    const tried = await as(tokenOwner).post(`${url()}/test`).send({ question: 'pune delivery' });
    expect(tried.body.data).toMatchObject({ matched: true, answer: { status: 'DRAFT' } });

    const published = await as(tokenOwner)
      .post(`${url()}/status`)
      .send({ allDrafts: true, status: 'PUBLISHED' });
    expect(published.body.data.updated).toBe(2);
    expect((await ask('Do you deliver to Pune?')).answer).toBe('Yes, in two days.');

    const list = await as(tokenOwner).get(`${url()}?status=PUBLISHED`);
    expect(list.body.data.counts).toEqual({ DRAFT: 0, PUBLISHED: 2 });
  });

  it('imports a CSV and an Excel file, skips repeats, and exports what it can read back', async () => {
    const csv =
      'Question,Answer,Variations\n"Where are you?","MG Road, Pune","Address | Location"\nDo you take UPI?,Yes\nWhere are you?,Again\n';
    const first = await as(tokenOwner)
      .post(`${url()}/import?filename=answers.csv`)
      .set('Content-Type', 'application/octet-stream')
      .send(Buffer.from(csv));
    expect(first.status, JSON.stringify(first.body)).toBe(201);
    expect(first.body.data).toMatchObject({ added: 2, duplicates: 1 });

    const xlsx = makeXlsx([
      {
        name: 'Sheet1',
        rows: [
          ['question', 'answer'],
          ['Do you have a warranty?', 'One year on every product.'],
          ['Do you take UPI?', 'Duplicate'],
        ],
      },
    ]);
    const second = await as(tokenOwner)
      .post(`${url()}/import?filename=answers.xlsx`)
      .set('Content-Type', 'application/octet-stream')
      .send(xlsx);
    expect(second.status, JSON.stringify(second.body)).toBe(201);
    expect(second.body.data).toMatchObject({ added: 1, duplicates: 1 });

    const exported = await as(tokenOwner).get(`${url()}/export`);
    expect(exported.status).toBe(200);
    expect(exported.headers['content-type']).toMatch(/text\/csv/);
    expect(exported.text).toContain('"MG Road, Pune"');
    expect(exported.text).toContain('Address | Location');
    expect(exported.text).toContain('One year on every product.');
  });

  it('edits and deletes a pair', async () => {
    const { body } = await as(tokenOwner).post(url()).send({ question: 'Price?', answer: 'Rs 499' });
    const edited = await as(tokenOwner)
      .patch(`${url()}/${body.data.id}`)
      .send({ answer: 'Rs 599', variations: ['Cost?', 'cost?'] });
    expect(edited.body.data).toMatchObject({ answer: 'Rs 599', variations: ['Cost?'] });
    expect((await as(tokenOwner).del(`${url()}/${body.data.id}`)).status).toBe(200);
    expect((await as(tokenOwner).get(url())).body.data.total).toBe(0);
  });

  it('lets a developer read but not change, and keeps another workspace out', async () => {
    const { body } = await as(tokenOwner).post(url()).send({ question: 'Price?', answer: 'Rs 499' });
    expect((await as(tokenDeveloper).get(url())).status).toBe(200);
    expect((await as(tokenDeveloper).post(url()).send({ question: 'Q', answer: 'A' })).status).toBe(403);

    expect((await as(tokenOther).get(url())).status).toBe(404);
    expect((await as(tokenOther).patch(`${url()}/${body.data.id}`).send({ answer: 'hacked' })).status).toBe(
      404,
    );
    expect((await as(tokenOther).del(`${url()}/${body.data.id}`)).status).toBe(404);
  });
});
