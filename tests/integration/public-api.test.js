import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { hashPassword } from '../../src/lib/crypto.js';
import { prisma } from '../../src/lib/prisma.js';
import { runAsSystem } from '../../src/lib/tenant-scope.js';
import { versionData } from '../helpers/plan-version.js';

/**
 * Phase 26 — the v1 public API (modules 26.01, 26.05, 26.06, 26.09).
 *
 * ## This file is the freeze
 *
 * Module 26.01 says the v1 contract is frozen. A promise in a document is not a
 * freeze; a test that fails when a field changes name is. So most of what
 * follows asserts the **exact key set** of every response, not just that the
 * useful values are present — because the way a frozen API stops being frozen
 * is that somebody adds a column, a presenter grows a field, and an SDK
 * somewhere starts seeing something nobody designed.
 *
 * `toEqual` on a sorted key list, rather than `toMatchObject`, is the whole
 * point: a missing field and an unexpected extra field both fail.
 *
 * ## What else is defended here
 *
 * - **Scopes.** A key issued for chat must not be able to delete documents.
 * - **The agent binding.** A key tied to one agent must not reach another, in
 *   either direction — asking it, or reading its transcripts.
 * - **Tenant isolation**, which the scope layer enforces but which is worth
 *   proving on the surface a stranger can actually reach.
 * - **`answered: false` is a 200.** An agent declining to guess is the product
 *   working. If that were an error status, every SDK would throw on a correct
 *   refusal.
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
        tokensIn: 70,
        tokensOut: 14,
        latencyMs: 2,
        finishReason: 'stop',
      };
    }),
    completeStream: vi.fn(async function* stream({ messages }) {
      llm.calls.push({ messages, streamed: true });
      const next = llm.script.shift();
      if (next === undefined) throw new Error('the test script ran out of replies');
      for (let i = 0; i < next.length; i += 8) {
        yield { delta: next.slice(i, i + 8), model: 'scripted/a', tried: ['scripted/a'] };
      }
      yield { done: true, tokensIn: 70, tokensOut: 14, model: 'scripted/a', tried: ['scripted/a'] };
    }),
  };
});

const { createApp } = await import('../../src/app.js');
const { runIngestionJob } = await import('../../src/services/ingestion.service.js');
await import('../../src/services/parsing.service.js');
const { issueApiKey, API_SCOPES } = await import('../../src/services/api-key.service.js');
const { runWithContext } = await import('../../src/lib/request-context.js');

const app = createApp();
const suffix = Date.now();
const PASSWORD = 'correct-horse-battery-staple';

/** Worded from the seeded passage — the embedding stub has no semantics. */
const REFUND_Q = 'Refunds are accepted within thirty days of delivery to which payment method?';

let plan;
let planVersion;
let tenantA;
let tenantB;
let agentA;
let agentA2;
let agentB;

/** Keys, by what they are for. */
const keys = {};

const cleanup = { tenants: [], plans: [] };

const asTenant = (tenantId, fn) =>
  runWithContext({ tenantId, actorType: 'SYSTEM', requestId: 'public-api-test' }, fn);

/** Every call an SDK would make: a bearer key, no cookies, no session. */
const withKey = (key) => ({
  get: (path) => request(app).get(path).set('Authorization', `Bearer ${key}`),
  post: (path) => request(app).post(path).set('Authorization', `Bearer ${key}`),
  delete: (path) => request(app).delete(path).set('Authorization', `Bearer ${key}`),
});

async function seed(tenantId, agentId, name, passages) {
  const source = await runAsSystem('seed source', () =>
    prisma.dataSource.create({
      data: { tenantId, agentId, type: 'RAW_TEXT', name, status: 'CHUNKING', storageProvider: null },
    }),
  );

  await runAsSystem('seed chunks', () =>
    prisma.knowledgeChunk.createMany({
      data: passages.map((content, index) => ({
        tenantId,
        agentId,
        dataSourceId: source.id,
        chunkIndex: index,
        content,
        contentHash: `${source.id}-${index}`,
        tokenCount: Math.ceil(content.length / 4),
        namespace: `t_${tenantId}:a_${agentId}`,
      })),
    }),
  );

  const job = await runAsSystem('seed job', () =>
    prisma.ingestionJob.create({
      data: {
        tenantId,
        agentId,
        dataSourceId: source.id,
        status: 'QUEUED',
        stage: 'EMBEDDING',
        nextRunAt: new Date(),
      },
    }),
  );

  await runIngestionJob(job.id);
  return source;
}

