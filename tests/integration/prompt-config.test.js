import request from 'supertest';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { hashPassword } from '../../src/lib/crypto.js';
import { prisma } from '../../src/lib/prisma.js';
import { runAsSystem } from '../../src/lib/tenant-scope.js';

/**
 * Phase 19, module 19.06 — persona versioning and guardrail enforcement.
 *
 * ## The test this file exists for
 *
 * "Rolling back actually changes what the agent says." Everything else here is
 * supporting cast. A rollback that updates a row but leaves the agent answering
 * with the version the customer just rolled *away from* is the failure mode
 * that looks completely successful — the UI shows v1 as live, the history looks
 * right, and the agent keeps using v2. Nobody finds that by reading the code.
 *
 * So the rollback tests go through the real answering graph and assert on the
 * words the agent produces, not on the pointer.
 *
 * The embedding provider and the chat model are stubbed the same way as in
 * `orchestration.test.js`; Postgres, pgvector, retrieval, the routes and every
 * service are real.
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
    complete: vi.fn(async ({ messages, temperature, maxTokens }) => {
      llm.calls.push({ messages, temperature, maxTokens });

      const next = llm.script.shift();
      if (next === undefined) throw new Error('the test script ran out of replies');
      if (next instanceof Error) throw next;

      return {
        text: next,
        model: 'scripted/a',
        tried: ['scripted/a'],
        tokensIn: 100,
        tokensOut: 20,
        latencyMs: 4,
        finishReason: 'stop',
      };
    }),
  };
});

const { createApp } = await import('../../src/app.js');
const { runIngestionJob } = await import('../../src/services/ingestion.service.js');
await import('../../src/services/parsing.service.js');
const { answerQuestion } = await import('../../src/services/agent-graph.service.js');
const { assertUsable } = await import('../../src/services/prompt-config.service.js');
const { hintsFor } = await import('../../src/config/prompt-guidance.js');
const { runWithContext } = await import('../../src/lib/request-context.js');

const app = createApp();
const suffix = Date.now();
const PASSWORD = 'correct-horse-battery-staple';

/** Worded from the seeded passage, because the embedding stub has no semantics. */
const REFUND_Q = 'Refunds are accepted within thirty days of delivery to which payment method?';

let plan;
let planVersion;
let tenantA;
let ownerA;
let editorA;
let agentA;
let agentB;

const cleanup = { tenants: [], plans: [] };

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
  put: (path) => request(app).put(path).set('Authorization', `Bearer ${token}`),
  post: (path) => request(app).post(path).set('Authorization', `Bearer ${token}`),
  del: (path) => request(app).delete(path).set('Authorization', `Bearer ${token}`),
});

const asTenant = (tenantId, fn) =>
  runWithContext({ tenantId, actorType: 'TENANT_USER', requestId: 'test' }, fn);

/**
 * The per-field problems a refused configuration reports.
 *
 * They are carried in `details` rather than in the message, so the editor can
 * show each one next to the field it is about instead of one banner covering
 * everything that is wrong.
 */
function problemsFrom(config) {
  try {
    assertUsable(config);
  } catch (error) {
    return JSON.stringify(error.details ?? error.message);
  }
  throw new Error('expected this configuration to be refused');
}

/** A minimal, valid draft body. */
const draftBody = (overrides = {}) => ({
  personaName: 'Nina',
  systemPrompt: 'You are Nina, the support assistant for Northwind Tools, a supplier of machinery.',
  fallbackMessage: 'I do not have that. Email support@northwind.example.',
  ...overrides,
});

/** Put one passage into the agent's index, through the real pipeline. */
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

/** Save a draft and publish it, returning the published version. */
async function publish(token, agentId, body) {
  const saved = await as(token).put(`/v1/tenant/agents/${agentId}/prompt/draft`).send(body);
  expect(saved.status).toBe(200);

  const published = await as(token).post(`/v1/tenant/agents/${agentId}/prompt/publish`).send();
  expect(published.status).toBe(200);

  return published.body.data;
}

