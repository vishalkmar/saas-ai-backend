import request from 'supertest';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { hashPassword } from '../../src/lib/crypto.js';
import { prisma } from '../../src/lib/prisma.js';
import { runAsSystem } from '../../src/lib/tenant-scope.js';

/**
 * Phase 20, modules 20.08 and 20.09 — the chat engine, streamed.
 *
 * ## The test this file exists for
 *
 * **A restricted topic must never reach the wire, not even for a moment.**
 *
 * Non-streaming guardrails are easy: check the finished answer. Streaming has
 * no finished answer, so the obvious implementation emits tokens as they come
 * and sends a "discard that" event when a restricted word appears — by which
 * point the restricted word has been displayed to the person it was being kept
 * from. For a restriction that exists because saying the thing is a legal
 * problem, "briefly" is not a defence.
 *
 * So the assertions below are on the **concatenation of every delta actually
 * sent**, not on the final answer. A hold-back that fails would still produce a
 * correct final result and a completely wrong stream.
 *
 * The chat model is scripted so a restricted answer, a refusal and a mid-stream
 * collapse can be produced deliberately; retrieval, pgvector, the routes and
 * persistence are real.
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
 * The scripted model.
 *
 * `script` is a queue. A string is an answer, delivered a few characters at a
 * time so the hold-back is genuinely exercised — a fake that emits the whole
 * answer in one chunk would pass a broken implementation. An `Error` is thrown,
 * and `{ chunks, then }` throws part-way through, which is how a provider
 * really dies.
 */
const llm = vi.hoisted(() => ({ script: [], calls: [], yielded: 0 }));

vi.mock('../../src/lib/llm.js', async (importOriginal) => {
  const actual = await importOriginal();

  const nextReply = () => {
    const next = llm.script.shift();
    if (next === undefined) throw new Error('the test script ran out of replies');
    return next;
  };

  return {
    ...actual,
    llmCapability: () => ({ available: true, models: ['scripted/a'], reason: null }),

    complete: vi.fn(async ({ messages, temperature, maxTokens }) => {
      llm.calls.push({ messages, temperature, maxTokens });
      const next = nextReply();
      if (next instanceof Error) throw next;

      return {
        text: typeof next === 'string' ? next : next.chunks.join(''),
        model: 'scripted/a',
        tried: ['scripted/a'],
        tokensIn: 100,
        tokensOut: 20,
        latencyMs: 4,
        finishReason: 'stop',
      };
    }),

    completeStream: vi.fn(async function* stream({ messages, temperature, maxTokens, signal }) {
      llm.calls.push({ messages, temperature, maxTokens, streamed: true });

      const next = nextReply();
      if (next instanceof Error) throw next;

      const text = typeof next === 'string' ? next : next.chunks.join('');
      const failAfter = typeof next === 'object' ? next.then : null;

      // Five characters at a time: small enough that a topic straddles chunks.
      for (let i = 0; i < text.length; i += 5) {
        if (signal?.aborted) return;
        llm.yielded += 1;
        yield { delta: text.slice(i, i + 5), model: 'scripted/a', tried: ['scripted/a'] };
      }

      if (failAfter) throw failAfter;
      yield { done: true, tokensIn: 100, tokensOut: 20, model: 'scripted/a', tried: ['scripted/a'] };
    }),
  };
});

const { createApp } = await import('../../src/app.js');
const { runIngestionJob } = await import('../../src/services/ingestion.service.js');
await import('../../src/services/parsing.service.js');
const { askStream, ask, rateMessage } = await import('../../src/services/conversation.service.js');
const { runWithContext } = await import('../../src/lib/request-context.js');

const app = createApp();
const suffix = Date.now();
const PASSWORD = 'correct-horse-battery-staple';

/** Worded from the seeded passage — the embedding stub has no semantics. */
const REFUND_Q = 'Refunds are accepted within thirty days of delivery to which payment method?';

let plan;
let planVersion;
let tenantA;
let ownerA;
let agentA;
let agentB;

const cleanup = { tenants: [], plans: [] };

const scriptReplies = (...replies) => {
  llm.script = replies;
  llm.calls = [];
  llm.yielded = 0;
};

const login = async (email) => {
  const res = await request(app).post('/v1/auth/login').send({ email, password: PASSWORD });
  expect(res.status).toBe(200);
  return res.body.accessToken;
};