beforeAll(async () => {
  const passwordHash = await hashPassword(PASSWORD);

  await runAsSystem('public api fixtures', async () => {
    plan = await prisma.plan.create({
      data: { key: `api-plan-${suffix}`, name: 'API Plan', currency: 'INR' },
    });
    cleanup.plans.push(plan.id);

    planVersion = await prisma.planVersion.create({
      data: versionData({
        planId: plan.id,
        version: 1,
        isCurrent: true,
        monthlyPriceMinor: 100_000,
        monthlyMessageQuota: 1000,
        features: { hybrid_search: true, public_api: true },
      }), include: { limits: true },
    });

    const makeTenant = async (label) => {
      const tenant = await prisma.tenant.create({
        data: {
          slug: `api-${label}-${suffix}`,
          name: `API ${label}`,
          status: 'ACTIVE',
          contactEmail: `api-${label}-${suffix}@test.dev`,
        },
      });
      cleanup.tenants.push(tenant.id);

      await prisma.subscription.create({
        data: {
          tenantId: tenant.id,
          planId: plan.id,
          planVersionId: planVersion.id,
          status: 'ACTIVE',
          amountMinor: 100_000,
          currentPeriodStart: new Date(),
          currentPeriodEnd: new Date(Date.now() + 30 * 86_400_000),
        },
      });

      await prisma.tenantUser.create({
        data: {
          tenantId: tenant.id,
          email: `api-${label}-owner-${suffix}@test.dev`,
          passwordHash,
          firstName: 'Api',
          lastName: 'Owner',
          role: 'OWNER',
          status: 'ACTIVE',
        },
      });

      const agent = await prisma.agent.create({
        data: { tenantId: tenant.id, name: `Support ${label}`, slug: 'support', isDefault: true },
      });

      return { tenant, agent };
    };

    ({ tenant: tenantA, agent: agentA } = await makeTenant('a'));
    ({ tenant: tenantB, agent: agentB } = await makeTenant('b'));

    // A second agent in the same workspace: the boundary a bound key must not
    // cross is inside one tenant, not only between two.
    agentA2 = await prisma.agent.create({
      data: { tenantId: tenantA.id, name: 'Sales A', slug: 'sales' },
    });
  });

  await seed(tenantA.id, agentA.id, 'handbook.md', [
    'Refunds are accepted within thirty days of delivery to the original payment method.',
  ]);
  await seed(tenantB.id, agentB.id, 'b-handbook.md', [
    'Tenant B ships only within Ireland and never on public holidays.',
  ]);

  const issue = (tenantId, name, scopes, extra = {}) =>
    asTenant(tenantId, () => issueApiKey({ tenantId, name, type: 'LIVE', scopes, ...extra }));

  keys.full = (
    await issue(tenantA.id, 'Full', [
      API_SCOPES.CHAT,
      API_SCOPES.READ,
      API_SCOPES.TRAIN,
      API_SCOPES.REPORTS,
    ])
  ).key;
  keys.chatOnly = (await issue(tenantA.id, 'Chat only', [API_SCOPES.CHAT])).key;
  keys.test = (await issue(tenantA.id, 'Test', [API_SCOPES.CHAT], { type: 'TEST' })).key;
  keys.readOnly = (await issue(tenantA.id, 'Read only', [API_SCOPES.READ])).key;
  keys.bound = (
    await issue(tenantA.id, 'Bound to sales', [API_SCOPES.CHAT, API_SCOPES.READ], {
      agentId: agentA2.id,
    })
  ).key;
  keys.tenantB = (
    await issue(tenantB.id, 'Tenant B', [API_SCOPES.CHAT, API_SCOPES.READ])
  ).key;
});

afterAll(async () => {
  await runAsSystem('public api teardown', async () => {
    await prisma.tenant.deleteMany({ where: { id: { in: cleanup.tenants } } });
    await prisma.planVersion.deleteMany({ where: { planId: { in: cleanup.plans } } });
    await prisma.plan.deleteMany({ where: { id: { in: cleanup.plans } } });
  });
});

