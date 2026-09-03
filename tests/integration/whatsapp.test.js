import { createHmac } from 'node:crypto';

import request from 'supertest';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { hashPassword } from '../../src/lib/crypto.js';
import { prisma } from '../../src/lib/prisma.js';
import { runAsSystem } from '../../src/lib/tenant-scope.js';

/**
 * Phase 22, module 22.08 — the WhatsApp connector.
 *
 * ## What is stubbed
 *
 * Meta's Graph API. Everything else is the product: Postgres, the real
 * encryption, the real signature check, retrieval, the Phase 18 agent, the
 * conversation store and the routes.
 *
 * ## The four things worth being sure of
 *
 * 1. **A token never comes back out.** It is encrypted at rest and no read path
 *    returns it or a hint at it.
 * 2. **An unsigned webhook is refused**, and one tenant's signature cannot
 *    authorise another tenant's messages — one URL serves every customer.
 * 3. **A redelivery is not answered twice.** Meta retries generously; two
 *    answers is two model calls and two notifications on somebody's phone.
 * 4. **The 24-hour service window is honoured before Meta enforces it**, with a
 *    message a customer can act on rather than error code 131047.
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
        tokensIn: 80,
        tokensOut: 16,
        latencyMs: 3,
        finishReason: 'stop',
      };
    }),
  };
});

/**
 * Meta's Graph API.
 *
 * Records what was sent — with the token it was sent under, so a test can prove
 * the *decrypted* credential reached the wire.
 */
const meta = vi.hoisted(() => ({ sent: [], reads: [], fail: null, health: null, checkedWith: null }));

vi.mock('../../src/services/whatsapp.service.js', async (importOriginal) => {
  // The parsing, the signature check and the service-window arithmetic are pure
  // and are the real ones — they are half of what this file tests.
  const actual = await importOriginal();

  return {
    ...actual,
    sendText: vi.fn(async ({ credentials, to, text }) => {
      if (meta.fail) throw meta.fail;
      meta.sent.push({ kind: 'text', to, text, token: credentials.accessToken });
      return { messageId: `wamid.sent.${meta.sent.length}`, to };
    }),
    sendTemplate: vi.fn(async ({ credentials, to, template, variables }) => {
      if (meta.fail) throw meta.fail;
      meta.sent.push({ kind: 'template', to, template, variables, token: credentials.accessToken });
      return { messageId: `wamid.tpl.${meta.sent.length}`, to };
    }),
    markRead: vi.fn(async ({ messageId }) => meta.reads.push(messageId)),
    checkConnection: vi.fn(async (credentials) => {
      if (meta.health instanceof Error) throw meta.health;
      // Recorded, not returned: whatever a check returns lands in the public
      // `config`, so echoing a credential there would be the leak this file is
      // meant to catch.
      meta.checkedWith = credentials.accessToken;

      return (
        meta.health ?? {
          displayNumber: '+44 161 496 0000',
          verifiedName: 'Northwind Tools',
          qualityRating: 'GREEN',
        }
      );
    }),
  };
});

const { createApp } = await import('../../src/app.js');
const { runIngestionJob } = await import('../../src/services/ingestion.service.js');
await import('../../src/services/parsing.service.js');
const { receiveWebhook, verifySubscription } = await import(
  '../../src/services/whatsapp-channel.service.js'
);
const { parseWebhook, verifySignature, withinServiceWindow } = await import(
  '../../src/services/whatsapp.service.js'
);
const { runWithContext } = await import('../../src/lib/request-context.js');

const app = createApp();
const suffix = Date.now();
const PASSWORD = 'correct-horse-battery-staple';

/** Worded from the seeded passage — the embedding stub has no semantics. */
const REFUND_Q = 'Refunds are accepted within thirty days of delivery to which payment method?';

const PHONE_A = `1085550${String(suffix).slice(-4)}`;
const PHONE_B = `1085551${String(suffix).slice(-4)}`;
const SECRET_A = 'app-secret-for-tenant-a';
const SECRET_B = 'app-secret-for-tenant-b';
const TOKEN_A = 'EAAG-tenant-a-access-token';

let plan;
let planVersion;
let tenantA;
let tenantB;
let ownerA;
let editorA;
let agentA;
let agentB;

const cleanup = { tenants: [], plans: [] };

