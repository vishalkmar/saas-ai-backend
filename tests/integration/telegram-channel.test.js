/* eslint-disable require-atomic-updates -- fixtures are built once, in order, in beforeAll. */
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { hashPassword } from '../../src/lib/crypto.js';
import { prisma } from '../../src/lib/prisma.js';
import { runAsSystem } from '../../src/lib/tenant-scope.js';
import { versionData } from '../helpers/plan-version.js';

/**
 * Telegram as a channel (2026-11-18): connect with a token, receive updates by
 * webhook or by polling, answer with the agent, hold for a human, and never
 * touch the real Telegram — `callTelegram` is replaced; the mapping and the
 * update parsing are the real ones.
 */

const tg = vi.hoisted(() => ({
  calls: [],
  updates: [],
  me: { id: 1, username: 'acme_help_bot', first_name: 'Acme Help' },
}));

vi.mock('../../src/lib/telegram.js', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    callTelegram: vi.fn(async (token, method, body) => {
      tg.calls.push({ token, method, body });
      if (token.endsWith('REVOKED_TOKEN_REVOKED_TOKEN_REVOKED')) throw new Error('Unauthorized');
      if (method === 'getMe') return tg.me;
      if (method === 'getUpdates') return tg.updates.filter((u) => u.update_id >= (body.offset ?? 0));
      if (method === 'sendMessage') return { message_id: tg.calls.length };
      return true;
    }),
  };
});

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

vi.mock('../../src/lib/llm.js', async (importOriginal) => ({
  ...(await importOriginal()),
  llmCapability: () => ({ available: true, models: ['scripted/a'], reason: null }),
  complete: vi.fn(async () => ({
    text: 'Refunds go back to the original payment method within thirty days.',
    model: 'scripted/a',
    tried: ['scripted/a'],
    tokensIn: 60,
    tokensOut: 12,
    latencyMs: 2,
    finishReason: 'stop',
  })),
}));

const { createApp } = await import('../../src/app.js');
const { runIngestionJob } = await import('../../src/services/ingestion.service.js');
await import('../../src/services/parsing.service.js');
const { pollOnce } = await import('../../src/services/telegram-channel.service.js');

const app = createApp();
const suffix = String(Date.now()).slice(-9);
const PASSWORD = 'correct-horse-battery-staple';
const BOT_ID = `70${suffix.slice(0, 8)}`;
const TOKEN = `${BOT_ID}:AAHk3jQ9xZ_vLpR2mN8sT4uW6yB1cD5eF7g`;
const QUESTION = 'Refunds are accepted within thirty days of delivery to which payment method?';

const cleanup = { tenants: [], plans: [] };
const ids = {};
let token;

const as = (who = token) => ({
  get: (path) => request(app).get(path).set('Authorization', `Bearer ${who}`),
  post: (path) => request(app).post(path).set('Authorization', `Bearer ${who}`),
  del: (path) => request(app).delete(path).set('Authorization', `Bearer ${who}`),
});

const update = (id, text, { chatType = 'private', chatId = 5550001 } = {}) => ({
  update_id: id,
  message: {
    message_id: id,
    chat: { id: chatId, type: chatType },
    from: { id: chatId, first_name: 'Asha' },
    text,
  },
});

const sent = (method = 'sendMessage') => tg.calls.filter((call) => call.method === method);

async function settle(count) {
  for (let i = 0; i < 80 && sent().length < count; i += 1) {
    await new Promise((resolve) => {
      setTimeout(resolve, 25);
    });
  }
}

const secretOf = async () => {
  const row = await runAsSystem('read', () =>
    prisma.integration.findFirst({ where: { tenantId: ids.tenant, type: 'TELEGRAM', deletedAt: null } }),
  );
  const { withCredentials } = await import('../../src/services/integration.service.js');
  return withCredentials(row, (credentials) => credentials.webhookSecret);
};