const sortedKeys = (object) => Object.keys(object).sort();

// =============================================================================

describe('getting in', () => {
  it('refuses a request with no credential at all', async () => {
    const res = await request(app).get('/v1/me');

    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe('UNAUTHORIZED');
  });

  it('refuses a made-up key', async () => {
    const res = await withKey('sk_live_not_a_real_key_at_all_1234567890').get('/v1/me');

    expect(res.status).toBe(401);
  });

  it('refuses a revoked key', async () => {
    const issued = await asTenant(tenantA.id, () =>
      issueApiKey({ tenantId: tenantA.id, name: 'Doomed', type: 'LIVE', scopes: [API_SCOPES.READ] }),
    );

    expect((await withKey(issued.key).get('/v1/agents')).status).toBe(200);

    await runAsSystem('revoke', () =>
      prisma.apiKey.update({ where: { id: issued.id }, data: { revokedAt: new Date() } }),
    );

    expect((await withKey(issued.key).get('/v1/agents')).status).toBe(401);
  });

  it('does not turn an unknown path into a 401', async () => {
    /*
     * The public router is mounted at the root. If it applied its
     * authentication with `router.use`, every unmatched path in the whole API
     * would answer 401 — which looks like a broken token and sends somebody
     * hunting through their credentials for a routing mistake.
     */
    const res = await withKey(keys.full).get('/v1/nothing-is-here');

    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe('ROUTE_NOT_FOUND');
  });
});

describe('GET /v1/me', () => {
  it('says what the key is, without needing a scope to ask', async () => {
    // The key with the fewest permissions in the fixture set still gets an
    // answer — this is the endpoint somebody reaches for when nothing works.
    const res = await withKey(keys.chatOnly).get('/v1/me');

    expect(res.status).toBe(200);
    expect(sortedKeys(res.body.data)).toEqual(['key', 'tenant']);
    expect(sortedKeys(res.body.data.key)).toEqual([
      'agentId',
      'expiresAt',
      'id',
      'lastUsedAt',
      'name',
      'rateLimitPerMin',
      'scopes',
      'type',
    ]);
    expect(sortedKeys(res.body.data.tenant)).toEqual(['id', 'name']);

    expect(res.body.data.key.scopes).toEqual(['chat']);
    expect(res.body.data.tenant.id).toBe(tenantA.id);
  });

  it('never returns the key itself', async () => {
    const res = await withKey(keys.full).get('/v1/me');

    expect(JSON.stringify(res.body)).not.toContain(keys.full);
  });
});

describe('a test key (owner request, 2026-12-07)', () => {
  it('gets a fixed reply in the live shape — no model call, no usage, no transcript', async () => {
    const before = await runAsSystem('count', () => prisma.conversation.count({ where: { tenantId: tenantA.id } }));
    const usageBefore = await runAsSystem('count', () => prisma.usageRecord.count({ where: { tenantId: tenantA.id } }));
    const calls = llm.calls.length;

    const res = await withKey(keys.test).post('/v1/chat').send({ question: REFUND_Q });

    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ testMode: true, answered: true, reason: 'test_mode', conversationId: null, citations: [] });
    expect(res.body.data.answer).toMatch(/^I am working!/);
    expect(llm.calls.length).toBe(calls);
    expect(await runAsSystem('count', () => prisma.conversation.count({ where: { tenantId: tenantA.id } }))).toBe(before);
    expect(await runAsSystem('count', () => prisma.usageRecord.count({ where: { tenantId: tenantA.id } }))).toBe(usageBefore);
  });

  it('streams the same events a live answer does', async () => {
    const res = await withKey(keys.test).post('/v1/chat/stream').send({ question: REFUND_Q }).buffer(true).parse((response, done) => {
      let text = '';
      response.on('data', (chunk) => {
        text += chunk;
      });
      response.on('end', () => done(null, text));
    });
    const events = [...res.body.matchAll(/^event: (\w+)/gm)].map((match) => match[1]);
    expect(events).toEqual(['meta', 'delta', 'done']);
    expect(res.body).toContain('I am working!');
  });

  it('a live key still gets the real agent', async () => {
    llm.script = ['Refunds go back to the original payment method. [1]'];
    const res = await withKey(keys.full).post('/v1/chat').send({ question: REFUND_Q });
    expect(res.body.data.testMode).toBe(false);
    expect(res.body.data.answer).toMatch(/original payment method/);
  });
});

