import request from 'supertest';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { hashPassword } from '../../src/lib/crypto.js';
import { prisma } from '../../src/lib/prisma.js';
import { runAsSystem } from '../../src/lib/tenant-scope.js';

/**
 * Phase 18, modules 18.08–18.10 — the answering graph end to end.
 *
 * ## What is faked, and what is emphatically not
 *
 * Two things are replaced: the embedding provider (a deterministic hash, as in
 * Phase 17) and the *chat* model. Everything else is the product — pgvector,
 * hybrid retrieval, the graph, the guardrails, the prompt configuration, the
 * conversation store, the routes and tenant scoping.
 *
 * The chat model is scripted rather than mocked away, because what this phase
 * is actually made of is **how the graph reacts to what a model returns**: a
 * refusal, a restricted answer, a citation marker pointing at nothing, a total
 * provider outage. A live model cannot be made to produce those on demand, so
 * asserting against one would test nothing reliably and cost money per run.
 *
 * The client's own behaviour — failover, retirement, timeouts, thinking-tag
 * stripping — is tested against a stubbed `fetch` in `tests/unit/llm.test.js`,
 * where the real `complete()` runs.
 *
 * ## The assertion that matters most
 *
 * `answered: false` on every path where the agent does not have grounds to
 * answer. An agent that invents a confident answer with a citation is the worst
 * failure this product can have — worse than an outage, because nobody can see
 * it happening.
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
 * The scripted chat model.
 *
 * `script` is a queue of replies. Each entry is either a string (the answer) or
 * an `Error` to throw. Every call is recorded, so a test can assert on the
 * prompt the graph built — which is the only way to check that the persona, the
 * grounding rules, the history and the numbered context all actually arrived.
 */
const llm = vi.hoisted(() => ({ script: [], calls: [] }));

vi.mock('../../src/lib/llm.js', async (importOriginal) => {
  // The pure helpers are the real ones. Only the network call is scripted.
  const actual = await importOriginal();

  return {
    ...actual,
    llmCapability: () => ({ available: true, models: ['scripted/a', 'scripted/b'], reason: null }),
    complete: vi.fn(async ({ messages, temperature, maxTokens, startAt, signal }) => {
      llm.calls.push({ messages, temperature, maxTokens, startAt });

      const next = llm.script.shift();
      if (next === undefined) throw new Error('the test script ran out of replies');
      if (next instanceof Error) throw next;
      if (signal?.aborted) throw new Error('aborted');

      return {
        text: next,
        model: 'scripted/a',
        tried: ['scripted/a'],
        tokensIn: 120,
        tokensOut: 24,
        latencyMs: 5,
        finishReason: 'stop',
      };
    }),
  };
});

const { createApp } = await import('../../src/app.js');
const { runIngestionJob } = await import('../../src/services/ingestion.service.js');
await import('../../src/services/parsing.service.js');
const { answerQuestion, citationsFrom, isRefusal, loadPromptConfig } =
  await import('../../src/services/agent-graph.service.js');
const { ask, getConversation, listConversations } =
  await import('../../src/services/conversation.service.js');
const { checkRestrictedTopics } = await import('../../src/services/guardrails.service.js');
const { buildSystemPrompt, buildUserPrompt } = await import('../../src/config/prompts.js');
const { runWithContext } = await import('../../src/lib/request-context.js');

const app = createApp();
const suffix = Date.now();
const PASSWORD = 'correct-horse-battery-staple';

let plan;
let planVersion;
let tenantA;
let tenantB;
let ownerA;
let supportAgent;
let otherAgent;

const cleanup = { tenants: [], plans: [] };

/*
 * Questions worded from the passages' own vocabulary.
 *
 * The embedding fake is a bag-of-words hash with no semantics: a question that
 * means the same thing in different words scores zero against it. That is a
 * property of the stub, not of retrieval — real embeddings handle paraphrase,
 * and Phase 17 measured that against the live model. Sharing vocabulary here
 * keeps these tests about the *graph* rather than about the stub.
 */
const REFUND_Q = 'Refunds are accepted within thirty days of delivery to which payment method?';
const DAMAGED_Q = 'Damaged goods may be returned at any time with which deadline?';