beforeAll(async () => {
  const passwordHash = await hashPassword(PASSWORD);
  await runAsSystem('telegram fixtures', async () => {
    const plan = await prisma.plan.create({ data: { key: `tg-${suffix}`, name: 'TG', currency: 'INR' } });
    cleanup.plans.push(plan.id);
    const version = await prisma.planVersion.create({
      data: versionData({
        planId: plan.id,
        version: 1,
        isCurrent: true,
        monthlyPriceMinor: 1000,
        monthlyMessageQuota: 1000,
        features: {},
      }), include: { limits: true },
    });
    for (const key of ['a', 'b']) {
      const tenant = await prisma.tenant.create({
        data: {
          slug: `tg-${key}-${suffix}`,
          name: `TG ${key}`,
          status: 'ACTIVE',
          contactEmail: `tg-${key}-${suffix}@test.dev`,
        },
      });
      cleanup.tenants.push(tenant.id);
      await prisma.subscription.create({
        data: {
          tenantId: tenant.id,
          planId: plan.id,
          planVersionId: version.id,
          status: 'ACTIVE',
          amountMinor: 1000,
          currentPeriodStart: new Date(),
          currentPeriodEnd: new Date(Date.now() + 30 * 86_400_000),
        },
      });
      await prisma.tenantUser.create({
        data: {
          tenantId: tenant.id,
          email: `tg-${key}-owner-${suffix}@test.dev`,
          passwordHash,
          firstName: 'O',
          lastName: key,
          role: 'OWNER',
          status: 'ACTIVE',
        },
      });
      const agent = await prisma.agent.create({
        data: { tenantId: tenant.id, name: 'Support', slug: 'support', isDefault: true },
      });
      ids[key === 'a' ? 'tenant' : 'otherTenant'] = tenant.id;
      ids[key === 'a' ? 'agent' : 'otherAgent'] = agent.id;
    }

    const source = await prisma.dataSource.create({
      data: {
        tenantId: ids.tenant,
        agentId: ids.agent,
        type: 'RAW_TEXT',
        name: 'policy.md',
        status: 'CHUNKING',
      },
    });
    await prisma.knowledgeChunk.create({
      data: {
        tenantId: ids.tenant,
        agentId: ids.agent,
        dataSourceId: source.id,
        chunkIndex: 0,
        content: 'Refunds are accepted within thirty days of delivery to the original payment method.',
        contentHash: `${source.id}-0`,
        tokenCount: 20,
        namespace: `t_${ids.tenant}:a_${ids.agent}`,
      },
    });
    const job = await prisma.ingestionJob.create({
      data: {
        tenantId: ids.tenant,
        agentId: ids.agent,
        dataSourceId: source.id,
        status: 'QUEUED',
        stage: 'EMBEDDING',
        nextRunAt: new Date(),
      },
    });
    await runIngestionJob(job.id);
  });

  token = (
    await request(app)
      .post('/v1/auth/login')
      .send({ email: `tg-a-owner-${suffix}@test.dev`, password: PASSWORD })
  ).body.accessToken;
  ids.otherToken = (
    await request(app)
      .post('/v1/auth/login')
      .send({ email: `tg-b-owner-${suffix}@test.dev`, password: PASSWORD })
  ).body.accessToken;
}, 120_000);

afterAll(async () => {
  await runAsSystem('telegram teardown', async () => {
    await prisma.processedWebhook.deleteMany({
      where: { provider: 'TELEGRAM', tenantId: { in: cleanup.tenants } },
    });
    await prisma.tenant.deleteMany({ where: { id: { in: cleanup.tenants } } });
    await prisma.planVersion.deleteMany({ where: { planId: { in: cleanup.plans } } });
    await prisma.plan.deleteMany({ where: { id: { in: cleanup.plans } } });
  });
});

beforeEach(() => {
  tg.calls.length = 0;
  tg.updates = [];
});

describe('connecting a Telegram bot', () => {
  it('refuses something that is not a bot token, without calling Telegram', async () => {
    const res = await as()
      .post('/v1/tenant/integrations')
      .send({ type: 'TELEGRAM', agentId: ids.agent, credentials: { botToken: 'hello' } });
    expect(res.status).toBe(422);
    expect(JSON.stringify(res.body)).toMatch(/BotFather/);
    expect(tg.calls).toHaveLength(0);
  });

  it('connects with just the token, asks who the bot is, and polls where Telegram cannot reach us', async () => {
    const res = await as()
      .post('/v1/tenant/integrations')
      .send({ type: 'TELEGRAM', agentId: ids.agent, credentials: { botToken: TOKEN } });
    expect(res.status).toBe(201);
    expect(res.body.data).toMatchObject({
      status: 'CONNECTED',
      config: { botUsername: 'acme_help_bot', mode: 'polling', link: 'https://t.me/acme_help_bot' },
    });
    // The token is never shown back.
    expect(JSON.stringify(res.body)).not.toContain('AAHk3jQ9');
    expect(tg.calls.map((call) => call.method)).toEqual(['getMe', 'deleteWebhook']);
    ids.integration = res.body.data.id;
  });

  it('records Telegram’s own reason when the token is revoked', async () => {
    const res = await as(ids.otherToken)
      .post('/v1/tenant/integrations')
      .send({
        type: 'TELEGRAM',
        agentId: ids.otherAgent,
        credentials: { botToken: `${BOT_ID}9:AAREVOKED_TOKEN_REVOKED_TOKEN_REVOKED` },
      });
    expect(res.body.data).toMatchObject({ status: 'ERROR', lastError: 'Unauthorized' });
  });
});