beforeAll(async () => {
  const passwordHash = await hashPassword(PASSWORD);

  await runAsSystem('prompt fixtures', async () => {
    plan = await prisma.plan.create({
      data: { key: `prompt-plan-${suffix}`, name: 'Prompt Plan', currency: 'INR' },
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
          slug: `prompt-${label}-${suffix}`,
          name: `Prompt ${label}`,
          status: 'ACTIVE',
          contactEmail: `prompt-${label}-${suffix}@test.dev`,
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
          email: `prompt-${label}-owner-${suffix}@test.dev`,
          passwordHash,
          firstName: 'Prompt',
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

    editorA = await prisma.tenantUser.create({
      data: {
        tenantId: tenantA.id,
        email: `prompt-a-editor-${suffix}@test.dev`,
        passwordHash,
        firstName: 'Prompt',
        lastName: 'Editor',
        role: 'EDITOR',
        status: 'ACTIVE',
      },
    });
  });

  await seed(tenantA.id, agentA.id, 'handbook.md', [
    'Refunds are accepted within thirty days of delivery to the original payment method.',
  ]);
});

afterAll(async () => {
  await runAsSystem('prompt teardown', async () => {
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
  expect(llm.script).toHaveLength(0);

  // Back to a blank slate: no configs, no pointer. The pointer must be cleared
  // first or it would reference a row that is about to be deleted.
  await runAsSystem('reset personas', async () => {
    await prisma.agent.updateMany({
      where: { tenantId: { in: cleanup.tenants } },
      data: { livePromptConfigId: null },
    });
    await prisma.systemPromptConfig.deleteMany({ where: { tenantId: { in: cleanup.tenants } } });
    await prisma.auditLog.deleteMany({ where: { tenantId: { in: cleanup.tenants } } });
  });
});

// =============================================================================
//  Drafts
// =============================================================================

describe('the draft', () => {
  it('opens pre-filled with what the agent is already doing', async () => {
    const token = await login(ownerA.email);

    const res = await as(token).get(`/v1/tenant/agents/${agentA.id}/prompt`);

    expect(res.status).toBe(200);
    // Not an empty box next to an agent that is already answering.
    expect(res.body.data.live.isDefault).toBe(true);
    expect(res.body.data.live.systemPrompt).toBeTruthy();
    expect(res.body.data.draft).toBeNull();
    expect(res.body.data.versions).toEqual([]);
    expect(res.body.data.guidance.length).toBeGreaterThan(0);
  });

  it('says what the agent knows and which rules it always follows (2026-11-18)', async () => {
    const token = await login(ownerA.email);
    await runAsSystem('a trained answer and a live api', async () => {
      await prisma.trainedAnswer.create({
        data: { tenantId: tenantA.id, agentId: agentA.id, question: 'Q?', answer: 'A', status: 'PUBLISHED' },
      });
      await prisma.liveApi.create({
        data: {
          tenantId: tenantA.id,
          agentId: agentA.id,
          name: 'Orders',
          description: 'Order status by order number.',
          url: 'https://example.com/orders/{{id}}',
          enabled: true,
        },
      });
    });

    const res = await as(token).get(`/v1/tenant/agents/${agentA.id}/prompt`);
    expect(res.body.data.knowledge).toMatchObject({
      trainedAnswers: { published: 1, drafts: 0 },
      liveApis: { enabled: 1, total: 1 },
      databaseConnected: false,
    });
    expect(res.body.data.knowledge.documents).toEqual(
      expect.objectContaining({ ready: expect.any(Number), chunks: expect.any(Number) }),
    );
    expect(res.body.data.coreRules.map((rule) => rule.title)).toContain('Only from what you gave it');

    await runAsSystem('clean up', async () => {
      await prisma.trainedAnswer.deleteMany({ where: { agentId: agentA.id } });
      await prisma.liveApi.deleteMany({ where: { agentId: agentA.id } });
    });
  });

  it('is created once and then edited in place', async () => {
    const token = await login(ownerA.email);

    const first = await as(token)
      .put(`/v1/tenant/agents/${agentA.id}/prompt/draft`)
      .send(draftBody({ personaName: 'Nina' }));
    expect(first.status).toBe(200);

    const second = await as(token)
      .put(`/v1/tenant/agents/${agentA.id}/prompt/draft`)
      .send({ personaName: 'Priya' });
    expect(second.status).toBe(200);

    /*
     * The same row. Two editors in one workspace should be working on the same
     * draft and seeing each other's changes — a second draft would silently
     * fork the persona and one of them would lose their work at publish.
     */
    expect(second.body.data.id).toBe(first.body.data.id);
    expect(second.body.data.personaName).toBe('Priya');
    // A partial save must not wipe the fields it did not mention.
    expect(second.body.data.systemPrompt).toBe(first.body.data.systemPrompt);
  });

  it('is discarded on request', async () => {
    const token = await login(ownerA.email);

    await as(token).put(`/v1/tenant/agents/${agentA.id}/prompt/draft`).send(draftBody());

    const discarded = await as(token).del(`/v1/tenant/agents/${agentA.id}/prompt/draft`);
    expect(discarded.status).toBe(200);

    const after = await as(token).get(`/v1/tenant/agents/${agentA.id}/prompt`);
    expect(after.body.data.draft).toBeNull();
  });

  it('says there is nothing to discard when there is not', async () => {
    const token = await login(ownerA.email);
    const res = await as(token).del(`/v1/tenant/agents/${agentA.id}/prompt/draft`);
    expect(res.status).toBe(404);
  });

  it('rejects a body with nothing in it', async () => {
    const token = await login(ownerA.email);
    const res = await as(token).put(`/v1/tenant/agents/${agentA.id}/prompt/draft`).send({});
    expect(res.status).toBe(422);
  });
});

// =============================================================================
//  Publishing and versioning (module 19.03)
// =============================================================================

describe('publishing', () => {
  it('numbers from one, makes it live, and consumes the draft', async () => {
    const token = await login(ownerA.email);

    const published = await publish(token, agentA.id, draftBody());

    expect(published.version).toBe(1);
    expect(published.isLive).toBe(true);
    expect(published.isPublished).toBe(true);

    const workspace = await as(token).get(`/v1/tenant/agents/${agentA.id}/prompt`);
    // A draft that survived publication would show as "unpublished changes" on
    // a persona that has none.
    expect(workspace.body.data.draft).toBeNull();
    expect(workspace.body.data.live.version).toBe(1);
    expect(workspace.body.data.versions).toHaveLength(1);
  });

  it('numbers each publication in turn', async () => {
    const token = await login(ownerA.email);

    const one = await publish(token, agentA.id, draftBody({ personaName: 'Nina' }));
    const two = await publish(token, agentA.id, draftBody({ personaName: 'Priya' }));

    expect([one.version, two.version]).toEqual([1, 2]);
    expect(two.previousVersion).toBe(1);

    const versions = await as(token).get(`/v1/tenant/agents/${agentA.id}/prompt/versions`);
    // Newest first, and exactly one of them is live.
    expect(versions.body.data.map((entry) => entry.version)).toEqual([2, 1]);
    expect(versions.body.data.filter((entry) => entry.isLive)).toHaveLength(1);
  });

  it('attributes the version to whoever published it', async () => {
    const token = await login(ownerA.email);
    const published = await publish(token, agentA.id, draftBody());

    const versions = await as(token).get(`/v1/tenant/agents/${agentA.id}/prompt/versions`);
    const version = versions.body.data.find((entry) => entry.id === published.id);

    expect(version.author.email).toBe(ownerA.email);
  });

  it('writes an audit entry', async () => {
    const token = await login(ownerA.email);
    await publish(token, agentA.id, draftBody());

    const entries = await runAsSystem('read audit', () =>
      prisma.auditLog.findMany({ where: { tenantId: tenantA.id, action: 'prompt.published' } }),
    );

    expect(entries).toHaveLength(1);
    expect(entries[0].after).toMatchObject({ version: 1 });
  });

  it('refuses to publish nothing', async () => {
    const token = await login(ownerA.email);
    const res = await as(token).post(`/v1/tenant/agents/${agentA.id}/prompt/publish`).send();
    expect(res.status).toBe(404);
  });

  it('actually changes what the agent says', async () => {
    const token = await login(ownerA.email);

    await publish(
      token,
      agentA.id,
      draftBody({ personaName: 'Nina', tone: 'brisk', systemPrompt: 'You are Nina at Northwind.' }),
    );

    scriptReplies('Thirty days [1].');

    await asTenant(tenantA.id, () =>
      answerQuestion({ tenantId: tenantA.id, agentId: agentA.id, question: REFUND_Q }),
    );

    const system = llm.calls.at(-1).messages[0].content;
    expect(system).toContain('Nina');
    expect(system).toContain('Tone: brisk.');
  });
});

// =============================================================================
//  Rollback — the reason this file exists
// =============================================================================

describe('rollback', () => {
  it('changes what the agent actually says, not just what the history shows', async () => {
    const token = await login(ownerA.email);

    const one = await publish(
      token,
      agentA.id,
      draftBody({ personaName: 'Nina', fallbackMessage: 'Ask Nina’s team.' }),
    );
    await publish(
      token,
      agentA.id,
      draftBody({ personaName: 'Priya', fallbackMessage: 'Ask Priya’s team.' }),
    );

    const rolled = await as(token)
      .post(`/v1/tenant/agents/${agentA.id}/prompt/versions/${one.version}/rollback`)
      .send();
    expect(rolled.status).toBe(200);
    expect(rolled.body.data.version).toBe(1);

    /*
     * The assertion that matters. Reading "the newest published version" rather
     * than following the live pointer passes every other test in this file and
     * leaves the agent answering as Priya — the exact failure a rollback is
     * supposed to prevent, and one that looks completely successful in the UI.
     */
    scriptReplies('Thirty days [1].');

    const answered = await asTenant(tenantA.id, () =>
      answerQuestion({ tenantId: tenantA.id, agentId: agentA.id, question: REFUND_Q }),
    );

    expect(llm.calls.at(-1).messages[0].content).toContain('Nina');
    expect(llm.calls.at(-1).messages[0].content).not.toContain('Priya');
    expect(answered.answered).toBe(true);

    // And the fallback, which is what an end user reads when it cannot answer.
    const unanswerable = await asTenant(tenantA.id, () =>
      answerQuestion({
        tenantId: tenantA.id,
        agentId: agentA.id,
        question: 'Which zirconium bearings does the Reykjavik plant press?',
      }),
    );
    expect(unanswerable.answer).toBe('Ask Nina’s team.');
  });

  it('leaves the rolled-past version in place', async () => {
    const token = await login(ownerA.email);

    await publish(token, agentA.id, draftBody({ personaName: 'Nina' }));
    await publish(token, agentA.id, draftBody({ personaName: 'Priya' }));
    await as(token).post(`/v1/tenant/agents/${agentA.id}/prompt/versions/1/rollback`).send();

    const versions = await as(token).get(`/v1/tenant/agents/${agentA.id}/prompt/versions`);

    // History is append-only: "what was it saying in March" stays answerable,
    // and the customer can roll forward again.
    expect(versions.body.data.map((entry) => entry.version)).toEqual([2, 1]);
    expect(versions.body.data.find((entry) => entry.isLive).version).toBe(1);
  });

  it('numbers the next publication after the highest, not after the live one', async () => {
    const token = await login(ownerA.email);

    await publish(token, agentA.id, draftBody({ personaName: 'Nina' }));
    await publish(token, agentA.id, draftBody({ personaName: 'Priya' }));
    await as(token).post(`/v1/tenant/agents/${agentA.id}/prompt/versions/1/rollback`).send();

    // Numbering from the live version would collide with the existing v2.
    const next = await publish(token, agentA.id, draftBody({ personaName: 'Sam' }));
    expect(next.version).toBe(3);
  });

  it('refuses a version that does not exist', async () => {
    const token = await login(ownerA.email);
    await publish(token, agentA.id, draftBody());

    const res = await as(token)
      .post(`/v1/tenant/agents/${agentA.id}/prompt/versions/99/rollback`)
      .send();
    expect(res.status).toBe(404);
  });

  it('refuses to roll back to the version already live', async () => {
    const token = await login(ownerA.email);
    await publish(token, agentA.id, draftBody());

    const res = await as(token)
      .post(`/v1/tenant/agents/${agentA.id}/prompt/versions/1/rollback`)
      .send();
    expect(res.status).toBe(409);
  });

  it('will not roll back to the draft', async () => {
    const token = await login(ownerA.email);
    const res = await as(token)
      .post(`/v1/tenant/agents/${agentA.id}/prompt/versions/0/rollback`)
      .send();
    expect(res.status).toBe(422);
  });

  it('writes an audit entry naming both versions', async () => {
    const token = await login(ownerA.email);
    await publish(token, agentA.id, draftBody({ personaName: 'Nina' }));
    await publish(token, agentA.id, draftBody({ personaName: 'Priya' }));
    await as(token).post(`/v1/tenant/agents/${agentA.id}/prompt/versions/1/rollback`).send();

    const entries = await runAsSystem('read audit', () =>
      prisma.auditLog.findMany({ where: { tenantId: tenantA.id, action: 'prompt.rolled_back' } }),
    );

    expect(entries).toHaveLength(1);
    expect(entries[0].before).toMatchObject({ version: 2 });
    expect(entries[0].after).toMatchObject({ version: 1 });
  });
});

// =============================================================================
//  Guardrail enforcement (module 19.05)
// =============================================================================

describe('a configuration that cannot work is refused', () => {
  it('rejects a restricted topic common enough to block every answer', async () => {
    const token = await login(ownerA.email);

    const res = await as(token)
      .put(`/v1/tenant/agents/${agentA.id}/prompt/draft`)
      .send(draftBody({ restrictedTopics: ['the'] }));

    expect(res.status).toBe(422);
    // The message has to name the topic and suggest the fix, because the
    // symptom otherwise is "the agent stopped answering".
    expect(JSON.stringify(res.body)).toMatch(/too common/i);
  });

  it('rejects a topic too short to be one', () => {
    expect(
      problemsFrom({ systemPrompt: 'You are an assistant.', restrictedTopics: ['ai'] }),
    ).toMatch(/too short/i);
  });

  it('rejects a topic the persona itself talks about', () => {
    /*
     * Self-defeating and silent: the agent is told to discuss machinery and
     * forbidden from doing so, and every answer is blocked by a rule the
     * customer wrote in the same breath.
     */
    expect(
      problemsFrom({
        systemPrompt: 'You are the assistant for Northwind, a supplier of workshop machinery.',
        restrictedTopics: ['machinery'],
      }),
    ).toMatch(/appears in the prompt/i);
  });

  it('rejects a persona with no prompt', () => {
    expect(() => assertUsable({ systemPrompt: '   ' })).toThrow();
  });

  it('accepts an ordinary phrase', () => {
    expect(() =>
      assertUsable({
        systemPrompt: 'You are the assistant for Northwind Tools.',
        restrictedTopics: ['competitor pricing', 'legal advice'],
      }),
    ).not.toThrow();
  });

  it('enforces a published restriction on the answering path', async () => {
    const token = await login(ownerA.email);

    await publish(token, agentA.id, draftBody({ restrictedTopics: ['competitor pricing'] }));

    // No script queued: reaching the model at all fails this test.
    const result = await asTenant(tenantA.id, () =>
      answerQuestion({
        tenantId: tenantA.id,
        agentId: agentA.id,
        question: 'What do you think of competitor pricing?',
      }),
    );

    expect(result.answered).toBe(false);
    expect(result.reason).toBe('restricted_topic');
    expect(llm.calls).toHaveLength(0);
  });
});

// =============================================================================
//  Preview (module 19.04)
// =============================================================================

describe('preview', () => {
  it('renders the prompt without spending a model call', async () => {
    const token = await login(ownerA.email);

    const res = await as(token)
      .post(`/v1/tenant/agents/${agentA.id}/prompt/preview`)
      .send({ question: REFUND_Q, config: draftBody({ personaName: 'Nina' }), run: false });

    expect(res.status).toBe(200);
    expect(res.body.data.rendered.system).toContain('Nina');
    // The grounding rules are shown too — seeing what the agent is really told
    // is half of understanding why it answers as it does.
    expect(res.body.data.rendered.system).toContain('NO_ANSWER');
    expect(res.body.data.answer).toBeNull();
    expect(llm.calls).toHaveLength(0);
  });

  it('answers using an unsaved draft', async () => {
    const token = await login(ownerA.email);
    scriptReplies('Thirty days, to the original payment method [1].');

    const res = await as(token)
      .post(`/v1/tenant/agents/${agentA.id}/prompt/preview`)
      .send({ question: REFUND_Q, config: draftBody({ personaName: 'Unsaved Ursula' }) });

    expect(res.status).toBe(200);
    expect(res.body.data.answer.answered).toBe(true);
    expect(res.body.data.answer.citations[0].sourceName).toBe('handbook.md');
    expect(res.body.data.answer.trace.length).toBeGreaterThan(0);
    // The persona being previewed is the unsaved one, not what is live.
    expect(llm.calls.at(-1).messages[0].content).toContain('Unsaved Ursula');
  });

  it('persists nothing', async () => {
    const token = await login(ownerA.email);
    scriptReplies('Thirty days [1].');

    await as(token)
      .post(`/v1/tenant/agents/${agentA.id}/prompt/preview`)
      .send({ question: REFUND_Q, config: draftBody() });

    const [configs, conversations] = await runAsSystem('count', () =>
      Promise.all([
        prisma.systemPromptConfig.count({ where: { tenantId: tenantA.id } }),
        prisma.conversation.count({ where: { tenantId: tenantA.id } }),
      ]),
    );

    // Neither a draft nor a conversation: a preview is a look, not a change.
    expect(configs).toBe(0);
    expect(conversations).toBe(0);
  });

  it('shows a restriction taking effect before it is published', async () => {
    const token = await login(ownerA.email);

    const res = await as(token)
      .post(`/v1/tenant/agents/${agentA.id}/prompt/preview`)
      .send({
        question: 'Tell me about competitor pricing.',
        config: draftBody({ restrictedTopics: ['competitor pricing'] }),
      });

    expect(res.body.data.answer.reason).toBe('restricted_topic');
    expect(llm.calls).toHaveLength(0);
  });

  it('refuses to preview a configuration that could not be published', async () => {
    const token = await login(ownerA.email);

    const res = await as(token)
      .post(`/v1/tenant/agents/${agentA.id}/prompt/preview`)
      .send({ question: REFUND_Q, config: draftBody({ restrictedTopics: ['the'] }) });

    expect(res.status).toBe(422);
  });

  it('falls back to the stored draft, then to what is live', async () => {
    const token = await login(ownerA.email);
    await as(token)
      .put(`/v1/tenant/agents/${agentA.id}/prompt/draft`)
      .send(draftBody({ personaName: 'Drafted Dev' }));

    scriptReplies('Thirty days [1].');

    await as(token)
      .post(`/v1/tenant/agents/${agentA.id}/prompt/preview`)
      .send({ question: REFUND_Q });

    expect(llm.calls.at(-1).messages[0].content).toContain('Drafted Dev');
  });
});

// =============================================================================
//  Guidance (module 19.07)
// =============================================================================

describe('writing guidance', () => {
  it('is served with examples', async () => {
    const token = await login(ownerA.email);
    const res = await as(token).get('/v1/tenant/prompt/guidance');

    expect(res.status).toBe(200);
    expect(res.body.data.sections.length).toBeGreaterThan(3);
    expect(res.body.data.sections.some((section) => section.examples?.length > 0)).toBe(true);
  });

  it('warns about a prompt that says nothing', () => {
    const hints = hintsFor({ systemPrompt: 'Be helpful.' });
    expect(hints.map((hint) => hint.key)).toContain('prompt_too_short');
  });

  it('warns about restating rules the platform already enforces', () => {
    const hints = hintsFor({
      systemPrompt:
        'You are the assistant for Northwind Tools. Only answer from the documents provided and ' +
        'never invent anything at all.',
    });
    expect(hints.map((hint) => hint.key)).toContain('prompt_restates_the_rules');
  });

  it('warns about a fallback that goes nowhere', () => {
    const hints = hintsFor({ systemPrompt: 'x'.repeat(50), fallbackMessage: 'I do not know.' });
    expect(hints.map((hint) => hint.key)).toContain('no_fallback_route');
  });

  it('says nothing about a good draft', () => {
    expect(hintsFor(draftBody({ tone: 'warm', temperature: 0.2 }))).toEqual([]);
  });

  it('comes back with the draft as it is saved', async () => {
    const token = await login(ownerA.email);

    const res = await as(token)
      .put(`/v1/tenant/agents/${agentA.id}/prompt/draft`)
      .send(draftBody({ systemPrompt: 'Be nice.' }));

    expect(res.body.data.hints.map((hint) => hint.key)).toContain('prompt_too_short');
  });
});

// =============================================================================
//  Who may do what
// =============================================================================

describe('permissions', () => {
  it('lets an Editor read the persona', async () => {
    const token = await login(editorA.email);
    const res = await as(token).get(`/v1/tenant/agents/${agentA.id}/prompt`);
    expect(res.status).toBe(200);
  });

  it('lets an Editor preview', async () => {
    // Training the agent is the job an Editor exists to do; seeing how it
    // answers is part of that, and a preview changes nothing.
    const token = await login(editorA.email);
    scriptReplies('Thirty days [1].');

    const res = await as(token)
      .post(`/v1/tenant/agents/${agentA.id}/prompt/preview`)
      .send({ question: REFUND_Q, config: draftBody() });

    expect(res.status).toBe(200);
  });

  it('does not let an Editor change the persona', async () => {
    /*
     * The persona is what the customer's own customers hear, and a restricted
     * topic is often there because saying it is a legal or commercial problem.
     * That is closer to branding than to the training work an Editor does.
     */
    const token = await login(editorA.email);

    const saved = await as(token)
      .put(`/v1/tenant/agents/${agentA.id}/prompt/draft`)
      .send(draftBody());
    expect(saved.status).toBe(403);

    const published = await as(token)
      .post(`/v1/tenant/agents/${agentA.id}/prompt/publish`)
      .send();
    expect(published.status).toBe(403);

    const rolled = await as(token)
      .post(`/v1/tenant/agents/${agentA.id}/prompt/versions/1/rollback`)
      .send();
    expect(rolled.status).toBe(403);
  });

  it('needs authentication', async () => {
    const res = await request(app).get(`/v1/tenant/agents/${agentA.id}/prompt`);
    expect(res.status).toBe(401);
  });
});

describe('isolation', () => {
  it('will not read another workspace’s agent', async () => {
    const token = await login(ownerA.email);
    const res = await as(token).get(`/v1/tenant/agents/${agentB.id}/prompt`);
    expect(res.status).toBe(404);
  });

  it('will not write to another workspace’s agent', async () => {
    const token = await login(ownerA.email);

    const res = await as(token)
      .put(`/v1/tenant/agents/${agentB.id}/prompt/draft`)
      .send(draftBody());

    expect(res.status).toBe(404);

    const leaked = await runAsSystem('check', () =>
      prisma.systemPromptConfig.count({ where: { agentId: agentB.id } }),
    );
    expect(leaked).toBe(0);
  });

  it('will not preview against another workspace’s documents', async () => {
    const token = await login(ownerA.email);

    const res = await as(token)
      .post(`/v1/tenant/agents/${agentB.id}/prompt/preview`)
      .send({ question: REFUND_Q, config: draftBody(), run: false });

    expect(res.status).toBe(404);
  });
});
