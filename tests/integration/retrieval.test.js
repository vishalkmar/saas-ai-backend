import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { hashPassword } from '../../src/lib/crypto.js';
import { prisma } from '../../src/lib/prisma.js';
import { runAsSystem } from '../../src/lib/tenant-scope.js';

/**
 * Phase 17, modules 17.08 and 17.09 — retrieval, isolation and latency.
 *
 * ## The embedding provider is stubbed, and the vector store is not
 *
 * Vectors here are produced by a deterministic fake: a bag-of-words hash into
 * the real 2048 dimensions. That is enough to make similar text land near each
 * other and different text land apart, which is all the *plumbing* needs to be
 * exercised — and it makes the suite free, offline and repeatable.
 *
 * What is deliberately real is everything below it: pgvector, the halfvec HNSW
 * index, the cosine operator, the namespace filter and the SQL. Those are where
 * the failures that matter live, and a mocked store would test none of them.
 *
 * Retrieval *quality* is not asserted against the fake. It cannot be — the fake
 * has no semantics. Quality was measured against the live provider while
 * building this phase and is recorded in docs/rag-architecture.md.
 *
 * ## Why isolation gets the most tests
 *
 * A retrieval leak is the worst bug this product can have. It does not throw,
 * it does not log, and it does not look wrong: one customer's agent simply
 * answers using another customer's documents, fluently and with a citation.
 */

const DIM = 2048;

/**
 * A deterministic stand-in for an embedding model.
 *
 * Each word contributes to a few fixed dimensions, so texts sharing words are
 * close and texts sharing none are far. Normalised, because cosine distance on
 * unnormalised vectors of different magnitudes is dominated by length.
 */