const as = (token) => ({
  get: (path) => request(app).get(path).set('Authorization', `Bearer ${token}`),
  post: (path) => request(app).post(path).set('Authorization', `Bearer ${token}`),
});

const asTenant = (tenantId, fn) =>
  runWithContext({ tenantId, actorType: 'TENANT_USER', requestId: 'test' }, fn);

/** Collect a stream into the events it produced, in order. */
async function collect(generator) {
  const events = [];
  for await (const event of generator) events.push(event);

  return {
    events,
    types: events.map((event) => event.type),
    /** Exactly what a reader would have seen appear on screen. */
    streamed: events
      .filter((event) => event.type === 'delta')
      .map((event) => event.text)
      .join(''),
    result: events.find((event) => event.type === 'done')?.result ?? null,
    conversationId: events.find((event) => event.type === 'conversation')?.conversationId ?? null,
  };
}

/**
 * Run a stream to completion inside the tenant context.
 *
 * The wrapping matters. An async generator's body does not begin until its
 * first `next()`, so `runWithContext(ctx, () => askStream(...))` hands back a
 * generator with the context already unwound — and every query inside it then
 * runs unscoped. Iterating *inside* the context is what the route does, and
 * what this reproduces.
 */
const streamAs = (tenantId, params) => asTenant(tenantId, () => collect(askStream(params)));

/** Parse a raw SSE body into typed events. */
function parseSse(body) {
  return body
    .split('\n\n')
    .map((block) => block.trim())
    .filter((block) => block && !block.startsWith(':'))
    .map((block) => {
      const type = block.match(/^event: (.+)$/m)?.[1];
      const data = block.match(/^data: (.+)$/m)?.[1];
      return { type, data: data ? JSON.parse(data) : null };
    });
}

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
}

/** Publish a persona and point the agent at it. */
async function publishPersona(tenantId, agentId, overrides = {}) {
  const config = await runAsSystem('publish persona', () =>
    prisma.systemPromptConfig.create({
      data: {
        tenantId,
        agentId,
        version: 1,
        isPublished: true,
        personaName: 'Nina',
        systemPrompt: 'You are Nina, the support assistant for Northwind Tools.',
        fallbackMessage: 'I do not have that. Email support@northwind.example.',
        ...overrides,
      },
    }),
  );

  await runAsSystem('point at it', () =>
    prisma.agent.update({ where: { id: agentId }, data: { livePromptConfigId: config.id } }),
  );

  return config;
}