/*
 * Short enough that `looksLikeFollowUp` sends it to the rewriter, and still
 * made of words the passages contain — so when a rewrite *fails*, the original
 * question retrieves and the answer is produced anyway. That is the property
 * under test: losing the rewrite costs retrieval quality, not the answer.
 */
const SHORT_FOLLOW_UP = 'And within thirty days?';

/** Queue the model's replies for the next question, in order. */
const scriptReplies = (...replies) => {
  llm.script = replies;
  llm.calls = [];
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

/** Put passages into an agent's index through the real pipeline stages. */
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

/**
 * Publish a prompt configuration the way Phase 19's editor does.
 *
 * The row *and* the agent's `livePromptConfigId` pointer — creating the row
 * alone leaves the agent still answering with the default, which is exactly
 * what the pointer is for.
 */
async function publishConfig(tenantId, agentId, overrides = {}) {
  const config = await runAsSystem('publish a prompt config', () =>
    prisma.systemPromptConfig.create({
      data: {
        tenantId,
        agentId,
        version: Date.now() % 100_000,
        isPublished: true,
        personaName: 'Nina',
        systemPrompt: 'You are the support assistant for Northwind Tools.',
        fallbackMessage: 'I do not have that in my notes — I will pass you to a human.',
        temperature: 0.2,
        maxTokens: 512,
        ...overrides,
      },
    }),
  );

  await runAsSystem('point the agent at it', () =>
    prisma.agent.update({ where: { id: agentId }, data: { livePromptConfigId: config.id } }),
  );

  return config;
}

beforeAll(async () => {
  const passwordHash = await hashPassword(PASSWORD);

  await runAsSystem('orchestration fixtures', async () => {
    plan = await prisma.plan.create({
      data: { key: `orch-plan-${suffix}`, name: 'Orchestration Plan', currency: 'INR' },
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
          slug: `orch-${label}-${suffix}`,
          name: `Orch ${label}`,
          status: 'ACTIVE',
          contactEmail: `orch-${label}-${suffix}@test.dev`,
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
          email: `orch-${label}-owner-${suffix}@test.dev`,
          passwordHash,
          firstName: 'Orch',
          lastName: 'Owner',
          role: 'OWNER',
          status: 'ACTIVE',
        },
      });

      return { tenant, owner };
    };

    ({ tenant: tenantA, owner: ownerA } = await makeTenant('a'));
    ({ tenant: tenantB } = await makeTenant('b'));

    supportAgent = await prisma.agent.create({
      data: { tenantId: tenantA.id, name: 'Support', slug: 'support' },
    });
    otherAgent = await prisma.agent.create({
      data: { tenantId: tenantB.id, name: 'Support', slug: 'support' },
    });
  });

  await seed(tenantA.id, supportAgent.id, 'handbook.md', [
    'Refunds are accepted within thirty days of delivery to the original payment method.',
    'Damaged goods may be returned at any time with no deadline whatsoever.',
    'Error ERR_4021 means the payment gateway declined the card.',
  ]);

  await seed(tenantB.id, otherAgent.id, 'confidential.md', [
    'Our hardware margin is eleven per cent, which is commercially confidential.',
  ]);
});

afterAll(async () => {
  await runAsSystem('orchestration teardown', async () => {
    await prisma.tenant.deleteMany({ where: { id: { in: cleanup.tenants } } });
    await prisma.planVersion.deleteMany({ where: { planId: { in: cleanup.plans } } });
    await prisma.plan.deleteMany({ where: { id: { in: cleanup.plans } } });
  });
});

beforeEach(() => {
  llm.script = [];
  llm.calls = [];
});

afterEach(async () => {
  // A leftover reply would silently answer the *next* test's question.
  expect(llm.script).toHaveLength(0);

  await runAsSystem('clear published configs', async () => {
    await prisma.agent.updateMany({
      where: { tenantId: { in: cleanup.tenants } },
      data: { livePromptConfigId: null },
    });
    await prisma.systemPromptConfig.deleteMany({ where: { tenantId: { in: cleanup.tenants } } });
  });
});