describe('POST /v1/chat/stream (Phase 33)', () => {
  /*
   * The event names are the contract the SDK docs teach. They said `token`
   * for three phases while the server sent `delta`, and nothing failed,
   * because no test read this endpoint — so a developer who followed the docs
   * printed nothing at all. This pins the names, and the order.
   */
  it('sends conversation, meta, delta…, done, saved — with the answer in the deltas', async () => {
    llm.script = ['Refunds go back to the original payment method. [1]'];

    const res = await withKey(keys.full)
      .post('/v1/chat/stream')
      .send({ question: REFUND_Q })
      .buffer(true)
      .parse((response, done) => {
        let text = '';
        response.setEncoding('utf8');
        response.on('data', (chunk) => {
          text += chunk;
        });
        response.on('end', () => done(null, text));
      });

    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toContain('text/event-stream');

    const events = res.body
      .split('\n\n')
      .map((block) => block.trim())
      .filter((block) => block && !block.startsWith(':'))
      .map((block) => ({
        type: block.match(/^event: (.+)$/m)?.[1],
        data: JSON.parse(block.match(/^data: (.+)$/m)?.[1] ?? 'null'),
      }));
    const types = events.map((event) => event.type);

    expect(types[0]).toBe('conversation');
    expect(types).toContain('meta');
    expect(types).not.toContain('token');
    expect(types.filter((type) => type === 'delta').length).toBeGreaterThan(0);
    expect(types.slice(-2)).toEqual(['done', 'saved']);

    const streamed = events
      .filter((event) => event.type === 'delta')
      .map((event) => event.data.text)
      .join('');
    expect(streamed).toContain('original payment method');
  });
});

describe('POST /v1/chat', () => {
  it('answers, in the shape the SDKs are built on', async () => {
    llm.script = ['Refunds go back to the original payment method. [1]'];

    const res = await withKey(keys.full).post('/v1/chat').send({ question: REFUND_Q });

    expect(res.status).toBe(200);
    expect(sortedKeys(res.body.data)).toEqual([
      'answer',
      'answered',
      'citations',
      'code',
      'conversationId',
      'description',
      'messageId',
      'reason',
      'testMode',
      'usage',
    ]);
    expect(sortedKeys(res.body.data.usage)).toEqual(['inputTokens', 'model', 'outputTokens']);
    expect(res.body.data.answered).toBe(true);
    expect(res.body.data.answer).toContain('original payment method');

    if (res.body.data.citations.length > 0) {
      expect(sortedKeys(res.body.data.citations[0])).toEqual(['label', 'marker', 'sourceId', 'url']);
    }
  });

  it('records the turn on the API channel, not the widget one', async () => {
    llm.script = ['Yes.'];

    const res = await withKey(keys.full).post('/v1/chat').send({ question: REFUND_Q });

    const conversation = await runAsSystem('read channel', () =>
      prisma.conversation.findUnique({ where: { id: res.body.data.conversationId } }),
    );

    // Otherwise every report that splits by channel is quietly wrong.
    expect(conversation.channel).toBe('API');
  });

  it('continues a thread by the caller’s own id', async () => {
    /*
     * Most integrations already have a thread id — a ticket number, a session.
     * Making them store ours as well is a migration nobody wants to do.
     */
    llm.script = ['First answer.', 'Second answer.'];

    const first = await withKey(keys.full)
      .post('/v1/chat')
      .send({ question: REFUND_Q, externalId: `ticket-${suffix}` });

    const second = await withKey(keys.full)
      .post('/v1/chat')
      .send({ question: REFUND_Q, externalId: `ticket-${suffix}` });

    expect(second.body.data.conversationId).toBe(first.body.data.conversationId);
  });

  it('treats a refusal as a success', async () => {
    /*
     * `answered: false` is the product working. A 4xx here would make every SDK
     * throw on a correct refusal, and every integration would learn to catch
     * and ignore it — which is how a real error gets swallowed later.
     */
    llm.script = ['I could not find that in the documents.'];

    const res = await withKey(keys.full)
      .post('/v1/chat')
      .send({ question: 'What is the airspeed velocity of an unladen swallow?' });

    expect(res.status).toBe(200);
    expect(res.body.data.answered).toBe(false);
    expect(res.body.data.reason).not.toBeUndefined();
  });

  it('refuses an unrecognised field rather than ignoring it', async () => {
    // Somebody who typed `agent_id` finds out now, not after an afternoon of
    // wondering why their agent selection does nothing.
    const res = await withKey(keys.full)
      .post('/v1/chat')
      .send({ question: 'Hello?', agent_id: agentA.id });

    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe('VALIDATION_ERROR');
  });

  it('refuses an empty question', async () => {
    const res = await withKey(keys.full).post('/v1/chat').send({ question: '   ' });

    // 422 throughout: the body parsed, it just was not acceptable. That is the
    // platform's convention on every other surface, and an SDK with one error
    // path should not meet a second one here.
    expect(res.status).toBe(422);
  });
});