beforeAll(async () => {
  const passwordHash = await hashPassword(PASSWORD);

  await runAsSystem('chat fixtures', async () => {
    plan = await prisma.plan.create({
      data: { key: `chat-plan-${suffix}`, name: 'Chat Plan', currency: 'INR' },
    });
    cleanup.plans.push(plan.id);

    planVersion = await prisma.planVersion.create({
      data: {
        planId: plan.id,
        version: 1,
        isCurrent: true,
        monthlyPriceMinor: 100_000,
        features: { hybrid_search: true },
      },
    });

    const makeTenant = async (label) => {
      const tenant = await prisma.tenant.create({
        data: {
          slug: `chat-${label}-${suffix}`,
          name: `Chat ${label}`,
          status: 'ACTIVE',
          contactEmail: `chat-${label}-${suffix}@test.dev`,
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

      const owner = await prisma.tenantUser.create({
        data: {
          tenantId: tenant.id,
          email: `chat-${label}-owner-${suffix}@test.dev`,
          passwordHash,
          firstName: 'Chat',
          lastName: 'Owner',
          role: 'OWNER',
          status: 'ACTIVE',
        },
      });

      const agent = await prisma.agent.create({
        data: { tenantId: tenant.id, name: 'Support', slug: 'support' },
      });

      return { tenant, owner, agent };
    };

    ({ tenant: tenantA, owner: ownerA, agent: agentA } = await makeTenant('a'));
    ({ agent: agentB } = await makeTenant('b'));
  });

  await seed(tenantA.id, agentA.id, 'handbook.md', [
    'Refunds are accepted within thirty days of delivery to the original payment method.',
    'Damaged goods may be returned at any time with no deadline whatsoever.',
  ]);
});

afterAll(async () => {
  await runAsSystem('chat teardown', async () => {
    await prisma.tenant.deleteMany({ where: { id: { in: cleanup.tenants } } });
    await prisma.planVersion.deleteMany({ where: { planId: { in: cleanup.plans } } });
    await prisma.plan.deleteMany({ where: { id: { in: cleanup.plans } } });
  });
});

beforeEach(() => {
  llm.script = [];
  llm.calls = [];
  llm.yielded = 0;
});

afterEach(async () => {
  const leftover = llm.script.length;
  llm.script = [];

  await runAsSystem('reset', async () => {
    await prisma.agent.updateMany({
      where: { tenantId: { in: cleanup.tenants } },
      data: { livePromptConfigId: null },
    });
    await prisma.systemPromptConfig.deleteMany({ where: { tenantId: { in: cleanup.tenants } } });
    await prisma.conversation.deleteMany({ where: { tenantId: { in: cleanup.tenants } } });
  });

  // Asserted last: a leftover reply means a test did not exercise the path it
  // claimed to, but finding that out must not also break the next test.
  expect(leftover).toBe(0);
});

// =============================================================================
//  Streaming, when everything goes right
// =============================================================================

describe('streaming an answer', () => {
  it('delivers the answer in pieces and finishes with the whole thing', async () => {
    scriptReplies('Refunds are accepted within thirty days of delivery [1].');

    const run = await streamAs(tenantA.id, { tenantId: tenantA.id, agentId: agentA.id, question: REFUND_Q });

    // More than one delta: proof it streamed rather than sending one lump.
    expect(run.events.filter((event) => event.type === 'delta').length).toBeGreaterThan(1);
    expect(run.streamed).toBe('Refunds are accepted within thirty days of delivery [1].');
    expect(run.result.answer).toBe(run.streamed);
    expect(run.result.answered).toBe(true);
    expect(run.result.citations).toHaveLength(1);
  });

  it('announces the conversation before the first token', async () => {
    scriptReplies('Refunds are accepted within thirty days [1].');

    const run = await streamAs(tenantA.id, { tenantId: tenantA.id, agentId: agentA.id, question: REFUND_Q });

    // So a client can render the thread and enable feedback before the answer.
    expect(run.types[0]).toBe('conversation');
    expect(run.types.indexOf('conversation')).toBeLessThan(run.types.indexOf('delta'));
    expect(run.types.at(-1)).toBe('saved');
  });

  it('records the turn once the stream is finished', async () => {
    scriptReplies('Refunds are accepted within thirty days of delivery [1].');

    const run = await streamAs(tenantA.id, { tenantId: tenantA.id, agentId: agentA.id, question: REFUND_Q });

    const messages = await runAsSystem('read', () =>
      prisma.message.findMany({
        where: { conversationId: run.conversationId },
        orderBy: { createdAt: 'asc' },
      }),
    );

    expect(messages.map((message) => message.role)).toEqual(['USER', 'ASSISTANT']);
    // The whole answer, not a truncated one — a half-written message would come
    // back as history and be replayed to the model as something it had said.
    expect(messages[1].content).toBe(run.streamed);
    expect(messages[1].citations).toHaveLength(1);
  });

  it('carries the persona into the streamed call', async () => {
    await publishPersona(tenantA.id, agentA.id, { personaName: 'Nina', tone: 'brisk' });
    scriptReplies('Refunds are accepted within thirty days [1].');

    await streamAs(tenantA.id, { tenantId: tenantA.id, agentId: agentA.id, question: REFUND_Q });

    expect(llm.calls.at(-1).streamed).toBe(true);
    expect(llm.calls.at(-1).messages[0].content).toContain('Nina');
  });
});

// =============================================================================
//  The reason this file exists
// =============================================================================

describe('a restricted topic never reaches the wire', () => {
  it('sends nothing at all when the topic is early in the answer', async () => {
    await publishPersona(tenantA.id, agentA.id, { restrictedTopics: ['margin'] });
    scriptReplies('Our margin on that product line is eleven per cent [1].');

    const run = await streamAs(tenantA.id, { tenantId: tenantA.id, agentId: agentA.id, question: REFUND_Q });

    expect(run.streamed).toBe('');
    expect(run.result.reason).toBe('restricted_topic');
    expect(run.result.answer).toBe('I do not have that. Email support@northwind.example.');
  });

  it('sends nothing containing the topic when it appears late', async () => {
    /*
     * The hard case. The answer opens innocently, so tokens are legitimately
     * released, and the restricted word arrives afterwards. An implementation
     * that emits first and retracts later passes every other test in this file
     * and fails this one.
     */
    await publishPersona(tenantA.id, agentA.id, { restrictedTopics: ['margin'] });
    scriptReplies(
      'Refunds are accepted within thirty days of delivery, and our margin on that is thin [1].',
    );

    const run = await streamAs(tenantA.id, { tenantId: tenantA.id, agentId: agentA.id, question: REFUND_Q });

    expect(run.streamed).not.toContain('margin');
    expect(run.streamed).not.toContain('margi');
    expect(run.result.reason).toBe('restricted_topic');
    // Something was released before the topic appeared, so the client is told
    // to drop it rather than leave half a sentence above the fallback.
    expect(run.result.replace).toBe(true);
  });

  it('stops the model as soon as it has decided', async () => {
    await publishPersona(tenantA.id, agentA.id, { restrictedTopics: ['margin'] });
    scriptReplies(`Our margin is thin. ${'and so on, at length. '.repeat(40)}`);

    await streamAs(tenantA.id, { tenantId: tenantA.id, agentId: agentA.id, question: REFUND_Q });

    /*
     * Nobody should be billed for tokens nobody will read. The answer is over
     * 800 characters — more than 160 chunks — and generation must stop within a
     * few of the restricted word appearing.
     */
    expect(llm.yielded).toBeLessThan(20);
  });

  it('holds nothing back when nothing is restricted', async () => {
    await publishPersona(tenantA.id, agentA.id, { restrictedTopics: [] });
    scriptReplies('Refunds are accepted within thirty days of delivery [1].');

    const run = await streamAs(tenantA.id, { tenantId: tenantA.id, agentId: agentA.id, question: REFUND_Q });

    // The customer who configures no restriction pays no latency for one.
    expect(run.streamed).toBe('Refunds are accepted within thirty days of delivery [1].');
  });

  it('blocks a restricted question without calling the model', async () => {
    await publishPersona(tenantA.id, agentA.id, { restrictedTopics: ['competitor pricing'] });

    const run = await streamAs(tenantA.id, {
          tenantId: tenantA.id,
          agentId: agentA.id,
          question: 'What about competitor pricing on refunds?',
        });

    expect(run.streamed).toBe('');
    expect(run.result.reason).toBe('restricted_topic');
    expect(llm.calls).toHaveLength(0);
  });
});

describe('a refusal never reaches the wire either', () => {
  it('shows the fallback rather than the refusal token', async () => {
    await publishPersona(tenantA.id, agentA.id);
    scriptReplies('NO_ANSWER — the documents do not cover that at all.');

    const run = await streamAs(tenantA.id, { tenantId: tenantA.id, agentId: agentA.id, question: REFUND_Q });

    // "NO_ANSWER" appearing on a customer's screen is the machinery leaking.
    expect(run.streamed).toBe('');
    expect(run.result.reason).toBe('model_declined');
    expect(run.result.answer).toBe('I do not have that. Email support@northwind.example.');
    expect(run.result.replace).toBe(false);
  });

  it('does not mistake an answer that mentions the token for a refusal', async () => {
    scriptReplies('The policy document does not use a NO_ANSWER token anywhere [1].');

    const run = await streamAs(tenantA.id, { tenantId: tenantA.id, agentId: agentA.id, question: REFUND_Q });

    expect(run.result.answered).toBe(true);
    expect(run.streamed).toContain('NO_ANSWER token');
  });
});

describe('when generation goes wrong', () => {
  it('falls back when the model never starts', async () => {
    await publishPersona(tenantA.id, agentA.id);
    scriptReplies(new Error('every model failed'));

    const run = await streamAs(tenantA.id, { tenantId: tenantA.id, agentId: agentA.id, question: REFUND_Q });

    expect(run.streamed).toBe('');
    expect(run.result.reason).toBe('generation_failed');
    expect(run.result.answer).toBe('I do not have that. Email support@northwind.example.');
  });

  it('falls back when the model dies part-way through', async () => {
    await publishPersona(tenantA.id, agentA.id);
    scriptReplies({
      chunks: ['Refunds are accepted within thirty days and then'],
      then: new Error('the connection dropped'),
    });

    const run = await streamAs(tenantA.id, { tenantId: tenantA.id, agentId: agentA.id, question: REFUND_Q });

    /*
     * Tokens were already released, so they cannot be unsent. The turn is
     * recorded as the failure it was rather than as a truncated answer that
     * reads like a complete one.
     */
    expect(run.streamed).not.toBe('');
    expect(run.result.reason).toBe('generation_failed');
    expect(run.result.answered).toBe(false);
  });

  it('streams the fallback when nothing was retrieved', async () => {
    await publishPersona(tenantA.id, agentA.id);

    // No script: reaching the model at all fails this test.
    const run = await streamAs(tenantA.id, {
          tenantId: tenantA.id,
          agentId: agentA.id,
          question: 'Which zirconium bearings does the Reykjavik plant press?',
        });

    expect(run.result.reason).toBe('no_context');
    expect(run.result.answer).toBe('I do not have that. Email support@northwind.example.');
    expect(llm.calls).toHaveLength(0);
  });
});

// =============================================================================
//  Feedback (module 20.07)
// =============================================================================

describe('feedback', () => {
  it('records a verdict on one answer', async () => {
    scriptReplies('Refunds take thirty days of delivery [1].');

    const answered = await asTenant(tenantA.id, () =>
      ask({ tenantId: tenantA.id, agentId: agentA.id, question: REFUND_Q }),
    );

    const token = await login(ownerA.email);
    const res = await as(token)
      .post(`/v1/tenant/messages/${answered.messageId}/feedback`)
      .send({ feedback: 'NEGATIVE', comment: 'It missed the exchange policy.' });

    expect(res.status).toBe(200);
    expect(res.body.data.feedback).toBe('NEGATIVE');
    // The reason is worth ten thumbs-down without one.
    expect(res.body.data.meta.feedbackComment).toBe('It missed the exchange policy.');
  });

  it('lets a mis-click be undone', async () => {
    scriptReplies('Refunds take thirty days of delivery [1].');

    const answered = await asTenant(tenantA.id, () =>
      ask({ tenantId: tenantA.id, agentId: agentA.id, question: REFUND_Q }),
    );

    const token = await login(ownerA.email);
    await as(token).post(`/v1/tenant/messages/${answered.messageId}/feedback`).send({ feedback: 'POSITIVE' });

    const cleared = await as(token)
      .post(`/v1/tenant/messages/${answered.messageId}/feedback`)
      .send({ feedback: null });

    expect(cleared.body.data.feedback).toBeNull();
  });

  it('refuses to rate the question', async () => {
    scriptReplies('Refunds take thirty days of delivery [1].');

    const answered = await asTenant(tenantA.id, () =>
      ask({ tenantId: tenantA.id, agentId: agentA.id, question: REFUND_Q }),
    );

    const question = await runAsSystem('find the question', () =>
      prisma.message.findFirst({
        where: { conversationId: answered.conversationId, role: 'USER' },
      }),
    );

    // Rating your own question would quietly pollute the answer-quality numbers.
    await expect(
      asTenant(tenantA.id, () => rateMessage(tenantA.id, question.id, 'POSITIVE')),
    ).rejects.toThrow(/cannot be rated/i);
  });

  it('rates the visit as a whole, separately', async () => {
    scriptReplies('Refunds take thirty days of delivery [1].');

    const answered = await asTenant(tenantA.id, () =>
      ask({ tenantId: tenantA.id, agentId: agentA.id, question: REFUND_Q }),
    );

    const token = await login(ownerA.email);
    const res = await as(token)
      .post(`/v1/tenant/conversations/${answered.conversationId}/rating`)
      .send({ rating: 4, comment: 'Sorted, eventually.' });

    expect(res.status).toBe(200);
    expect(res.body.data.rating).toBe(4);
  });

  it('rejects a rating outside the scale', async () => {
    scriptReplies('Refunds take thirty days of delivery [1].');

    const answered = await asTenant(tenantA.id, () =>
      ask({ tenantId: tenantA.id, agentId: agentA.id, question: REFUND_Q }),
    );

    const token = await login(ownerA.email);
    const res = await as(token)
      .post(`/v1/tenant/conversations/${answered.conversationId}/rating`)
      .send({ rating: 9 });

    expect(res.status).toBe(422);
  });

  it('will not rate another workspace’s message', async () => {
    scriptReplies('Refunds take thirty days of delivery [1].');

    const answered = await asTenant(tenantA.id, () =>
      ask({ tenantId: tenantA.id, agentId: agentA.id, question: REFUND_Q }),
    );

    await expect(
      asTenant(cleanup.tenants[1], () =>
        rateMessage(cleanup.tenants[1], answered.messageId, 'POSITIVE'),
      ),
    ).rejects.toThrow(/not found/i);
  });
});

describe('closing a conversation', () => {
  it('records when it ended and how long it lasted', async () => {
    scriptReplies('Refunds take thirty days of delivery [1].');

    const answered = await asTenant(tenantA.id, () =>
      ask({ tenantId: tenantA.id, agentId: agentA.id, question: REFUND_Q }),
    );

    const token = await login(ownerA.email);
    const res = await as(token).post(`/v1/tenant/conversations/${answered.conversationId}/close`);

    expect(res.status).toBe(200);
    expect(res.body.data.status).toBe('CLOSED');
    expect(res.body.data.endedAt).toBeTruthy();
    expect(res.body.data.callDurationSeconds).toBeGreaterThanOrEqual(0);
  });

  it('is idempotent', async () => {
    scriptReplies('Refunds take thirty days of delivery [1].');

    const answered = await asTenant(tenantA.id, () =>
      ask({ tenantId: tenantA.id, agentId: agentA.id, question: REFUND_Q }),
    );

    const token = await login(ownerA.email);
    const first = await as(token).post(`/v1/tenant/conversations/${answered.conversationId}/close`);
    const second = await as(token).post(`/v1/tenant/conversations/${answered.conversationId}/close`);

    // Closing twice must not move the end time and inflate the duration.
    expect(second.status).toBe(200);
    expect(new Date(second.body.data.endedAt).getTime()).toBe(
      new Date(first.body.data.endedAt).getTime(),
    );
  });
});

// =============================================================================
//  Over HTTP
// =============================================================================

describe('the streaming endpoint', () => {
  it('sends a well-formed event stream', async () => {
    scriptReplies('Refunds are accepted within thirty days of delivery [1].');

    const token = await login(ownerA.email);
    const res = await as(token)
      .post('/v1/tenant/chat/stream')
      .send({ agentId: agentA.id, question: REFUND_Q });

    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toMatch(/text\/event-stream/);
    // Without this a buffering proxy holds the whole answer and delivers it in
    // one lump — streaming that works locally and not once deployed.
    expect(res.headers['x-accel-buffering']).toBe('no');

    const events = parseSse(res.text);
    const deltas = events.filter((event) => event.type === 'delta');

    expect(events[0].type).toBe('conversation');
    expect(deltas.length).toBeGreaterThan(1);
    expect(deltas.map((event) => event.data.text).join('')).toBe(
      'Refunds are accepted within thirty days of delivery [1].',
    );
    expect(events.find((event) => event.type === 'done').data.result.answered).toBe(true);
  });

  it('survives an answer containing newlines', async () => {
    // A raw newline inside a `data:` line ends the event early and splits one
    // message into two malformed ones. Answers contain newlines constantly.
    scriptReplies('Refunds within thirty days.\n\n- To the original method\n- No exceptions [1]');

    const token = await login(ownerA.email);
    const res = await as(token)
      .post('/v1/tenant/chat/stream')
      .send({ agentId: agentA.id, question: REFUND_Q });

    const streamed = parseSse(res.text)
      .filter((event) => event.type === 'delta')
      .map((event) => event.data.text)
      .join('');

    expect(streamed).toBe('Refunds within thirty days.\n\n- To the original method\n- No exceptions [1]');
  });

  it('answers with the draft persona when asked to', async () => {
    await publishPersona(tenantA.id, agentA.id, { personaName: 'Published Pat' });

    await runAsSystem('make a draft', () =>
      prisma.systemPromptConfig.create({
        data: {
          tenantId: tenantA.id,
          agentId: agentA.id,
          version: 0,
          isPublished: false,
          personaName: 'Draft Dana',
          systemPrompt: 'You are Draft Dana.',
          fallbackMessage: 'Ask the team.',
        },
      }),
    );

    scriptReplies('Refunds are accepted within thirty days [1].');

    const token = await login(ownerA.email);
    await as(token)
      .post('/v1/tenant/chat/stream')
      .send({ agentId: agentA.id, question: REFUND_Q, useDraft: true });

    expect(llm.calls.at(-1).messages[0].content).toContain('Draft Dana');
    expect(llm.calls.at(-1).messages[0].content).not.toContain('Published Pat');
  });

  it('refuses draft mode when there is no draft', async () => {
    /*
     * Rather than quietly using the live persona. A playground that says
     * "testing the draft" while using the published one is worse than an error,
     * because the customer publishes on the strength of a test that never ran.
     */
    const token = await login(ownerA.email);
    const res = await as(token)
      .post('/v1/tenant/chat/stream')
      .send({ agentId: agentA.id, question: REFUND_Q, useDraft: true });

    expect(res.status).toBe(404);
  });

  it('will not chat with another workspace’s agent', async () => {
    const token = await login(ownerA.email);
    const res = await as(token)
      .post('/v1/tenant/chat/stream')
      .send({ agentId: agentB.id, question: REFUND_Q });

    expect(res.status).toBe(404);
  });

  it('needs authentication', async () => {
    const res = await request(app)
      .post('/v1/tenant/chat/stream')
      .send({ agentId: agentA.id, question: REFUND_Q });

    expect(res.status).toBe(401);
  });
});

// =============================================================================
//  Module 20.09 — concurrent conversations
// =============================================================================

describe('under concurrency', () => {
  it('keeps eight simultaneous conversations separate', async () => {
    /*
     * The failure this catches is shared mutable state in the graph or the
     * client — one request's passages, persona or buffer leaking into another.
     * It does not look like an error; it looks like an agent answering the
     * wrong person's question, which is unrecoverable trust damage.
     */
    const count = 8;
    llm.script = Array.from({ length: count }, (_, index) => `Answer number ${index} [1].`);
    llm.calls = [];

    const runs = await Promise.all(
      Array.from({ length: count }, () =>
        asTenant(tenantA.id, () =>
          ask({ tenantId: tenantA.id, agentId: agentA.id, question: REFUND_Q }),
        ),
      ),
    );

    // Every conversation is its own, every answer used exactly once.
    const conversationIds = new Set(runs.map((run) => run.conversationId));
    expect(conversationIds.size).toBe(count);

    const answers = runs.map((run) => run.answer).sort();
    expect(new Set(answers).size).toBe(count);
    expect(runs.every((run) => run.answered)).toBe(true);

    const counts = await runAsSystem('count', () =>
      prisma.conversation.findMany({
        where: { id: { in: [...conversationIds] } },
        select: { messageCount: true },
      }),
    );
    expect(counts.every((row) => row.messageCount === 2)).toBe(true);
  });

  it('keeps eight simultaneous streams separate', async () => {
    const count = 8;
    llm.script = Array.from({ length: count }, (_, index) => `Streamed answer ${index} [1].`);
    llm.calls = [];

    const runs = await Promise.all(
      Array.from({ length: count }, () =>
        streamAs(tenantA.id, { tenantId: tenantA.id, agentId: agentA.id, question: REFUND_Q }),
      ),
    );

    // A shared buffer would show up here as one stream carrying another's text.
    for (const run of runs) {
      expect(run.streamed).toMatch(/^Streamed answer \d \[1\]\.$/);
      expect(run.result.answer).toBe(run.streamed);
    }

    expect(new Set(runs.map((run) => run.streamed)).size).toBe(count);
  });

  it('does not let one workspace’s restriction affect another’s stream', async () => {
    await publishPersona(tenantA.id, agentA.id, { restrictedTopics: ['margin'] });
    await publishPersona(cleanup.tenants[1], agentB.id, { restrictedTopics: [] });

    llm.script = ['Refunds within thirty days and the margin is thin [1].'];
    llm.calls = [];

    const run = await streamAs(tenantA.id, { tenantId: tenantA.id, agentId: agentA.id, question: REFUND_Q });

    expect(run.streamed).not.toContain('margin');
    expect(run.result.reason).toBe('restricted_topic');
  });
});