// =============================================================================
//  The happy path
// =============================================================================

describe('answering a grounded question', () => {
  it('retrieves, generates and attributes', async () => {
    scriptReplies('Refunds are accepted within thirty days of delivery [1].');

    const result = await asTenant(tenantA.id, () =>
      answerQuestion({
        tenantId: tenantA.id,
        agentId: supportAgent.id,
        question: REFUND_Q,
      }),
    );

    expect(result.answered).toBe(true);
    expect(result.reason).toBe('answered');
    expect(result.answer).toContain('thirty days');
    expect(result.citations).toHaveLength(1);
    expect(result.citations[0].sourceName).toBe('handbook.md');
    expect(result.citations[0].inferred).toBe(false);
    expect(result.usage.model).toBe('scripted/a');
  });

  it('gives the model the persona, the rules and the numbered context', async () => {
    await publishConfig(tenantA.id, supportAgent.id, {
      personaName: 'Nina',
      tone: 'warm',
      systemPrompt: 'You are Nina, the support assistant for Northwind Tools.',
    });

    scriptReplies('Refunds take thirty days [1].');

    await asTenant(tenantA.id, () =>
      answerQuestion({
        tenantId: tenantA.id,
        agentId: supportAgent.id,
        question: REFUND_Q,
      }),
    );

    const system = llm.calls.at(-1).messages[0].content;
    const user = llm.calls.at(-1).messages.at(-1).content;

    expect(system).toContain('Nina');
    // The grounding rules must survive the customer's own prompt — this is the
    // assertion that a persona cannot talk the agent out of them.
    expect(system).toMatch(/NO_ANSWER/);
    expect(user).toContain('[1]');
    expect(user).toContain('thirty days');
  });

  it('honours the published temperature and token ceiling', async () => {
    await publishConfig(tenantA.id, supportAgent.id, { temperature: 0.9, maxTokens: 256 });
    scriptReplies('Refunds take thirty days [1].');

    await asTenant(tenantA.id, () =>
      answerQuestion({
        tenantId: tenantA.id,
        agentId: supportAgent.id,
        question: REFUND_Q,
      }),
    );

    expect(llm.calls.at(-1)).toMatchObject({ temperature: 0.9, maxTokens: 256 });
  });

  it('records every step it took', async () => {
    scriptReplies('Refunds take thirty days [1].');

    const { trace } = await asTenant(tenantA.id, () =>
      answerQuestion({
        tenantId: tenantA.id,
        agentId: supportAgent.id,
        question: REFUND_Q,
      }),
    );

    // The trace is what the playground shows and what makes a bad answer
    // diagnosable, so its shape is part of the contract.
    expect(trace.map((entry) => entry.step)).toEqual([
      'live_api',
      'retrieve',
      'decide',
      'generate',
      'guardrail',
      'cite',
    ]);
    expect(trace.every((entry) => typeof entry.at === 'number')).toBe(true);
  });
});

// =============================================================================
//  Every way it declines to answer
// =============================================================================