describe('scopes', () => {
  it('lets a chat key chat', async () => {
    llm.script = ['Sure.'];
    const res = await withKey(keys.chatOnly).post('/v1/chat').send({ question: REFUND_Q });

    expect(res.status).toBe(200);
  });

  it('does not let a chat key read transcripts', async () => {
    const res = await withKey(keys.chatOnly).get('/v1/conversations');

    expect(res.status).toBe(403);
    expect(res.body.error.message).toContain('read');
  });

  it('does not let a chat key delete a document', async () => {
    /*
     * The one that matters. A key in a compromised website must not be able to
     * destroy the customer's knowledge base.
     */
    const source = await seed(tenantA.id, agentA.id, 'deletable.md', ['Anything at all.']);

    const res = await withKey(keys.chatOnly).delete(`/v1/documents/${source.id}`);

    expect(res.status).toBe(403);

    const still = await runAsSystem('confirm survival', () =>
      prisma.dataSource.findUnique({ where: { id: source.id } }),
    );
    expect(still.deletedAt).toBeNull();
  });

  it('does not let a read key ask a question', async () => {
    const res = await withKey(keys.readOnly).post('/v1/chat').send({ question: REFUND_Q });

    expect(res.status).toBe(403);
  });

  it('does not let a read key close a conversation', async () => {
    // Closing writes. A reporting key that could end a live conversation would
    // be a surprising kind of read-only.
    llm.script = ['Fine.'];
    const created = await withKey(keys.full).post('/v1/chat').send({ question: REFUND_Q });

    const res = await withKey(keys.readOnly)
      .post(`/v1/conversations/${created.body.data.conversationId}/close`)
      .send({});

    expect(res.status).toBe(403);
  });

  it('refuses a dashboard session outright', async () => {
    /*
     * A JWT is not an API key. Accepting one would let somebody build an
     * integration on a credential that expires in fifteen minutes.
     */
    const login = await request(app)
      .post('/v1/auth/login')
      .send({ email: `api-a-owner-${suffix}@test.dev`, password: PASSWORD });

    const res = await request(app)
      .get('/v1/agents')
      .set('Authorization', `Bearer ${login.body.accessToken}`);

    expect(res.status).toBe(401);
  });
});

describe('a key bound to one agent', () => {
  it('sees only that agent', async () => {
    const res = await withKey(keys.bound).get('/v1/agents');

    expect(res.status).toBe(200);
    expect(res.body.data).toHaveLength(1);
    expect(res.body.data[0].id).toBe(agentA2.id);
    expect(sortedKeys(res.body.data[0])).toEqual([
      'createdAt',
      'description',
      'id',
      'isDefault',
      'name',
      'status',
    ]);
  });

  it('is refused when it names a different agent', async () => {
    const res = await withKey(keys.bound)
      .post('/v1/chat')
      .send({ question: REFUND_Q, agentId: agentA.id });

    expect(res.status).toBe(403);
  });

  it('cannot read another agent’s transcript in its own workspace', async () => {
    llm.script = ['Something.'];
    const created = await withKey(keys.full).post('/v1/chat').send({ question: REFUND_Q });

    const res = await withKey(keys.bound).get(
      `/v1/conversations/${created.body.data.conversationId}`,
    );

    // 404, not 403: confirming the thread exists would already be a leak.
    expect(res.status).toBe(404);
  });
});