const login = async (email) => {
  const res = await request(app).post('/v1/auth/login').send({ email, password: PASSWORD });
  expect(res.status).toBe(200);
  return res.body.accessToken;
};

const as = (token) => ({
  get: (path) => request(app).get(path).set('Authorization', `Bearer ${token}`),
  post: (path) => request(app).post(path).set('Authorization', `Bearer ${token}`),
  del: (path) => request(app).delete(path).set('Authorization', `Bearer ${token}`),
});

const asTenant = (tenantId, fn) =>
  runWithContext({ tenantId, actorType: 'TENANT_USER', requestId: 'test' }, fn);

/** A webhook payload in the shape Meta really sends. */
function inbound({ phoneNumberId, from = '447700900123', text = REFUND_Q, id, type = 'text' }) {
  const message = { id: id ?? `wamid.${Math.random().toString(36).slice(2)}`, from, type };

  if (type === 'text') message.text = { body: text };
  if (type === 'audio') message.audio = { id: 'media-1' };
  if (type === 'image') message.image = { id: 'media-1', caption: text };

  return {
    object: 'whatsapp_business_account',
    entry: [
      {
        id: 'waba-1',
        changes: [
          {
            field: 'messages',
            value: {
              messaging_product: 'whatsapp',
              metadata: { display_phone_number: '441614960000', phone_number_id: phoneNumberId },
              contacts: [{ profile: { name: 'Alex' }, wa_id: from }],
              messages: [message],
            },
          },
        ],
      },
    ],
  };
}

const signOf = (payload, secret) =>
  `sha256=${createHmac('sha256', secret).update(JSON.stringify(payload), 'utf8').digest('hex')}`;

/** Deliver a payload as Meta would, through the real route. */
const deliver = (payload, secret) =>
  request(app)
    .post('/v1/webhooks/whatsapp')
    .set('Content-Type', 'application/json')
    .set('x-hub-signature-256', signOf(payload, secret))
    .send(payload);