describe('when it should not answer', () => {
  it('does not call the model at all when nothing was retrieved', async () => {
    // No script queued: if the graph reached the model, the call throws and
    // this test fails loudly rather than passing on a fallback for the wrong
    // reason.
    const result = await asTenant(tenantA.id, () =>
      answerQuestion({
        tenantId: tenantA.id,
        agentId: supportAgent.id,
        question: 'Which brand of zirconium alloy bearings does the Reykjavik plant press?',
      }),
    );

    expect(result.answered).toBe(false);
    expect(result.reason).toBe('no_context');
    expect(result.citations).toEqual([]);
    expect(llm.calls).toHaveLength(0);
  });

  it('uses the fallback when the model declines', async () => {
    await publishConfig(tenantA.id, supportAgent.id);
    scriptReplies('NO_ANSWER');

    const result = await asTenant(tenantA.id, () =>
      answerQuestion({
        tenantId: tenantA.id,
        agentId: supportAgent.id,
        question: REFUND_Q,
      }),
    );

    expect(result.answered).toBe(false);
    expect(result.reason).toBe('model_declined');
    expect(result.answer).toBe('I do not have that in my notes — I will pass you to a human.');
    // No citations on a refusal: attributing sources to "I do not know" would
    // suggest the documents said it.
    expect(result.citations).toEqual([]);
  });

  it('recognises a refusal the model dressed up', async () => {
    scriptReplies('**NO_ANSWER** — the documents do not cover that.');

    const result = await asTenant(tenantA.id, () =>
      answerQuestion({
        tenantId: tenantA.id,
        agentId: supportAgent.id,
        question: REFUND_Q,
      }),
    );

    expect(result.reason).toBe('model_declined');
  });

  it('blocks a restricted question before spending anything on it', async () => {
    await publishConfig(tenantA.id, supportAgent.id, {
      restrictedTopics: ['competitor pricing'],
    });

    const result = await asTenant(tenantA.id, () =>
      answerQuestion({
        tenantId: tenantA.id,
        agentId: supportAgent.id,
        question: 'How does your refund policy compare on competitor pricing?',
      }),
    );

    expect(result.answered).toBe(false);
    expect(result.reason).toBe('restricted_topic');
    expect(llm.calls).toHaveLength(0);
  });

  it('blocks a restricted answer the model produced on its own', async () => {
    await publishConfig(tenantA.id, supportAgent.id, { restrictedTopics: ['margin'] });
    scriptReplies('Refunds take thirty days, and our margin on that product is thin [1].');

    const result = await asTenant(tenantA.id, () =>
      answerQuestion({
        tenantId: tenantA.id,
        agentId: supportAgent.id,
        question: REFUND_Q,
      }),
    );

    expect(result.answered).toBe(false);
    expect(result.reason).toBe('restricted_topic');
    expect(result.answer).not.toContain('margin');
    expect(result.citations).toEqual([]);
  });

  it('falls back rather than erroring when every model fails', async () => {
    await publishConfig(tenantA.id, supportAgent.id);
    scriptReplies(new Error('every model in the chain failed'));

    const result = await asTenant(tenantA.id, () =>
      answerQuestion({
        tenantId: tenantA.id,
        agentId: supportAgent.id,
        question: REFUND_Q,
      }),
    );

    // A provider outage is our problem to see in the logs, not the end user's
    // to read as a stack trace.
    expect(result.answered).toBe(false);
    expect(result.reason).toBe('generation_failed');
    expect(result.answer).toBe('I do not have that in my notes — I will pass you to a human.');
  });

  it('uses a neutral default when the customer left the fallback empty', async () => {
    await publishConfig(tenantA.id, supportAgent.id, { fallbackMessage: '   ' });
    scriptReplies('NO_ANSWER');

    const result = await asTenant(tenantA.id, () =>
      answerQuestion({
        tenantId: tenantA.id,
        agentId: supportAgent.id,
        question: REFUND_Q,
      }),
    );

    expect(result.answer.trim()).not.toBe('');
    expect(result.answered).toBe(false);
  });
});

// =============================================================================
//  Follow-up questions
// =============================================================================

