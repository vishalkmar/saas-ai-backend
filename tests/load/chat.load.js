import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { prisma } from '../../src/lib/prisma.js';
import { runAsSystem } from '../../src/lib/tenant-scope.js';
import { call, listen, runLoad } from './harness.js';
import { versionData } from '../helpers/plan-version.js';

/**
 * Load: chat (32.02).
 *
 * What this measures is **our** time: authentication, rate limiting, plan and
 * quota checks, retrieval against pgvector, prompt assembly, persistence and
 * metering. The model is stubbed with a fixed delay, because the provider's
 * latency is the provider's and would drown everything else — and because a
 * load test must never spend real tokens. Platform overhead is therefore
 * `latency − MODEL_DELAY_MS`, and that is what the SLO is written against
 * (docs/load-testing.md). The real model is load-tested separately, against
 * staging, with scripts/load-chat.mjs.
 *
 * Correctness under load matters as much as speed: every answered question
 * must be persisted and metered exactly once, or billing is wrong in
 * proportion to traffic.
 */

const MODEL_DELAY_MS = 250;
const CLIENTS = 15; // one API key each, as fifteen integrations would be
const PER_CLIENT = 14; // under each key's 60/min budget, so nothing is throttled
const TOTAL = CLIENTS * PER_CLIENT; // 210
/*
 * Every request here comes from 127.0.0.1, and the global limiter counts by
 * address (it runs before authentication, so it cannot know the key). Its
 * ceiling is RATE_LIMIT_MAX = 300 a minute. The three tests below spend that
 * budget deliberately — 210, then 75, then the last 15 — and must finish
 * inside one minute.
 */
const IP_CEILING = 300;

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

vi.mock('../../src/lib/llm.js', async (importOriginal) => {
  const actual = await importOriginal();
  const delay = () =>
    new Promise((resolve) => {
      setTimeout(resolve, 250);
    });
  return {
    ...actual,
    llmCapability: () => ({ available: true, models: ['load/stub'], reason: null }),
    complete: async () => {
      await delay();
      return {
        text: 'Refunds go back to the original payment method within thirty days.',
        model: 'load/stub',
        tried: ['load/stub'],
        tokensIn: 400,
        tokensOut: 30,
        latencyMs: 250,
        finishReason: 'stop',
      };
    },
  };
});

const { createApp } = await import('../../src/app.js');
const { runIngestionJob } = await import('../../src/services/ingestion.service.js');
await import('../../src/services/parsing.service.js');
const { issueApiKey, API_SCOPES } = await import('../../src/services/api-key.service.js');
const { runWithContext } = await import('../../src/lib/request-context.js');

const suffix = String(Date.now()).slice(-9);
const QUESTION = 'Refunds are accepted within thirty days of delivery to which payment method?';

let server;
let plan;
let tenant;
let agent;
const keys = [];

