import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { prisma } from '../../src/lib/prisma.js';
import { runAsSystem } from '../../src/lib/tenant-scope.js';
import { call, listen, runLoad } from './harness.js';
import { versionData } from '../helpers/plan-version.js';

/**
 * Load: ingestion (32.02).
 *
 * Two halves. **Intake**: many documents arriving at once through the public
 * API, each stored and queued. **Processing**: several workers draining the
 * queue together, as several API instances do — each job must be claimed by
 * exactly one of them, and every document must end up indexed exactly once,
 * with no chunk written twice.
 *
 * Embeddings are stubbed (a load test must not spend a provider's quota);
 * parsing, chunking, storage and the vector writes are real.
 */

const DOCUMENTS = 40;
const WORKERS = 4;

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
  embedMany: async (texts) => ({ vectors: texts.map(fakeEmbed), model: 'test-embed', dimensions: 2048 }),
  embedOne: async (text) => fakeEmbed(text),
}));

const { createApp } = await import('../../src/app.js');
const { runIngestionJob } = await import('../../src/services/ingestion.service.js');
await import('../../src/services/parsing.service.js');
await import('../../src/services/embedding.service.js');
const { issueApiKey, API_SCOPES } = await import('../../src/services/api-key.service.js');
const { runWithContext } = await import('../../src/lib/request-context.js');

const suffix = String(Date.now()).slice(-9);

let server;
let plan;
let tenant;
let key;

/** ~6 KB of distinct prose per document, enough for several chunks. */
const documentText = (n) =>
  Array.from(
    { length: 60 },
    (_, line) =>
      `Section ${line} of handbook ${n}. Item ${n}-${line} ships from warehouse ${(n * line) % 23} ` +
      `within ${line % 7} working days, and returns are accepted for ${line % 30} days.`,
  ).join('\n\n');

beforeAll(async () => {
  server = await listen(createApp());

  await runAsSystem('ingestion load fixtures', async () => {
    plan = await prisma.plan.create({ data: { key: `load-ing-${suffix}`, name: 'Load', currency: 'INR' } });
    const version = await prisma.planVersion.create({
      data: versionData({
        planId: plan.id,
        version: 1,
        isCurrent: true,
        monthlyPriceMinor: 100_000,
        monthlyMessageQuota: 100_000,
        features: { public_api: true },
      }), include: { limits: true },
    });
    tenant = await prisma.tenant.create({
      data: {
        slug: `load-ing-${suffix}`,
        name: 'Load Ingest',
        status: 'ACTIVE',
        contactEmail: `li-${suffix}@test.dev`,
      },
    });
    await prisma.subscription.create({
      data: {
        tenantId: tenant.id,
        planId: plan.id,
        planVersionId: version.id,
        status: 'ACTIVE',
        amountMinor: 100_000,
        currentPeriodStart: new Date(),
        currentPeriodEnd: new Date(Date.now() + 30 * 86_400_000),
      },
    });
    await prisma.agent.create({
      data: { tenantId: tenant.id, name: 'Support', slug: 'support', isDefault: true },
    });
  });

  key = (
    await runWithContext({ tenantId: tenant.id, actorType: 'SYSTEM', requestId: 'load' }, () =>
      issueApiKey({ tenantId: tenant.id, name: 'Load trainer', type: 'LIVE', scopes: [API_SCOPES.TRAIN] }),
    )
  ).key;
});

afterAll(async () => {
  await server?.close();
  await runAsSystem('ingestion load teardown', async () => {
    await prisma.tenant.delete({ where: { id: tenant.id } });
    await prisma.planVersion.deleteMany({ where: { planId: plan.id } });
    await prisma.plan.delete({ where: { id: plan.id } });
  });
});

describe('ingestion under load', () => {
  it('accepts a burst of documents and queues each one once', async () => {
    const tasks = Array.from(
      { length: DOCUMENTS },
      (_, n) => () =>
        call(`${server.url}/v1/documents`, {
          method: 'POST',
          headers: { authorization: `Bearer ${key}` },
          body: { title: `Handbook ${n}`, content: documentText(n) },
        }),
    );
    const summary = await runLoad({ name: 'POST /v1/documents', concurrency: 10, tasks });

    expect(summary.statuses).toEqual({ 202: DOCUMENTS });
    expect(summary.p95).toBeLessThan(2000);

    // Each response is the document that was sent, not another one in flight.
    summary.results.forEach((res, n) => {
      expect(res.body.data.name).toBe(`handbook-${n}.md`);
      expect(res.body.data.sizeBytes).toBe(Buffer.byteLength(documentText(n)));
    });

    const jobs = await runAsSystem('count queued jobs', () =>
      prisma.ingestionJob.count({ where: { tenantId: tenant.id } }),
    );
    expect(jobs).toBe(DOCUMENTS);
  });

  it('drains the queue with several workers, each job claimed by exactly one', async () => {
    const jobs = await runAsSystem('list jobs', () =>
      prisma.ingestionJob.findMany({ where: { tenantId: tenant.id }, select: { id: true } }),
    );

    /*
     * Every worker is offered every job, which is the worst case: the claim is
     * the only thing standing between a job and being processed four times.
     */
    const tasks = jobs.flatMap(({ id }) =>
      Array.from({ length: WORKERS }, () => async () => {
        const outcome = await runIngestionJob(id);
        return { status: outcome.claimed ? outcome.outcome : 'not-claimed' };
      }),
    );
    const summary = await runLoad({ name: 'ingestion workers', concurrency: WORKERS * 2, tasks });

    expect(summary.statuses).toEqual({ succeeded: DOCUMENTS, 'not-claimed': DOCUMENTS * (WORKERS - 1) });
    console.log(
      `[load] ingestion throughput: ${Math.round((DOCUMENTS / summary.seconds) * 10) / 10} documents/s`,
    );

    const [sources, duplicates, metered] = await runAsSystem('check indexed state', () =>
      Promise.all([
        prisma.dataSource.findMany({
          where: { tenantId: tenant.id },
          select: { id: true, status: true, _count: { select: { chunks: true } } },
        }),
        prisma.$queryRaw`
          SELECT data_source_id, chunk_index, COUNT(*)::int AS copies
          FROM knowledge_chunks
          WHERE tenant_id = ${tenant.id}::uuid
          GROUP BY data_source_id, chunk_index
          HAVING COUNT(*) > 1`,
        prisma.usageRecord.aggregate({
          where: { tenantId: tenant.id, metric: 'DOCUMENTS_INGESTED' },
          _sum: { quantity: true },
        }),
      ]),
    );

    expect(sources).toHaveLength(DOCUMENTS);
    expect(sources.filter((source) => source.status !== 'INDEXED')).toEqual([]);
    expect(sources.every((source) => source._count.chunks > 1)).toBe(true);
    expect(duplicates).toEqual([]);

    // And each document's chunks hold its own text.
    const mismatched = await runAsSystem(
      'check chunk ownership',
      () =>
        prisma.$queryRaw`
        SELECT d.name FROM data_sources d
        JOIN knowledge_chunks c ON c.data_source_id = d.id AND c.chunk_index = 0
        WHERE d.tenant_id = ${tenant.id}::uuid
          AND position(('handbook ' || substring(d.name from 'handbook-([0-9]+)') || '.') in lower(c.content)) = 0`,
    );
    expect(mismatched).toEqual([]);
    expect(Number(metered._sum.quantity)).toBe(DOCUMENTS);
  });
});