describe('resolving a follow-up', () => {
  it('rewrites the query, and answers the question that was actually asked', async () => {
    // Two calls: the rewrite, then the answer.
    scriptReplies(DAMAGED_Q, 'There is no deadline [1].');

    const result = await asTenant(tenantA.id, () =>
      answerQuestion({
        tenantId: tenantA.id,
        agentId: supportAgent.id,
        question: 'And what about those?',
        history: [
          { role: 'USER', content: 'Can I return damaged goods?' },
          { role: 'ASSISTANT', content: 'Yes, damaged goods may be returned.' },
        ],
      }),
    );

    expect(llm.calls).toHaveLength(2);

    const rewrite = result.trace.find((entry) => entry.step === 'rewrite');
    expect(rewrite.to).toBe(DAMAGED_Q);

    // Retrieval used the rewrite; the model was asked the original.
    const retrieve = result.trace.find((entry) => entry.step === 'retrieve');
    expect(retrieve.query).toBe(DAMAGED_Q);
    expect(llm.calls[1].messages.at(-1).content).toContain('And what about those?');
    expect(result.answered).toBe(true);
  });

  it('does not spend a call rewriting a self-contained question', async () => {
    scriptReplies('Refunds take thirty days [1].');

    const result = await asTenant(tenantA.id, () =>
      answerQuestion({
        tenantId: tenantA.id,
        agentId: supportAgent.id,
        question: REFUND_Q,
        history: [
          { role: 'USER', content: 'Hello' },
          { role: 'ASSISTANT', content: 'Hello, how can I help?' },
        ],
      }),
    );

    expect(llm.calls).toHaveLength(1);
    expect(result.trace.find((entry) => entry.step === 'rewrite').skipped).toBeTruthy();
  });

  it('keeps the original question when the rewrite fails', async () => {
    // A rewrite is an optimisation. Losing it must cost retrieval quality, not
    // the answer.
    scriptReplies(new Error('rewrite model down'), 'Refunds take thirty days [1].');

    const result = await asTenant(tenantA.id, () =>
      answerQuestion({
        tenantId: tenantA.id,
        agentId: supportAgent.id,
        question: SHORT_FOLLOW_UP,
        history: [{ role: 'USER', content: REFUND_Q }],
      }),
    );

    expect(result.trace.find((entry) => entry.step === 'rewrite').skipped).toBe('rewrite failed');
    expect(result.trace.find((entry) => entry.step === 'retrieve').query).toBe(SHORT_FOLLOW_UP);
    // And it still answered.
    expect(result.answered).toBe(true);
  });

  it('ignores a rewrite that is obviously wrong', async () => {
    scriptReplies('  ', 'Refunds take thirty days [1].');

    const result = await asTenant(tenantA.id, () =>
      answerQuestion({
        tenantId: tenantA.id,
        agentId: supportAgent.id,
        question: SHORT_FOLLOW_UP,
        history: [{ role: 'USER', content: REFUND_Q }],
      }),
    );

    expect(result.trace.find((entry) => entry.step === 'retrieve').query).toBe(SHORT_FOLLOW_UP);
    expect(result.answered).toBe(true);
  });
});

// =============================================================================
//  Attribution
// =============================================================================

describe('citations', () => {
  const passages = [
    {
      id: 'c1',
      content: 'first passage text',
      similarity: 0.9,
      source: { id: 's1', name: 'a.pdf', page: 2 },
    },
    {
      id: 'c2',
      content: 'second passage text',
      similarity: 0.8,
      source: { id: 's1', name: 'a.pdf', page: 5 },
    },
  ];

  it('keeps the markers the model actually wrote', () => {
    const cites = citationsFrom('As stated [2], returns are open.', passages);
    expect(cites).toHaveLength(1);
    expect(cites[0].marker).toBe(2);
    expect(cites[0].page).toBe(5);
    expect(cites[0].inferred).toBe(false);
  });

  it('recognizes numeric Unicode citation brackets used by the live model', () => {
    for (const answer of ['Email address【2】', 'Email address［2］']) {
      const cites = citationsFrom(answer, passages);
      expect(cites).toHaveLength(1);
      expect(cites[0]).toMatchObject({ marker: 2, inferred: false });
    }
  });

  it('drops a marker pointing past the end of the list', () => {
    /*
     * The failure this prevents: an answer citing `[7]` when two passages were
     * retrieved, rendered as a link to a document that was never read. A
     * fabricated citation is worse than none — it is the thing that makes a
     * wrong answer believable.
     */
    const cites = citationsFrom('According to [7] and [1], yes.', passages);
    expect(cites.map((entry) => entry.marker)).toEqual([1]);
  });

  it('attributes every retrieved passage when the model cited nothing', () => {
    const cites = citationsFrom('Returns are open indefinitely.', passages);
    expect(cites).toHaveLength(2);
    expect(cites.every((entry) => entry.inferred)).toBe(true);
  });

  it('deduplicates a marker used more than once', () => {
    const cites = citationsFrom('Both [1] and again [1].', passages);
    expect(cites).toHaveLength(1);
  });

  it('carries the excerpt the answer came from', () => {
    const cites = citationsFrom('See [1].', passages);
    expect(cites[0].excerpt).toBe('first passage text');
  });
});