describe('tenant isolation', () => {
  it('cannot read another customer’s conversation', async () => {
    llm.script = ['A answer.'];
    const created = await withKey(keys.full).post('/v1/chat').send({ question: REFUND_Q });

    const res = await withKey(keys.tenantB).get(
      `/v1/conversations/${created.body.data.conversationId}`,
    );

    expect(res.status).toBe(404);
  });

  it('lists only its own agents', async () => {
    const res = await withKey(keys.tenantB).get('/v1/agents');

    expect(res.status).toBe(200);
    expect(res.body.data.map((agent) => agent.id)).toEqual([agentB.id]);
  });
});

describe('conversations', () => {
  it('lists in a frozen shape', async () => {
    llm.script = ['Listed.'];
    await withKey(keys.full).post('/v1/chat').send({ question: REFUND_Q });

    const res = await withKey(keys.full).get('/v1/conversations?limit=5');

    expect(res.status).toBe(200);
    expect(res.body.data.length).toBeGreaterThan(0);
    expect(sortedKeys(res.body.data[0])).toEqual([
      'agentId',
      'channel',
      'endedAt',
      'externalId',
      'id',
      'messageCount',
      'rating',
      'startedAt',
      'status',
      'updatedAt',
    ]);
  });

  it('returns the messages, in a frozen shape', async () => {
    llm.script = ['With messages.'];
    const created = await withKey(keys.full).post('/v1/chat').send({ question: REFUND_Q });

    const res = await withKey(keys.full).get(
      `/v1/conversations/${created.body.data.conversationId}`,
    );

    expect(res.status).toBe(200);
    expect(res.body.data.messages.length).toBeGreaterThanOrEqual(2);
    expect(sortedKeys(res.body.data.messages[0])).toEqual([
      'citations',
      'content',
      'createdAt',
      'id',
      'role',
    ]);
  });

  it('closes a thread and returns the whole conversation', async () => {
    /*
     * `closeConversation` selects four columns for its own purposes. Returning
     * that directly would give a public response with half its fields missing.
     */
    llm.script = ['Closing.'];
    const created = await withKey(keys.full).post('/v1/chat').send({ question: REFUND_Q });

    const res = await withKey(keys.full)
      .post(`/v1/conversations/${created.body.data.conversationId}/close`)
      .send({});

    expect(res.status).toBe(200);
    expect(res.body.data.status).toBe('CLOSED');
    expect(res.body.data.agentId).toBe(agentA.id);
    expect(res.body.data.channel).toBe('API');
    expect(res.body.data.endedAt).not.toBeNull();
  });

  it('refuses an id that is not a uuid', async () => {
    const res = await withKey(keys.full).get('/v1/conversations/not-a-uuid');

    expect(res.status).toBe(422);
  });
});