/** Wait for the reply the handler sends after acknowledging. */
async function settle(count = 1) {
  for (let attempt = 0; attempt < 60; attempt += 1) {
    if (meta.sent.length >= count) return;
    await new Promise((resolve) => {
      setTimeout(resolve, 25);
    });
  }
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

/** Connect WhatsApp through the real service, so the credentials are encrypted. */
async function connect(tenantId, agentId, credentials) {
  const { connectIntegration } = await import('../../src/services/integration.service.js');

  return asTenant(tenantId, () =>
    connectIntegration({
      tenantId,
      type: 'WHATSAPP',
      agentId,
      credentials,
      actor: { userId: null },
    }),
  );
}

beforeAll(async () => {
  const passwordHash = await hashPassword(PASSWORD);

  await runAsSystem('whatsapp fixtures', async () => {
    plan = await prisma.plan.create({
      data: { key: `wa-plan-${suffix}`, name: 'WhatsApp Plan', currency: 'INR' },
    });
    cleanup.plans.push(plan.id);

    planVersion = await prisma.planVersion.create({
      data: {
        planId: plan.id,
        version: 1,
        isCurrent: true,
        monthlyPriceMinor: 100_000,
        features: { hybrid_search: true, whatsapp: true },
      },
    });

    const makeTenant = async (label) => {
      const tenant = await prisma.tenant.create({
        data: {
          slug: `wa-${label}-${suffix}`,
          name: `WA ${label}`,
          status: 'ACTIVE',
          contactEmail: `wa-${label}-${suffix}@test.dev`,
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
          email: `wa-${label}-owner-${suffix}@test.dev`,
          passwordHash,
          firstName: 'WA',
          lastName: 'Owner',
          role: 'OWNER',
          status: 'ACTIVE',
        },
      });

      const agent = await prisma.agent.create({
        data: { tenantId: tenant.id, name: `Support ${label}`, slug: 'support' },
      });

      return { tenant, owner, agent };
    };

    ({ tenant: tenantA, owner: ownerA, agent: agentA } = await makeTenant('a'));
    ({ tenant: tenantB, agent: agentB } = await makeTenant('b'));

    editorA = await prisma.tenantUser.create({
      data: {
        tenantId: tenantA.id,
        email: `wa-a-editor-${suffix}@test.dev`,
        passwordHash,
        firstName: 'WA',
        lastName: 'Editor',
        role: 'EDITOR',
        status: 'ACTIVE',
      },
    });
  });

  await seed(tenantA.id, agentA.id, 'handbook.md', [
    'Refunds are accepted within thirty days of delivery to the original payment method.',
  ]);
  await seed(tenantB.id, agentB.id, 'other.md', [
    'Our hardware margin is eleven per cent, which is commercially confidential.',
  ]);
});

afterAll(async () => {
  await runAsSystem('whatsapp teardown', async () => {
    await prisma.processedWebhook.deleteMany({ where: { tenantId: { in: cleanup.tenants } } });
    await prisma.tenant.deleteMany({ where: { id: { in: cleanup.tenants } } });
    await prisma.planVersion.deleteMany({ where: { planId: { in: cleanup.plans } } });
    await prisma.plan.deleteMany({ where: { id: { in: cleanup.plans } } });
  });
});

beforeEach(() => {
  llm.script = [];
  llm.calls = [];
  meta.sent = [];
  meta.reads = [];
  meta.fail = null;
  meta.health = null;
  meta.checkedWith = null;
});

afterEach(async () => {
  const leftover = llm.script.length;
  llm.script = [];

  await runAsSystem('reset', async () => {
    await prisma.processedWebhook.deleteMany({ where: { tenantId: { in: cleanup.tenants } } });
    await prisma.integration.deleteMany({ where: { tenantId: { in: cleanup.tenants } } });
    await prisma.conversation.deleteMany({ where: { tenantId: { in: cleanup.tenants } } });
    await prisma.usageRecord.deleteMany({ where: { tenantId: { in: cleanup.tenants } } });
  });

  expect(leftover).toBe(0);
});

// =============================================================================
//  Connecting (module 22.01)
// =============================================================================

describe('connecting WhatsApp', () => {
  it('stores the token encrypted and never hands it back', async () => {
    const token = await login(ownerA.email);

    const res = await as(token).post('/v1/tenant/integrations').send({
      type: 'WHATSAPP',
      agentId: agentA.id,
      credentials: { accessToken: TOKEN_A, phoneNumberId: PHONE_A, appSecret: SECRET_A },
    });

    expect(res.status).toBe(201);
    expect(res.body.data.status).toBe('CONNECTED');

    // Reported as set, and nothing more. Not a masked hint of the real value —
    // that would mean decrypting on every read.
    expect(res.body.data.credentials.accessToken).toBe('••••••••');
    expect(JSON.stringify(res.body)).not.toContain(TOKEN_A);

    // And in the database it is genuinely ciphertext.
    const stored = await runAsSystem('read', () =>
      prisma.integration.findFirst({ where: { tenantId: tenantA.id, type: 'WHATSAPP' } }),
    );

    expect(stored.credentials.accessToken).toMatch(/^v1\./);
    expect(JSON.stringify(stored.credentials)).not.toContain(TOKEN_A);
    // The phone number stays readable — it has to be searchable.
    expect(stored.credentials.phoneNumberId).toBe(PHONE_A);
  });

  it('sends the decrypted token to Meta, and only there', async () => {
    await connect(tenantA.id, agentA.id, {
      accessToken: TOKEN_A,
      phoneNumberId: PHONE_A,
      appSecret: SECRET_A,
    });

    // The health check ran with the real token: encrypted going in, decrypted
    // on the way to Meta, and nowhere in between.
    expect(meta.checkedWith).toBe(TOKEN_A);
  });

  it('refuses without the details it cannot work without', async () => {
    const token = await login(ownerA.email);

    const res = await as(token).post('/v1/tenant/integrations').send({
      type: 'WHATSAPP',
      agentId: agentA.id,
      credentials: { appSecret: SECRET_A },
    });

    expect(res.status).toBe(422);
    expect(JSON.stringify(res.body)).toMatch(/accessToken/);
  });

  it('keeps the stored token when a customer edits without re-typing it', async () => {
    /*
     * The UI cannot show the token back, so requiring it on every edit would
     * mean fetching it from Meta again to change a phone number.
     */
    await connect(tenantA.id, agentA.id, {
      accessToken: TOKEN_A,
      phoneNumberId: PHONE_A,
      appSecret: SECRET_A,
    });

    const token = await login(ownerA.email);
    const res = await as(token).post('/v1/tenant/integrations').send({
      type: 'WHATSAPP',
      agentId: agentA.id,
      credentials: { phoneNumberId: PHONE_B },
    });

    expect(res.status).toBe(201);
    // The token survived an edit that never mentioned it.
    expect(meta.checkedWith).toBe(TOKEN_A);

    const stored = await runAsSystem('read', () =>
      prisma.integration.findFirst({ where: { tenantId: tenantA.id, type: 'WHATSAPP' } }),
    );
    expect(stored.credentials.phoneNumberId).toBe(PHONE_B);
  });

  it('reports what Meta says when the token is wrong', async () => {
    meta.health = Object.assign(new Error('Error validating access token: Session has expired.'), {
      expose: true,
    });

    const connected = await connect(tenantA.id, agentA.id, {
      accessToken: 'expired',
      phoneNumberId: PHONE_A,
      appSecret: SECRET_A,
    });

    expect(connected.status).toBe('ERROR');
    // Meta's own words: they tell a customer exactly what to do.
    expect(connected.lastError).toMatch(/Session has expired/);
  });

  it('clears the credentials when disconnected', async () => {
    const connected = await connect(tenantA.id, agentA.id, {
      accessToken: TOKEN_A,
      phoneNumberId: PHONE_A,
      appSecret: SECRET_A,
    });

    const token = await login(ownerA.email);
    await as(token).del(`/v1/tenant/integrations/${connected.id}`);

    const stored = await runAsSystem('read', () =>
      prisma.integration.findFirst({ where: { tenantId: tenantA.id, type: 'WHATSAPP' } }),
    );

    // A disconnected integration still holding a live token is a customer
    // believing they revoked access when they have not.
    expect(stored.credentials).toEqual({});
    expect(stored.deletedAt).toBeTruthy();
  });

  it('is Owner-only to change and open to everyone to read', async () => {
    const editor = await login(editorA.email);

    const read = await as(editor).get('/v1/tenant/integrations');
    expect(read.status).toBe(200);

    const write = await as(editor).post('/v1/tenant/integrations').send({
      type: 'WHATSAPP',
      agentId: agentA.id,
      credentials: { accessToken: TOKEN_A, phoneNumberId: PHONE_A },
    });
    expect(write.status).toBe(403);
  });

  it('will not connect another workspace’s agent', async () => {
    const token = await login(ownerA.email);

    const res = await as(token).post('/v1/tenant/integrations').send({
      type: 'WHATSAPP',
      agentId: agentB.id,
      credentials: { accessToken: TOKEN_A, phoneNumberId: PHONE_A },
    });

    expect(res.status).toBe(404);
  });
});

// =============================================================================
//  The webhook (module 22.02)
// =============================================================================

describe('Meta’s handshake', () => {
  it('echoes the challenge for a token a workspace actually uses', async () => {
    await connect(tenantA.id, agentA.id, {
      accessToken: TOKEN_A,
      phoneNumberId: PHONE_A,
      appSecret: SECRET_A,
      verifyToken: 'the-verify-token',
    });

    const res = await request(app)
      .get('/v1/webhooks/whatsapp')
      .query({ 'hub.mode': 'subscribe', 'hub.verify_token': 'the-verify-token', 'hub.challenge': '12345' });

    expect(res.status).toBe(200);
    // Byte for byte, as plain text. A JSON envelope fails the handshake with no
    // explanation from Meta.
    expect(res.text).toBe('12345');
  });

  it('refuses a token nobody uses', async () => {
    const res = await request(app)
      .get('/v1/webhooks/whatsapp')
      .query({ 'hub.mode': 'subscribe', 'hub.verify_token': 'guessed', 'hub.challenge': '1' });

    expect(res.status).toBe(403);
  });

  it('refuses a request that is not a subscription', async () => {
    await expect(verifySubscription({ 'hub.mode': 'unsubscribe' })).rejects.toThrow();
  });
});

describe('signatures', () => {
  it('accepts one signed with the tenant’s own app secret', async () => {
    await connect(tenantA.id, agentA.id, {
      accessToken: TOKEN_A,
      phoneNumberId: PHONE_A,
      appSecret: SECRET_A,
    });

    llm.script.push('Thirty days, to the original method [1].');

    const res = await deliver(inbound({ phoneNumberId: PHONE_A }), SECRET_A);

    expect(res.status).toBe(200);
    expect(res.body.accepted).toBe(1);

    await settle();
    expect(meta.sent[0].text).toContain('Thirty days');
  });

  it('refuses an unsigned delivery', async () => {
    await connect(tenantA.id, agentA.id, {
      accessToken: TOKEN_A,
      phoneNumberId: PHONE_A,
      appSecret: SECRET_A,
    });

    const res = await request(app)
      .post('/v1/webhooks/whatsapp')
      .set('Content-Type', 'application/json')
      .send(inbound({ phoneNumberId: PHONE_A }));

    // Not acknowledged: this is not Meta, and saying "received" would hide it.
    expect(res.status).toBe(403);
    expect(llm.calls).toHaveLength(0);
  });

  it('will not let one tenant’s secret authorise another tenant’s messages', async () => {
    /*
     * One URL serves every customer, and each has their own app secret. A build
     * that verified against a platform-wide secret would let any connected
     * customer forge messages for any other.
     */
    await connect(tenantA.id, agentA.id, {
      accessToken: TOKEN_A,
      phoneNumberId: PHONE_A,
      appSecret: SECRET_A,
    });

    const res = await deliver(inbound({ phoneNumberId: PHONE_A }), SECRET_B);

    expect(res.status).toBe(403);
    expect(llm.calls).toHaveLength(0);
  });

  it('checks the raw bytes, not a re-serialised body', () => {
    // Re-serialising changes key order and whitespace, and the signature stops
    // matching for reasons nobody can debug.
    const raw = '{ "a" : 1 }';
    const signature = `sha256=${createHmac('sha256', SECRET_A).update(raw, 'utf8').digest('hex')}`;

    expect(verifySignature({ rawBody: raw, signature, appSecret: SECRET_A })).toBe(true);
    expect(
      verifySignature({
        rawBody: JSON.stringify(JSON.parse(raw)),
        signature,
        appSecret: SECRET_A,
      }),
    ).toBe(false);
  });

  it('refuses when there is no signature or no secret', () => {
    expect(verifySignature({ rawBody: '{}', signature: '', appSecret: SECRET_A })).toBe(false);
    expect(verifySignature({ rawBody: '{}', signature: 'sha256=x', appSecret: '' })).toBe(false);
  });

  it('ignores a delivery for a number nobody has connected', async () => {
    const res = await deliver(inbound({ phoneNumberId: '999999999' }), SECRET_A);

    // Acknowledged, because Meta must not retry it forever.
    expect(res.status).toBe(200);
    expect(res.body.accepted).toBe(0);
  });
});

// =============================================================================
//  Answering (module 22.05)
// =============================================================================

describe('answering a message', () => {
  beforeEach(async () => {
    await connect(tenantA.id, agentA.id, {
      accessToken: TOKEN_A,
      phoneNumberId: PHONE_A,
      appSecret: SECRET_A,
    });
  });

  it('replies to the number it came from, with the agent’s answer', async () => {
    llm.script.push('Thirty days, to the original payment method [1].');

    await deliver(inbound({ phoneNumberId: PHONE_A, from: '447700900123' }), SECRET_A);
    await settle();

    expect(meta.sent[0]).toMatchObject({ kind: 'text', to: '447700900123' });
    expect(meta.sent[0].text).toContain('Thirty days');
    // Sent under the decrypted token.
    expect(meta.sent[0].token).toBe(TOKEN_A);
  });

  it('marks the message read', async () => {
    llm.script.push('Thirty days [1].');

    await deliver(inbound({ phoneNumberId: PHONE_A, id: 'wamid.read-me' }), SECRET_A);
    await settle();

    // An unread message somebody sent five minutes ago reads as nobody being
    // there.
    expect(meta.reads).toContain('wamid.read-me');
  });

  it('keeps one customer’s messages in one conversation', async () => {
    llm.script.push('Thirty days [1].', 'Still thirty days [1].');

    await deliver(inbound({ phoneNumberId: PHONE_A, from: '447700900555' }), SECRET_A);
    await settle(1);
    await deliver(inbound({ phoneNumberId: PHONE_A, from: '447700900555' }), SECRET_A);
    await settle(2);

    const conversations = await runAsSystem('read', () =>
      prisma.conversation.findMany({ where: { tenantId: tenantA.id, channel: 'WHATSAPP' } }),
    );

    expect(conversations).toHaveLength(1);
    expect(conversations[0].externalId).toBe('447700900555');
    expect(conversations[0].messageCount).toBe(4);
  });

  it('does not answer a redelivery twice', async () => {
    /*
     * Meta retries anything it does not get a fast 2xx for. Two answers is two
     * model calls, two lines in a transcript and two notifications on somebody's
     * phone.
     */
    llm.script.push('Thirty days [1].');
    const payload = inbound({ phoneNumberId: PHONE_A, id: 'wamid.duplicate' });

    const first = await deliver(payload, SECRET_A);
    await settle();
    const second = await deliver(payload, SECRET_A);

    expect(first.body.accepted).toBe(1);
    expect(second.body.accepted).toBe(0);
    expect(second.body.skipped).toBe(1);
    expect(meta.sent).toHaveLength(1);
  });

  it('says so when it cannot read the message', async () => {
    // Silence reads as the business ignoring them.
    await deliver(inbound({ phoneNumberId: PHONE_A, type: 'audio' }), SECRET_A);
    await settle();

    expect(meta.sent[0].text).toMatch(/only read written messages/i);
    expect(llm.calls).toHaveLength(0);
  });

  it('answers the caption on a picture', async () => {
    llm.script.push('Thirty days [1].');

    await deliver(
      inbound({ phoneNumberId: PHONE_A, type: 'image', text: REFUND_Q }),
      SECRET_A,
    );
    await settle();

    // A caption is a real question with a picture attached.
    expect(meta.sent[0].text).toContain('Thirty days');
  });

  it('meters the message', async () => {
    llm.script.push('Thirty days [1].');

    await deliver(inbound({ phoneNumberId: PHONE_A }), SECRET_A);
    await settle();

    const usage = await runAsSystem('read usage', () =>
      prisma.usageRecord.findMany({ where: { tenantId: tenantA.id, metric: 'MESSAGES' } }),
    );

    expect(usage).toHaveLength(1);
    expect(usage[0].meta.channel).toBe('whatsapp');
  });

  it('keeps Meta’s id on the stored message', async () => {
    llm.script.push('Thirty days [1].');

    await deliver(inbound({ phoneNumberId: PHONE_A, id: 'wamid.trace-me' }), SECRET_A);
    await settle();

    const message = await runAsSystem('read', () =>
      prisma.message.findFirst({
        where: { tenantId: tenantA.id, role: 'USER' },
        orderBy: { createdAt: 'desc' },
      }),
    );

    // The only way to tie a delivery receipt — or a complaint — back to a line
    // in a transcript.
    expect(message.meta.whatsappMessageId).toBe('wamid.trace-me');
  });

  it('answers with the tenant’s own agent and documents', async () => {
    await connect(tenantB.id, agentB.id, {
      accessToken: 'EAAG-tenant-b',
      phoneNumberId: PHONE_B,
      appSecret: SECRET_B,
    });

    llm.script.push('Thirty days [1].');

    await deliver(inbound({ phoneNumberId: PHONE_A }), SECRET_A);
    await settle();

    const conversations = await runAsSystem('read', () =>
      prisma.conversation.findMany({ where: { channel: 'WHATSAPP', externalId: '447700900123' } }),
    );

    // One conversation, in tenant A. A message arriving on A's number must never
    // reach B's agent.
    expect(conversations).toHaveLength(1);
    expect(conversations[0].tenantId).toBe(tenantA.id);
    expect(conversations[0].agentId).toBe(agentA.id);
  });
});

// =============================================================================
//  The 24-hour service window (modules 22.03, 22.04, 22.07)
// =============================================================================

describe('the service window', () => {
  it('is open for a day after the customer wrote', () => {
    const now = new Date('2026-09-03T12:00:00Z');

    expect(withinServiceWindow(new Date('2026-09-03T11:00:00Z'), now)).toBe(true);
    expect(withinServiceWindow(new Date('2026-09-02T12:00:01Z'), now)).toBe(true);
    expect(withinServiceWindow(new Date('2026-09-02T11:59:59Z'), now)).toBe(false);
    // Never written: a business cannot message somebody first.
    expect(withinServiceWindow(null, now)).toBe(false);
  });

  it('refuses a test send to somebody who has never written', async () => {
    await connect(tenantA.id, agentA.id, {
      accessToken: TOKEN_A,
      phoneNumberId: PHONE_A,
      appSecret: SECRET_A,
    });

    const token = await login(ownerA.email);
    const res = await as(token).post('/v1/tenant/whatsapp/test').send({ to: '+44 7700 900999' });

    expect(res.status).toBe(409);
    // Something a customer can act on, rather than Meta's "(#131047)".
    expect(res.body.error.message).toMatch(/message you again|Send a message to your number/i);
    expect(meta.sent).toHaveLength(0);
  });

  it('allows a test send once the customer has written', async () => {
    await connect(tenantA.id, agentA.id, {
      accessToken: TOKEN_A,
      phoneNumberId: PHONE_A,
      appSecret: SECRET_A,
    });

    llm.script.push('Thirty days [1].');
    await deliver(inbound({ phoneNumberId: PHONE_A, from: '447700900777' }), SECRET_A);
    await settle(1);

    const token = await login(ownerA.email);
    const res = await as(token)
      .post('/v1/tenant/whatsapp/test')
      .send({ to: '447700900777', text: 'Testing, one two three.' });

    expect(res.status).toBe(200);
    expect(meta.sent.at(-1).text).toBe('Testing, one two three.');
  });

  it('normalises a number typed the way people type them', async () => {
    await connect(tenantA.id, agentA.id, {
      accessToken: TOKEN_A,
      phoneNumberId: PHONE_A,
      appSecret: SECRET_A,
    });

    llm.script.push('Thirty days [1].');
    await deliver(inbound({ phoneNumberId: PHONE_A, from: '447700900888' }), SECRET_A);
    await settle(1);

    const token = await login(ownerA.email);
    // Meta rejects anything but digits, and this is how a contact card reads.
    const res = await as(token).post('/v1/tenant/whatsapp/test').send({ to: '+44 7700 900-888' });

    expect(res.status).toBe(200);
    expect(meta.sent.at(-1).to).toBe('447700900888');
  });

  it('sends a template, which is the only thing allowed outside the window', async () => {
    await connect(tenantA.id, agentA.id, {
      accessToken: TOKEN_A,
      phoneNumberId: PHONE_A,
      appSecret: SECRET_A,
    });

    const token = await login(ownerA.email);
    const res = await as(token).post('/v1/tenant/whatsapp/template').send({
      to: '447700900123',
      template: 'order_update',
      variables: ['A-1024', 'Friday'],
    });

    expect(res.status).toBe(200);
    expect(meta.sent[0]).toMatchObject({
      kind: 'template',
      template: 'order_update',
      variables: ['A-1024', 'Friday'],
    });
  });

  it('rejects a template name Meta would reject', async () => {
    await connect(tenantA.id, agentA.id, {
      accessToken: TOKEN_A,
      phoneNumberId: PHONE_A,
      appSecret: SECRET_A,
    });

    const token = await login(ownerA.email);
    const res = await as(token)
      .post('/v1/tenant/whatsapp/template')
      .send({ to: '447700900123', template: 'Order Update' });

    // Better than "(#132001) Template name does not exist" from Meta.
    expect(res.status).toBe(422);
  });

  it('refuses to send while the connection is unverified', async () => {
    meta.health = new Error('Error validating access token.');

    await connect(tenantA.id, agentA.id, {
      accessToken: 'broken',
      phoneNumberId: PHONE_A,
      appSecret: SECRET_A,
    });

    const token = await login(ownerA.email);
    const res = await as(token).post('/v1/tenant/whatsapp/test').send({ to: '447700900123' });

    expect(res.status).toBe(409);
  });
});

// =============================================================================
//  Reading Meta's payloads
// =============================================================================

describe('reading a webhook payload', () => {
  it('pulls out the message, the sender and their name', () => {
    const { messages, phoneNumberId } = parseWebhook(inbound({ phoneNumberId: PHONE_A }));

    expect(phoneNumberId).toBe(PHONE_A);
    expect(messages).toHaveLength(1);
    expect(messages[0]).toMatchObject({ from: '447700900123', name: 'Alex', text: REFUND_Q });
  });

  it('separates delivery receipts from messages', () => {
    const payload = {
      entry: [
        {
          changes: [
            {
              value: {
                metadata: { phone_number_id: PHONE_A },
                statuses: [
                  { id: 'wamid.1', status: 'delivered', recipient_id: '447700900123', timestamp: '1756900000' },
                  { id: 'wamid.2', status: 'failed', errors: [{ title: 'Re-engagement message' }] },
                ],
              },
            },
          ],
        },
      ],
    };

    const { messages, statuses } = parseWebhook(payload);

    expect(messages).toHaveLength(0);
    expect(statuses).toHaveLength(2);
    expect(statuses[1].error).toBe('Re-engagement message');
  });

  it('survives a shape it has never seen', () => {
    // Meta sends account changes through the same endpoint.
    expect(parseWebhook({})).toEqual({ messages: [], statuses: [], phoneNumberId: null });
    expect(parseWebhook({ entry: [{ changes: [{ field: 'account_update', value: {} }] }] })
      .messages).toEqual([]);
  });

  it('returns nothing readable for a message with no words', async () => {
    const { messages } = parseWebhook(inbound({ phoneNumberId: PHONE_A, type: 'audio' }));
    expect(messages[0].text).toBe('');
    // The raw message is kept, so somebody debugging can see why.
    expect(messages[0].raw.type).toBe('audio');
  });

  it('acknowledges a payload with nothing in it', async () => {
    const result = await receiveWebhook({ payload: {}, rawBody: '{}', signature: 'x' });
    expect(result).toEqual({ accepted: 0, skipped: 0 });
  });
});

// =============================================================================
//  The hub (module 22.06)
// =============================================================================

describe('the integrations hub', () => {
  it('lists what can be connected and what each needs', async () => {
    const token = await login(ownerA.email);
    const res = await as(token).get('/v1/tenant/integrations/catalog');

    expect(res.status).toBe(200);
    expect(res.body.data.find((entry) => entry.type === 'WHATSAPP')).toMatchObject({
      label: 'WhatsApp Business',
      feature: 'whatsapp',
    });
  });

  it('shows the connection and what Meta said about it', async () => {
    await connect(tenantA.id, agentA.id, {
      accessToken: TOKEN_A,
      phoneNumberId: PHONE_A,
      appSecret: SECRET_A,
    });

    const token = await login(ownerA.email);
    const res = await as(token).get('/v1/tenant/whatsapp/status');

    expect(res.body.data.connected).toBe(true);
    expect(res.body.data.verifiedName).toBe('Northwind Tools');
    // A number that gets reported is downgraded and eventually stops sending;
    // a customer should see that coming.
    expect(res.body.data.qualityRating).toBe('GREEN');
  });

  it('says plainly when nothing is connected', async () => {
    const token = await login(ownerA.email);
    const res = await as(token).get('/v1/tenant/whatsapp/status');

    expect(res.body.data.connected).toBe(false);
    expect(res.body.data.reason).toMatch(/not connected/i);
  });

  it('re-checks on request', async () => {
    const connected = await connect(tenantA.id, agentA.id, {
      accessToken: TOKEN_A,
      phoneNumberId: PHONE_A,
      appSecret: SECRET_A,
    });

    meta.health = new Error('Error validating access token: Session has expired.');

    const token = await login(ownerA.email);
    const res = await as(token).post(`/v1/tenant/integrations/${connected.id}/check`);

    expect(res.body.data.status).toBe('ERROR');
    expect(res.body.data.lastError).toMatch(/Session has expired/);
  });

  it('will not show another workspace’s integration', async () => {
    const connected = await connect(tenantA.id, agentA.id, {
      accessToken: TOKEN_A,
      phoneNumberId: PHONE_A,
      appSecret: SECRET_A,
    });

    const otherToken = await login(`wa-b-owner-${suffix}@test.dev`);
    const res = await as(otherToken).get(`/v1/tenant/integrations/${connected.id}`);

    expect(res.status).toBe(404);
  });

  it('needs authentication', async () => {
    const res = await request(app).get('/v1/tenant/integrations');
    expect(res.status).toBe(401);
  });
});