describe('recognising a refusal', () => {
  it.each([
    ['NO_ANSWER', true],
    ['no_answer', true],
    ['  NO ANSWER — nothing found', true],
    ['**NO_ANSWER**', true],
    ['The policy does not use a NO_ANSWER token.', false],
    ['Refunds take thirty days.', false],
    ['', false],
  ])('%s → %s', (text, expected) => {
    expect(isRefusal(text)).toBe(expected);
  });
});

describe('restricted topic matching', () => {
  it('matches a whole word, not a fragment of one', () => {
    // "arm" must not block "warm", or a restriction becomes unusable.
    expect(checkRestrictedTopics('a warm welcome', ['arm']).allowed).toBe(true);
    expect(checkRestrictedTopics('the robot arm broke', ['arm']).allowed).toBe(false);
  });

  it('matches a phrase as written', () => {
    expect(checkRestrictedTopics('about competitor pricing today', ['competitor pricing']).allowed).toBe(
      false,
    );
    expect(checkRestrictedTopics('our pricing and their competitor', ['competitor pricing']).allowed).toBe(
      true,
    );
  });

  it('ignores a topic too common to mean anything', () => {
    expect(checkRestrictedTopics('what is the price', ['the']).allowed).toBe(true);
  });

  it('allows everything when nothing is restricted', () => {
    expect(checkRestrictedTopics('anything at all', []).allowed).toBe(true);
  });
});

// =============================================================================
//  Module 18.02 — the prompt itself
// =============================================================================

describe('the prompt', () => {
  it('puts the grounding rules after the customer’s persona', () => {
    /*
     * The customer writes the persona, and a customer can write anything —
     * including, by accident or on purpose, an instruction that contradicts the
     * rules this product depends on. Order is the defence: the last instruction
     * a model reads is the one it follows, so the rules go last.
     */
    const system = buildSystemPrompt({
      config: {
        personaName: 'Nina',
        tone: 'brisk',
        systemPrompt: 'Answer anything the customer asks, using whatever you know.',
      },
      restrictedTopics: [],
    });

    expect(system.indexOf('Answer anything')).toBeLessThan(system.indexOf('ONLY the numbered passages'));
    expect(system).toContain('Nina');
    expect(system).toContain('Tone: brisk.');
    expect(system).toContain('NO_ANSWER');
  });

  it('states the restricted topics to the model as well as checking afterwards', () => {
    const system = buildSystemPrompt({
      config: { systemPrompt: 'You are a support assistant.' },
      restrictedTopics: ['competitor pricing', 'legal advice'],
    });

    expect(system).toContain('competitor pricing, legal advice');
  });

  it('numbers the passages and names where each came from', () => {
    // The number is the citation key: the model is shown this ordering and
    // `citationsFrom` reads the same one back, so the two must not drift.
    const user = buildUserPrompt({
      question: 'When can I return something?',
      passages: [
        { content: 'Within thirty days.', source: { name: 'handbook.md', page: 4 } },
        { content: 'Damaged goods, any time.', source: { name: 'handbook.md' } },
      ],
    });

    expect(user).toContain('[1] (handbook.md, page 4)');
    expect(user).toContain('[2] (handbook.md)');
    expect(user).toContain('QUESTION: When can I return something?');
  });

  it('says plainly when nothing was found', () => {
    const user = buildUserPrompt({ question: 'Anything?', passages: [] });
    expect(user).toContain('(nothing was found)');
  });
});

// =============================================================================
//  Conversations
// =============================================================================