const fakeEmbed = vi.hoisted(() => (text) => {
  const vector = new Array(2048).fill(0);

  for (const word of String(text)
    .toLowerCase()
    .match(/[a-z0-9]+/g) ?? []) {
    let hash = 0;
    for (const char of word) hash = (hash * 31 + char.charCodeAt(0)) >>> 0;

    // Three dimensions per word: enough to keep distinct words apart, few
    // enough that shared vocabulary dominates the similarity.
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
      // The real client refuses this, and so must the fake — otherwise a caller
      // that forgot passes here and degrades silently in production.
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

const { createApp } = await import('../../src/app.js');
const { runIngestionJob } = await import('../../src/services/ingestion.service.js');
await import('../../src/services/parsing.service.js');
const { indexStatus, reembedAgent, discardEmbeddingVersion } =
  await import('../../src/services/embedding.service.js');
const { retrieve, citationFor } = await import('../../src/services/retrieval.service.js');
const { assertVectorDimension } = await import('../../src/lib/vector-store.js');
const { runWithContext } = await import('../../src/lib/request-context.js');

const app = createApp();
const suffix = Date.now();
const PASSWORD = 'correct-horse-battery-staple';

let plan;
let planVersion;
let tenantA;
let tenantB;
let ownerA;
let ownerB;
let supportAgent;
let salesAgent;
let otherAgent;

const cleanup = { tenants: [], plans: [] };

const login = async (email) => {
  const res = await request(app).post('/v1/auth/login').send({ email, password: PASSWORD });
  expect(res.status).toBe(200);
  return res.body.accessToken;
};

const as = (token) => ({
  get: (path) => request(app).get(path).set('Authorization', `Bearer ${token}`),
  post: (path) => request(app).post(path).set('Authorization', `Bearer ${token}`),
});

/** Run a service function the way a route would: inside a tenant context. */
const asTenant = (tenantId, fn) =>
  runWithContext({ tenantId, actorType: 'TENANT_USER', requestId: 'test' }, fn);

/** Put passages into an agent's index, through the real pipeline stages. */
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

  const outcome = await runIngestionJob(job.id);
  return { source, outcome };
}

beforeAll(async () => {
  const passwordHash = await hashPassword(PASSWORD);

  await runAsSystem('retrieval fixtures', async () => {
    plan = await prisma.plan.create({
      data: { key: `rag-plan-${suffix}`, name: 'RAG Plan', currency: 'INR' },
    });
    cleanup.plans.push(plan.id);

    planVersion = await prisma.planVersion.create({
      data: { planId: plan.id, version: 1, isCurrent: true, monthlyPriceMinor: 100_000, features: {} },
    });

    const makeTenant = async (label) => {
      const tenant = await prisma.tenant.create({
        data: {
          slug: `rag-${label}-${suffix}`,
          name: `RAG ${label}`,
          status: 'ACTIVE',
          contactEmail: `rag-${label}-${suffix}@test.dev`,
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
          email: `rag-${label}-owner-${suffix}@test.dev`,
          passwordHash,
          firstName: 'Rag',
          lastName: 'Owner',
          role: 'OWNER',
          status: 'ACTIVE',
        },
      });

      return { tenant, owner };
    };

    ({ tenant: tenantA, owner: ownerA } = await makeTenant('a'));
    ({ tenant: tenantB, owner: ownerB } = await makeTenant('b'));

    supportAgent = await prisma.agent.create({
      data: { tenantId: tenantA.id, name: 'Support', slug: 'support' },
    });
    salesAgent = await prisma.agent.create({
      data: { tenantId: tenantA.id, name: 'Sales', slug: 'sales' },
    });
    otherAgent = await prisma.agent.create({
      data: { tenantId: tenantB.id, name: 'Support', slug: 'support' },
    });
  });

  // Three separate indexes with deliberately distinctive vocabulary, so a leak
  // is unmistakable rather than a judgement call.
  await seed(tenantA.id, supportAgent.id, 'support.md', [
    'Refunds are accepted within thirty days of delivery to the original payment method.',
    'Damaged goods may be returned at any time with no deadline.',
    'Error ERR_4021 means the payment gateway declined the card.',
  ]);

  await seed(tenantA.id, salesAgent.id, 'sales.md', [
    'Enterprise contracts are negotiated by the sales team and signed by a director.',
    'Volume discounts begin at two hundred seats.',
  ]);

  await seed(tenantB.id, otherAgent.id, 'competitor.md', [
    'Our hardware margin is eleven per cent, which is commercially confidential.',
    'The Bhopal warehouse handles all northern despatch.',
  ]);
});

afterAll(async () => {
  await runAsSystem('retrieval teardown', async () => {
    await prisma.tenant.deleteMany({ where: { id: { in: cleanup.tenants } } });
    await prisma.planVersion.deleteMany({ where: { planId: { in: cleanup.plans } } });
    await prisma.plan.deleteMany({ where: { id: { in: cleanup.plans } } });
  });
});

// =============================================================================

describe('the index is real', () => {
  it('stores vectors of the width the configuration claims', async () => {
    // A mismatch between EMBED_DIM and the column is not an error anywhere; it
    // is every insert failing inside a background job.
    expect(await assertVectorDimension()).toBe(DIM);
  });

  it('reports what is searchable and what is still waiting', async () => {
    const status = await asTenant(tenantA.id, () => indexStatus(tenantA.id, supportAgent.id));

    expect(status.activeVersion).toBe(1);
    expect(status.searchable).toBe(3);
    expect(status.awaiting).toBe(0);
  });

  it('counts a chunk with no vector as awaiting, not as searchable', async () => {
    const orphan = await runAsSystem('orphan source', () =>
      prisma.dataSource.create({
        data: {
          tenantId: tenantA.id,
          agentId: salesAgent.id,
          type: 'RAW_TEXT',
          name: 'unembedded.md',
          status: 'CHUNKING',
          storageProvider: null,
        },
      }),
    );

    await runAsSystem('orphan chunk', () =>
      prisma.knowledgeChunk.create({
        data: {
          tenantId: tenantA.id,
          agentId: salesAgent.id,
          dataSourceId: orphan.id,
          chunkIndex: 0,
          content: 'This passage was chunked but never embedded.',
          contentHash: 'orphan',
          namespace: `t_${tenantA.id}:a_${salesAgent.id}`,
        },
      }),
    );

    const status = await asTenant(tenantA.id, () => indexStatus(tenantA.id, salesAgent.id));

    /*
     * Chunked but not embedded is invisible to retrieval, and nothing else on
     * a customer's screen says so — "I uploaded it and the agent doesn't know
     * it" is exactly this number being non-zero.
     */
    expect(status.awaiting).toBe(1);
    expect(status.searchable).toBe(2);

    await runAsSystem('clean orphan', () => prisma.dataSource.delete({ where: { id: orphan.id } }));
  });
});

describe('retrieval finds the right passages', () => {
  it('returns passages that share the question’s vocabulary', async () => {
    const { passages } = await asTenant(tenantA.id, () =>
      retrieve({ tenantId: tenantA.id, agentId: supportAgent.id, query: 'refunds delivery', minScore: 0 }),
    );

    expect(passages.length).toBeGreaterThan(0);
    expect(passages[0].content).toMatch(/Refunds/);
  });

  it('finds an exact token the keyword half is good at', async () => {
    const { passages } = await asTenant(tenantA.id, () =>
      retrieve({
        tenantId: tenantA.id,
        agentId: supportAgent.id,
        query: 'ERR_4021',
        mode: 'keyword',
        minScore: 0,
      }),
    );

    // A part number or an error code is exactly what vector search is worst at
    // and what people paste into a search box.
    expect(passages[0].content).toMatch(/ERR_4021/);
    expect(passages[0].matchedBy).toEqual(['keyword']);
  });

  it('marks a passage both halves agreed on', async () => {
    const { passages } = await asTenant(tenantA.id, () =>
      retrieve({ tenantId: tenantA.id, agentId: supportAgent.id, query: 'ERR_4021', minScore: 0 }),
    );

    expect(passages[0].matchedBy).toEqual(expect.arrayContaining(['vector', 'keyword']));
  });

  it('returns nothing rather than the least-bad passage', async () => {
    /*
     * The most important behaviour here. Retrieval that always returns
     * something produces an agent that always answers — and an agent that
     * always answers is confidently wrong the moment it is asked about
     * something it was never told.
     */
    const { passages } = await asTenant(tenantA.id, () =>
      retrieve({
        tenantId: tenantA.id,
        agentId: supportAgent.id,
        query: 'zzzz nothing whatsoever about this',
        mode: 'vector',
        minScore: 0.5,
      }),
    );

    expect(passages).toEqual([]);
  });

  it('honours topK', async () => {
    const { passages } = await asTenant(tenantA.id, () =>
      retrieve({ tenantId: tenantA.id, agentId: supportAgent.id, query: 'refunds', topK: 1, minScore: 0 }),
    );

    expect(passages).toHaveLength(1);
  });

  it('can be narrowed to particular documents', async () => {
    const sources = await runAsSystem('list sources', () =>
      prisma.dataSource.findMany({ where: { tenantId: tenantA.id, agentId: supportAgent.id } }),
    );

    const { passages } = await asTenant(tenantA.id, () =>
      retrieve({
        tenantId: tenantA.id,
        agentId: supportAgent.id,
        query: 'refunds',
        dataSourceIds: [sources[0].id],
        minScore: 0,
      }),
    );

    expect(passages.every((p) => p.source.id === sources[0].id)).toBe(true);
  });

  it('carries everything a citation needs', async () => {
    const { passages } = await asTenant(tenantA.id, () =>
      retrieve({ tenantId: tenantA.id, agentId: supportAgent.id, query: 'refunds', minScore: 0 }),
    );

    expect(passages[0].source).toMatchObject({ name: 'support.md', type: 'RAW_TEXT' });
    // An answer that cannot say where it came from is one nobody can check.
    expect(citationFor(passages[0])).toContain('support.md');
  });

  it('refuses to embed a query as a passage', async () => {
    const { embedOne } = await import('../../src/lib/embeddings.js');

    /*
     * The two are embedded differently — measured at cosine 0.84 for the same
     * text against the live model. Getting it wrong throws nothing and returns
     * plausible results that are quietly worse, so the client refuses to guess.
     */
    await expect(embedOne('anything', {})).rejects.toThrow(/inputType/);
  });
});

// =============================================================================
//  Isolation — the failure that does not announce itself
// =============================================================================

describe('retrieval cannot cross a tenant boundary', () => {
  it('never returns another workspace’s passages', async () => {
    // Asking tenant A's agent, in tenant A's context, for text only tenant B
    // has. A leak here is fluent, cited and completely wrong.
    const { passages } = await asTenant(tenantA.id, () =>
      retrieve({
        tenantId: tenantA.id,
        agentId: supportAgent.id,
        query: 'hardware margin eleven per cent commercially confidential',
        minScore: 0,
        topK: 20,
      }),
    );

    const text = passages.map((p) => p.content).join(' ');
    expect(text).not.toMatch(/margin/i);
    expect(text).not.toMatch(/Bhopal/i);
  });

  it('refuses an agent id belonging to another workspace', async () => {
    await expect(
      asTenant(tenantA.id, () =>
        retrieve({ tenantId: tenantA.id, agentId: otherAgent.id, query: 'margin', minScore: 0 }),
      ),
    ).rejects.toThrow(/not found/i);
  });

  it('does not leak through the HTTP route either', async () => {
    const token = await login(ownerA.email);

    const res = await as(token)
      .post('/v1/tenant/retrieve')
      .send({ agentId: supportAgent.id, query: 'Bhopal warehouse northern despatch', minScore: 0, topK: 20 });

    expect(res.status).toBe(200);
    expect(JSON.stringify(res.body)).not.toMatch(/Bhopal/i);
  });

  it('refuses another workspace’s agent through the route', async () => {
    const token = await login(ownerB.email);

    const res = await as(token)
      .post('/v1/tenant/retrieve')
      .send({ agentId: supportAgent.id, query: 'refunds' });

    expect(res.status).toBe(404);
  });
});

describe('two agents in one workspace are separate indexes', () => {
  it('does not return the sales agent’s passages to the support agent', async () => {
    /*
     * A workspace running a public support bot beside an internal sales one
     * must not have the public one quoting negotiated contract terms.
     */
    const { passages } = await asTenant(tenantA.id, () =>
      retrieve({
        tenantId: tenantA.id,
        agentId: supportAgent.id,
        query: 'enterprise contracts volume discounts seats',
        minScore: 0,
        topK: 20,
      }),
    );

    expect(passages.map((p) => p.content).join(' ')).not.toMatch(/Enterprise contracts|discounts/i);
  });

  it('returns them to the sales agent', async () => {
    const { passages } = await asTenant(tenantA.id, () =>
      retrieve({
        tenantId: tenantA.id,
        agentId: salesAgent.id,
        query: 'enterprise contracts',
        minScore: 0,
      }),
    );

    expect(passages.map((p) => p.content).join(' ')).toMatch(/Enterprise contracts/);
  });

  it('keeps the keyword half inside the namespace too', async () => {
    // The vector half and the keyword half are separate queries, so each needs
    // its own filter — one of them getting it right is not enough.
    const { passages } = await asTenant(tenantA.id, () =>
      retrieve({
        tenantId: tenantA.id,
        agentId: supportAgent.id,
        query: 'Bhopal',
        mode: 'keyword',
        minScore: 0,
      }),
    );

    expect(passages).toEqual([]);
  });
});

describe('deleting a document removes it from the index', () => {
  it('stops returning its passages', async () => {
    const { source } = await seed(tenantA.id, supportAgent.id, 'temporary.md', [
      'The temporary policy mentions kumquats, which nothing else does.',
    ]);

    const before = await asTenant(tenantA.id, () =>
      retrieve({ tenantId: tenantA.id, agentId: supportAgent.id, query: 'kumquats', minScore: 0 }),
    );
    expect(before.passages.map((p) => p.content).join(' ')).toMatch(/kumquats/);

    const token = await login(ownerA.email);
    await request(app).delete(`/v1/tenant/data-sources/${source.id}`).set('Authorization', `Bearer ${token}`);

    const after = await asTenant(tenantA.id, () =>
      retrieve({ tenantId: tenantA.id, agentId: supportAgent.id, query: 'kumquats', minScore: 0 }),
    );

    // A document the customer deleted that still answers questions is a
    // document that was not deleted.
    expect(after.passages.map((p) => p.content).join(' ')).not.toMatch(/kumquats/);

    const vectors = await runAsSystem(
      'count vectors',
      () =>
        prisma.$queryRaw`
        SELECT COUNT(*)::int AS n FROM chunk_embeddings e
        JOIN knowledge_chunks c ON c.id = e.chunk_id
        WHERE c.data_source_id = ${source.id}::uuid
      `,
    );
    expect(vectors[0].n).toBe(0);
  });
});

// =============================================================================
//  Re-embedding (module 17.04)
// =============================================================================

describe('re-embedding without disturbing what is live', () => {
  it('writes a new version, activates it, and keeps answering throughout', async () => {
    const before = await asTenant(tenantA.id, () => indexStatus(tenantA.id, salesAgent.id));

    const result = await asTenant(tenantA.id, () => reembedAgent(tenantA.id, salesAgent.id));

    expect(result.version).toBe(before.activeVersion + 1);
    expect(result.embedded).toBeGreaterThan(0);
    expect(result.activated).toBe(true);

    const after = await asTenant(tenantA.id, () => indexStatus(tenantA.id, salesAgent.id));
    expect(after.activeVersion).toBe(result.version);
    expect(after.searchable).toBe(before.searchable);

    // Still answering, from the new version.
    const { passages } = await asTenant(tenantA.id, () =>
      retrieve({ tenantId: tenantA.id, agentId: salesAgent.id, query: 'enterprise contracts', minScore: 0 }),
    );
    expect(passages.length).toBeGreaterThan(0);
  });

  it('keeps the old version until it is discarded, so a rollback is possible', async () => {
    const status = await asTenant(tenantA.id, () => indexStatus(tenantA.id, salesAgent.id));

    expect(status.versions.length).toBeGreaterThan(1);
    expect(status.versions.map((v) => v.version)).toContain(status.activeVersion - 1);
  });

  it('refuses to discard the version being searched', async () => {
    const status = await asTenant(tenantA.id, () => indexStatus(tenantA.id, salesAgent.id));

    await expect(
      asTenant(tenantA.id, () => discardEmbeddingVersion(tenantA.id, salesAgent.id, status.activeVersion)),
    ).rejects.toThrow(/Activate another one/i);
  });

  it('discards an old version once asked', async () => {
    const status = await asTenant(tenantA.id, () => indexStatus(tenantA.id, salesAgent.id));
    const old = status.activeVersion - 1;

    await asTenant(tenantA.id, () => discardEmbeddingVersion(tenantA.id, salesAgent.id, old));

    const after = await asTenant(tenantA.id, () => indexStatus(tenantA.id, salesAgent.id));
    expect(after.versions.map((v) => v.version)).not.toContain(old);
    // And the live one is untouched.
    expect(after.searchable).toBe(status.searchable);
  });
});

// =============================================================================
//  Latency (module 17.09)
// =============================================================================

describe('search latency', () => {
  it('does not get slower as the index grows', async () => {
    const bulkAgent = await runAsSystem('bulk agent', () =>
      prisma.agent.create({ data: { tenantId: tenantA.id, name: 'Bulk', slug: `bulk-${suffix}` } }),
    );

    // 600 passages: enough that a sequential scan would be visibly slower
    // than an index scan, without making the suite slow to run.
    const passages = Array.from(
      { length: 600 },
      (_, i) => `Passage ${i} concerning delivery windows, refunds, invoices and warehouse despatch.`,
    );
    await seed(tenantA.id, bulkAgent.id, 'bulk.md', passages);

    const search = () =>
      asTenant(tenantA.id, () =>
        retrieve({
          tenantId: tenantA.id,
          agentId: bulkAgent.id,
          query: 'delivery windows and refunds',
          minScore: 0,
        }),
      );

    /*
     * Warm first, and discard those.
     *
     * The first queries after a cold start pay to pull the HNSW index off disk
     * into shared buffers — measured at over a second on a freshly restarted
     * container, against roughly a tenth of that once warm. Including them
     * measures the container's startup, not the query, and this assertion is
     * about steady state.
     */
    for (let i = 0; i < 3; i += 1) await search();

    /*
     * The same query against an agent with three passages, and the two
     * measurements **interleaved**.
     *
     * The comparison is the assertion: two hundred times the data should cost
     * a small multiple of the time, because an HNSW scan does not grow with the
     * table and a sequential one does. What would genuinely break that is an
     * `ORDER BY` that stops matching the index expression.
     *
     * Interleaved because they are otherwise not comparable. Measuring ten
     * bulk searches and then five small ones means a load spike during the
     * first block inflates one side and not the other — which is exactly how
     * this test failed in a full suite run while passing alone, reporting a
     * ratio that said nothing about the code. Alternating puts both samples
     * through the same machine, whatever that machine is doing.
     */
    const times = [];
    const baseline = [];

    const timed = async (fn) => {
      const started = Date.now();
      await fn();
      return Date.now() - started;
    };

    const searchSmall = () =>
      asTenant(tenantA.id, () =>
        retrieve({
          tenantId: tenantA.id,
          agentId: supportAgent.id,
          query: 'delivery windows and refunds',
          minScore: 0,
        }),
      );

    for (let i = 0; i < 9; i += 1) {
      times.push(await timed(search));
      baseline.push(await timed(searchSmall));
    }

    times.sort((a, b) => a - b);
    baseline.sort((a, b) => a - b);

    const median = times[4];
    const smallMedian = baseline[4];

    /*
     * The floor exists only because a three-row search can measure as 0ms on a
     * fast machine, and every ratio against zero fails. It is not a latency
     * budget — an absolute budget here measures whoever's laptop is running
     * the suite. The smoke alarm below is the absolute check.
     */
    expect(median).toBeLessThan(Math.max(smallMedian * 4, 150));

    /*
     * A loose absolute ceiling as well, so a search that became slow *for every
     * size* still fails. Deliberately far above anything measured — this is a
     * smoke alarm, not a benchmark.
     */
    expect(median).toBeLessThan(15_000);

    await runAsSystem('clean bulk', () => prisma.agent.delete({ where: { id: bulkAgent.id } }));
  }, 120_000);
});