describe('documents', () => {
  it('adds one from text and reports it as queued, not ready', async () => {
    /*
     * 202, not 201. Parsing, chunking and embedding happen afterwards — a 201
     * would tell a caller their content was ready to ask about, and the next
     * question would prove it wrong.
     */
    const res = await withKey(keys.full).post('/v1/documents').send({
      title: 'Delivery policy',
      content: '# Delivery\n\nWe deliver Monday to Saturday, everywhere in India.',
    });

    expect(res.status).toBe(202);
    expect(sortedKeys(res.body.data)).toEqual([
      'agentId',
      'chunkCount',
      'createdAt',
      'id',
      'name',
      'sizeBytes',
      'sourceUrl',
      'status',
      'statusMessage',
      'type',
      'updatedAt',
    ]);
    expect(res.body.data.type).toBe('RAW_TEXT');
  });

  it('stores each of several documents added at once under its own name (Phase 32 regression)', async () => {
    /*
     * This read `prepared.id` where the field is `dataSourceId`. Undefined, so
     * every lookup matched whichever pending upload came first: one at a time
     * that was the right one, five at once it was not — text written under
     * the wrong document, and the wrong document returned.
     */
    const titles = ['Concurrent one', 'Concurrent two', 'Concurrent three', 'Concurrent four', 'Concurrent five'];
    const responses = await Promise.all(
      titles.map((title) =>
        withKey(keys.full)
          .post('/v1/documents')
          .send({ title, content: `This document is called ${title} and nothing else.` }),
      ),
    );

    expect(responses.map((res) => res.status)).toEqual(titles.map(() => 202));
    expect(new Set(responses.map((res) => res.body.data.id)).size).toBe(titles.length);
    responses.forEach((res, index) => {
      expect(res.body.data.name).toBe(`${titles[index].toLowerCase().replace(/ /g, '-')}.md`);
      expect(res.body.data.sizeBytes).toBe(Buffer.byteLength(`This document is called ${titles[index]} and nothing else.`));
    });
  });

  it('lists them', async () => {
    const res = await withKey(keys.full).get('/v1/documents?limit=10');

    expect(res.status).toBe(200);
    expect(res.body.data.length).toBeGreaterThan(0);
    expect(sortedKeys(res.body.data[0])).toEqual([
      'agentId',
      'chunkCount',
      'createdAt',
      'id',
      'name',
      'sizeBytes',
      'sourceUrl',
      'status',
      'statusMessage',
      'type',
      'updatedAt',
    ]);
  });

  it('removes one', async () => {
    const source = await seed(tenantA.id, agentA.id, 'to-remove.md', ['Removable content.']);

    const res = await withKey(keys.full).delete(`/v1/documents/${source.id}`);

    expect(res.status).toBe(200);
    expect(res.body.data).toEqual({ id: source.id, deleted: true });

    const gone = await runAsSystem('confirm removal', () =>
      prisma.dataSource.findUnique({ where: { id: source.id } }),
    );
    expect(gone.deletedAt).not.toBeNull();
  });

  it('will not remove another customer’s document', async () => {
    const source = await seed(tenantB.id, agentB.id, 'b-private.md', ['Tenant B only.']);

    const res = await withKey(keys.full).delete(`/v1/documents/${source.id}`);

    expect(res.status).toBe(404);

    const still = await runAsSystem('confirm survival', () =>
      prisma.dataSource.findUnique({ where: { id: source.id } }),
    );
    expect(still.deletedAt).toBeNull();
  });
});

describe('GET /v1/usage', () => {
  it('reports the month, and distinguishes unmetered from zero', async () => {
    const res = await withKey(keys.full).get('/v1/usage');

    expect(res.status).toBe(200);
    expect(sortedKeys(res.body.data)).toEqual(['metrics', 'periodEnd', 'periodStart', 'plan']);
    expect(sortedKeys(res.body.data.metrics.messages)).toEqual(['limit', 'remaining', 'used']);

    // The plan sets a message quota, so this one is metered.
    expect(res.body.data.metrics.messages.limit).toBe(1000);
    expect(res.body.data.metrics.messages.used).toBeGreaterThan(0);
  });

  it('needs the reports scope', async () => {
    const res = await withKey(keys.readOnly).get('/v1/usage');

    expect(res.status).toBe(403);
  });
});

describe('the error envelope (module 26.05)', () => {
  /*
   * Every failure, whatever caused it, has to look the same. An SDK has one
   * error path; a response that skipped the envelope would be the one that
   * crashes it.
   */
  const cases = [
    ['no credential', () => request(app).get('/v1/usage'), 401],
    ['a missing scope', () => withKey(keys.readOnly).get('/v1/usage'), 403],
    ['a bad body', () => withKey(keys.full).post('/v1/chat').send({}), 422],
    ['an unknown record', () => withKey(keys.full).get(`/v1/conversations/${crypto.randomUUID()}`), 404],
    ['an unknown route', () => withKey(keys.full).get('/v1/not-a-route'), 404],
  ];

  it.each(cases)('is the same shape for %s', async (_label, call, expected) => {
    const res = await call();

    expect(res.status).toBe(expected);
    expect(sortedKeys(res.body)).toEqual(['error']);
    expect(res.body.error).toMatchObject({
      code: expect.any(String),
      message: expect.any(String),
    });
    // Present and null, rather than absent, so a client can read it blindly.
    expect(res.body.error).toHaveProperty('details');
    expect(res.body.error).toHaveProperty('requestId');
  });

  it('never leaks a stack trace to a caller', async () => {
    const res = await withKey(keys.full).get('/v1/conversations/not-a-uuid');

    expect(res.body.error.message).not.toContain('at ');
    expect(res.body.error.message).not.toContain('node_modules');
  });
});