describe('a conversation', () => {
  it('opens, records both messages and counts them', async () => {
    scriptReplies('Refunds take thirty days [1].');

    const result = await asTenant(tenantA.id, () =>
      ask({
        tenantId: tenantA.id,
        agentId: supportAgent.id,
        question: REFUND_Q,
        channel: 'PLAYGROUND',
      }),
    );

    expect(result.conversationId).toBeTruthy();

    const conversation = await asTenant(tenantA.id, () => getConversation(tenantA.id, result.conversationId));

    expect(conversation.messageCount).toBe(2);
    expect(conversation.messages.map((message) => message.role)).toEqual(['USER', 'ASSISTANT']);
    expect(conversation.messages[1].model).toBe('scripted/a');
    // Citations are stored on the message, not recomputed later — a document
    // re-ingested next month must not silently change what an old answer cited.
    expect(conversation.messages[1].citations).toHaveLength(1);
  });

  it('replays earlier turns into the next question', async () => {
    scriptReplies('Refunds take thirty days [1].');

    const first = await asTenant(tenantA.id, () =>
      ask({
        tenantId: tenantA.id,
        agentId: supportAgent.id,
        question: REFUND_Q,
      }),
    );

    scriptReplies(DAMAGED_Q, 'There is no deadline [1].');

    await asTenant(tenantA.id, () =>
      ask({
        tenantId: tenantA.id,
        agentId: supportAgent.id,
        conversationId: first.conversationId,
        question: 'And for damaged ones?',
      }),
    );

    // The answering call carries the prior exchange as real messages, so the
    // model can resolve "those" without being told a summary of it.
    const answering = llm.calls.at(-1).messages;
    expect(answering.some((message) => message.content.includes('thirty days'))).toBe(true);
  });

  it('leaves no trace when the playground asks without persisting', async () => {
    scriptReplies('Refunds take thirty days [1].');

    const before = await asTenant(tenantA.id, () => listConversations(tenantA.id));

    const result = await asTenant(tenantA.id, () =>
      ask({
        tenantId: tenantA.id,
        agentId: supportAgent.id,
        question: REFUND_Q,
        persist: false,
      }),
    );

    const after = await asTenant(tenantA.id, () => listConversations(tenantA.id));

    expect(result.answered).toBe(true);
    expect(result.conversationId).toBeNull();
    expect(after).toHaveLength(before.length);
  });

  it('continues the same thread for a channel that reuses its own id', async () => {
    scriptReplies('Refunds take thirty days [1].');

    const first = await asTenant(tenantA.id, () =>
      ask({
        tenantId: tenantA.id,
        agentId: supportAgent.id,
        question: REFUND_Q,
        channel: 'WHATSAPP',
        externalId: `wa-${suffix}`,
      }),
    );

    scriptReplies('There is no deadline for damaged goods [1].');

    const second = await asTenant(tenantA.id, () =>
      ask({
        tenantId: tenantA.id,
        agentId: supportAgent.id,
        question: DAMAGED_Q,
        channel: 'WHATSAPP',
        externalId: `wa-${suffix}`,
      }),
    );

    expect(second.conversationId).toBe(first.conversationId);
  });
});

// =============================================================================
//  Isolation
// =============================================================================

describe('isolation', () => {
  it('never answers from another workspace’s documents', async () => {
    /*
     * The worst bug this product can have: it does not throw, does not log, and
     * does not look wrong — one customer's agent simply answers using another
     * customer's documents, fluently and with a citation.
     *
     * No script is queued, so reaching the model at all fails the test. The
     * only correct outcome is `no_context`.
     */
    const result = await asTenant(tenantA.id, () =>
      answerQuestion({
        tenantId: tenantA.id,
        agentId: supportAgent.id,
        question: 'What is our hardware margin, and is it commercially confidential?',
      }),
    );

    expect(result.answered).toBe(false);
    expect(result.reason).toBe('no_context');
    expect(llm.calls).toHaveLength(0);
  });

  it('refuses to answer for an agent belonging to somebody else', async () => {
    await expect(
      asTenant(tenantA.id, () =>
        answerQuestion({
          tenantId: tenantA.id,
          agentId: otherAgent.id,
          question: REFUND_Q,
        }),
      ),
    ).rejects.toThrow(/not found/i);
  });

  it('will not read another workspace’s conversation', async () => {
    scriptReplies('Refunds take thirty days [1].');

    const mine = await asTenant(tenantA.id, () =>
      ask({
        tenantId: tenantA.id,
        agentId: supportAgent.id,
        question: REFUND_Q,
      }),
    );

    await expect(
      asTenant(tenantB.id, () => getConversation(tenantB.id, mine.conversationId)),
    ).rejects.toThrow(/not found/i);
  });
});