beforeAll(async () => {
  server = await listen(createApp());

  await runAsSystem('chat load fixtures', async () => {
    plan = await prisma.plan.create({ data: { key: `load-chat-${suffix}`, name: 'Load', currency: 'INR' } });
    const version = await prisma.planVersion.create({
      data: versionData({
        planId: plan.id,
        version: 1,
        isCurrent: true,
        monthlyPriceMinor: 100_000,
        monthlyMessageQuota: 1_000_000,
        features: { hybrid_search: true, public_api: true },
      }), include: { limits: true },
    });
    tenant = await prisma.tenant.create({
      data: {
        slug: `load-chat-${suffix}`,
        name: 'Load Chat',
        status: 'ACTIVE',
        contactEmail: `lc-${suffix}@test.dev`,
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
    agent = await prisma.agent.create({
      data: { tenantId: tenant.id, name: 'Support', slug: 'support', isDefault: true },
    });

    // A knowledge base big enough that retrieval does real work.
    const source = await prisma.dataSource.create({
      data: { tenantId: tenant.id, agentId: agent.id, type: 'RAW_TEXT', name: 'kb.md', status: 'CHUNKING' },
    });
    const passages = [
      'Refunds are accepted within thirty days of delivery to the original payment method.',
      ...Array.from(
        { length: 299 },
        (_, i) => `Policy note ${i}: shipping zone ${i % 17} takes ${i % 9} days.`,
      ),
    ];
    await prisma.knowledgeChunk.createMany({
      data: passages.map((content, index) => ({
        tenantId: tenant.id,
        agentId: agent.id,
        dataSourceId: source.id,
        chunkIndex: index,
        content,
        contentHash: `${source.id}-${index}`,
        tokenCount: Math.ceil(content.length / 4),
        namespace: `t_${tenant.id}:a_${agent.id}`,
      })),
    });
    const job = await prisma.ingestionJob.create({
      data: {
        tenantId: tenant.id,
        agentId: agent.id,
        dataSourceId: source.id,
        status: 'QUEUED',
        stage: 'EMBEDDING',
        nextRunAt: new Date(),
      },
    });
    await runIngestionJob(job.id);
  });

  for (let i = 0; i < CLIENTS + 2; i += 1) {
    const issued = await runWithContext({ tenantId: tenant.id, actorType: 'SYSTEM', requestId: 'load' }, () =>
      issueApiKey({ tenantId: tenant.id, name: `Load ${i}`, type: 'LIVE', scopes: [API_SCOPES.CHAT] }),
    );
    keys.push(issued.key);
  }
});

afterAll(async () => {
  await server?.close();
  await runAsSystem('chat load teardown', async () => {
    await prisma.tenant.delete({ where: { id: tenant.id } });
    await prisma.planVersion.deleteMany({ where: { planId: plan.id } });
    await prisma.plan.delete({ where: { id: plan.id } });
  });
});

const ask = (key) => () =>
  call(`${server.url}/v1/chat`, {
    method: 'POST',
    headers: { authorization: `Bearer ${key}` },
    body: { question: QUESTION },
  });

describe('chat under load', () => {
  it('answers every question, persists and meters each exactly once, within the SLO', async () => {
    const tasks = Array.from({ length: TOTAL }, (_, i) => ask(keys[i % CLIENTS]));
    const summary = await runLoad({ name: 'POST /v1/chat', concurrency: CLIENTS, tasks });

    expect(summary.statuses).toEqual({ 200: TOTAL });
    expect(summary.results.every((res) => res.body.data.answered === true)).toBe(true);

    const overheadP95 = summary.p95 - MODEL_DELAY_MS;
    console.log(
      `[load] chat platform overhead p95: ${overheadP95} ms (model stubbed at ${MODEL_DELAY_MS} ms)`,
    );
    expect(overheadP95).toBeLessThan(1500);

    const [conversations, metered] = await runAsSystem('count chat side effects', () =>
      Promise.all([
        prisma.conversation.count({ where: { tenantId: tenant.id } }),
        prisma.usageRecord.aggregate({
          where: { tenantId: tenant.id, metric: 'MESSAGES' },
          _sum: { quantity: true },
        }),
      ]),
    );
    expect(conversations).toBe(TOTAL);
    expect(Number(metered._sum.quantity)).toBe(TOTAL);
  });

  it('holds the per-credential limit exactly when one client bursts', async () => {
    // One key, 75 at once. An API key's budget is its own `rateLimitPerMin`
    // (60 by default), so a plan upgrade can raise it without a deploy.
    const burstKey = keys[CLIENTS];
    const tasks = Array.from({ length: 75 }, () => ask(burstKey));
    const summary = await runLoad({ name: 'chat burst, one key', concurrency: 75, tasks });

    // Exactly the budget, under contention: no request slips through a race in
    // the counter, and none is refused early.
    expect(summary.statuses).toEqual({ 200: 60, 429: 15 });
    const throttled = summary.results.find((res) => res.status === 429);
    expect(throttled.headers.get('retry-after')).toBeTruthy();
    expect(throttled.body.error.code).toBe('RATE_LIMITED');
  });

  it('caps one address at RATE_LIMIT_MAX a minute, whatever its keys allow', async () => {
    /*
     * Recorded behaviour, not an aspiration (Phase 32 finding). A customer
     * whose backend calls the API from one address is held to RATE_LIMIT_MAX
     * per minute across all of its keys, even when a key's own
     * `rateLimitPerMin` is higher. RATE_LIMIT_MAX must therefore be sized for
     * the largest single-server integration — see docs/load-testing.md.
     */
    const used = TOTAL + 75;
    const fresh = keys[CLIENTS + 1];
    const tasks = Array.from({ length: 30 }, () => ask(fresh));
    const summary = await runLoad({ name: 'chat, address ceiling', concurrency: 30, tasks });

    expect(summary.statuses).toEqual({ 200: IP_CEILING - used, 429: 30 - (IP_CEILING - used) });
  });
});