describe('a message arriving by webhook', () => {
  const push = (body, secret) =>
    request(app)
      .post(`/v1/webhooks/telegram/${BOT_ID}`)
      .set('x-telegram-bot-api-secret-token', secret)
      .send(body);

  it('refuses an update without the secret, and drops one for an unknown bot', async () => {
    expect((await push(update(1, 'hi'), 'guess')).status).toBe(401);
    const unknown = await request(app).post('/v1/webhooks/telegram/123456789').send(update(1, 'hi'));
    expect(unknown.status).toBe(200);
    expect(unknown.body.accepted).toBe(0);
    expect(sent()).toHaveLength(0);
  });

  it('answers with the agent, once, however often Telegram delivers it', async () => {
    const secret = await secretOf();
    const first = await push(update(101, QUESTION), secret);
    const again = await push(update(101, QUESTION), secret);
    expect(first.body.accepted).toBe(1);
    expect(again.body.accepted).toBe(0);

    await settle(1);
    expect(sent()).toHaveLength(1);
    expect(sent()[0].body).toMatchObject({
      chat_id: '5550001',
      text: expect.stringContaining('original payment method'),
    });

    const conversation = await runAsSystem('read', () =>
      prisma.conversation.findFirst({
        where: { tenantId: ids.tenant, channel: 'TELEGRAM', externalId: '5550001' },
      }),
    );
    expect(conversation).not.toBeNull();
  });

  it('ignores group chats', async () => {
    const res = await push(
      update(102, 'hello all', { chatType: 'group', chatId: -100123 }),
      await secretOf(),
    );
    expect(res.body.accepted).toBe(0);
  });

  it('holds a conversation a teammate has taken over, for the Inbox', async () => {
    await runAsSystem('take over', () =>
      prisma.conversation.updateMany({
        where: { tenantId: ids.tenant, channel: 'TELEGRAM', externalId: '5550001' },
        data: { humanTakeover: true },
      }),
    );
    await push(update(103, 'Is anyone there?'), await secretOf());
    await new Promise((resolve) => {
      setTimeout(resolve, 200);
    });
    expect(sent()).toHaveLength(0);
    await runAsSystem('hand back', () =>
      prisma.conversation.updateMany({
        where: { tenantId: ids.tenant, channel: 'TELEGRAM' },
        data: { humanTakeover: false },
      }),
    );
  });
});

describe('a message arriving by polling', () => {
  it('fetches, answers, and remembers where it got to', async () => {
    tg.updates = [update(201, QUESTION, { chatId: 5550002 })];
    const pass = await pollOnce();
    expect(pass.updates).toBe(1);
    expect(sent()).toHaveLength(1);

    const row = await runAsSystem('read', () =>
      prisma.integration.findUnique({ where: { id: ids.integration } }),
    );
    expect(row.config.offset).toBe(202);

    tg.calls.length = 0;
    await pollOnce();
    expect(tg.calls.find((call) => call.method === 'getUpdates').body.offset).toBe(202);
    expect(sent()).toHaveLength(0);
  });
});

describe('the hub', () => {
  it('lists Telegram in the catalog, and keeps each workspace to its own bot', async () => {
    const catalog = await as().get('/v1/tenant/integrations/catalog');
    expect(catalog.body.data.map((item) => item.type)).toContain('TELEGRAM');

    const theirs = await as(ids.otherToken).get(`/v1/tenant/integrations/${ids.integration}`);
    expect(theirs.status).toBe(404);
  });
});