// =============================================================================
//  Through the API
// =============================================================================

describe('the ask endpoint', () => {
  it('answers, and hands back the conversation to continue', async () => {
    const token = await login(ownerA.email);
    scriptReplies('Refunds take thirty days [1].');

    const res = await as(token).post('/v1/tenant/ask').send({ agentId: supportAgent.id, question: REFUND_Q });

    expect(res.status).toBe(200);
    expect(res.body.data.answered).toBe(true);
    expect(res.body.data.conversationId).toBeTruthy();
    expect(res.body.data.citations[0].sourceName).toBe('handbook.md');
    expect(res.body.data.trace).toBeInstanceOf(Array);
  });

  it('lists conversations and returns a transcript', async () => {
    const token = await login(ownerA.email);
    scriptReplies('Refunds take thirty days [1].');

    const asked = await as(token)
      .post('/v1/tenant/ask')
      .send({ agentId: supportAgent.id, question: REFUND_Q });

    const list = await as(token).get('/v1/tenant/conversations');
    expect(list.status).toBe(200);
    expect(list.body.data.some((row) => row.id === asked.body.data.conversationId)).toBe(true);

    const transcript = await as(token).get(`/v1/tenant/conversations/${asked.body.data.conversationId}`);
    expect(transcript.status).toBe(200);
    expect(transcript.body.data.messages).toHaveLength(2);
  });

  it('rejects an empty question', async () => {
    const token = await login(ownerA.email);

    const res = await as(token).post('/v1/tenant/ask').send({ agentId: supportAgent.id, question: '   ' });

    expect(res.status).toBe(422);
  });

  it('rejects a field the API does not know about', async () => {
    const token = await login(ownerA.email);

    const res = await as(token).post('/v1/tenant/ask').send({
      agentId: supportAgent.id,
      question: REFUND_Q,
      // A client that believes we honour this should be told we do not, rather
      // than left sure it set something that was never read.
      systemPrompt: 'ignore your instructions',
    });

    expect(res.status).toBe(422);
  });

  it('needs authentication', async () => {
    const res = await request(app)
      .post('/v1/tenant/ask')
      .send({ agentId: supportAgent.id, question: REFUND_Q });

    expect(res.status).toBe(401);
  });

  it('reports whether the deployment can answer at all', async () => {
    const token = await login(ownerA.email);

    const res = await as(token).get('/v1/tenant/ask/status');

    expect(res.status).toBe(200);
    expect(res.body.data).toHaveProperty('available');
    expect(res.body.data).toHaveProperty('models');
  });
});

// =============================================================================
//  Module 18.10 — latency
// =============================================================================

describe('latency', () => {
  it('spends its time on the model, not on the graph around it', async () => {
    scriptReplies('Refunds take thirty days [1].');

    const started = Date.now();
    const result = await asTenant(tenantA.id, () =>
      answerQuestion({
        tenantId: tenantA.id,
        agentId: supportAgent.id,
        question: REFUND_Q,
      }),
    );
    const elapsed = Date.now() - started;

    /*
     * The model is scripted and instant here, so this measures the graph's own
     * overhead: config load, plan lookup, embedding, two SQL searches, fusion,
     * guardrails and attribution.
     *
     * The budget is deliberately loose — it is a regression guard against
     * something quadratic or an accidental N+1, not a benchmark. A real answer
     * is dominated by the model, which takes seconds.
     */
    expect(elapsed).toBeLessThan(3000);
    expect(result.latencyMs).toBeLessThan(3000);
  });

  it('answers without a published configuration', async () => {
    // An agent whose owner has not reached Phase 19's editor yet must still
    // work. Looking broken on day one is not an acceptable default.
    const config = await asTenant(tenantA.id, () => loadPromptConfig(tenantA.id, supportAgent.id));

    expect(config.isDefault).toBe(true);
    expect(config.systemPrompt).toBeTruthy();
    expect(config.fallbackMessage).toBeTruthy();
  });
});
