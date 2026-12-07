import { createHmac } from 'node:crypto';

import request from 'supertest';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { hashPassword } from '../../src/lib/crypto.js';
import { prisma } from '../../src/lib/prisma.js';
import { runAsSystem } from '../../src/lib/tenant-scope.js';

/**
 * Phase 39 — the Inbox.
 *
 * Meta's Graph API and the AI agent's `ask()` are stubbed (as in bots.test.js);
 * the webhook route, the bot runtime, the inbox and Postgres are real.
 *
 * What matters:
 * 1. Every conversation lands in the inbox, filed correctly (New → Open →
 *    Resolved, Spam), with an unread count that a teammate opening it clears.
 * 2. **Intervene means silence from automation.** Once a teammate takes over,
 *    neither a bot nor the agent answers — until it is handed back.
 * 3. A teammate's reply goes out on WhatsApp, only inside the 24-hour window,
 *    and its ticks move forward with Meta's receipts, never backwards.
 * 4. One workspace never sees another's conversations.
 */

const meta = vi.hoisted(() => ({ sent: [], media: null }));
const agent = vi.hoisted(() => ({ asked: [] }));

vi.mock('../../src/services/whatsapp.service.js', async (importOriginal) => {
  const actual = await importOriginal();
  const send = (entry) => {
    meta.sent.push(entry);
    return { messageId: `wamid.out.${meta.sent.length}`, to: entry.to };
  };
  return {
    ...actual,
    sendText: vi.fn(async ({ to, text }) => send({ type: 'text', to, text })),
    sendMessage: vi.fn(async ({ to, message }) => send({ ...message, to })),
    markRead: vi.fn(async () => {}),
    checkConnection: vi.fn(async () => ({ displayNumber: '+91 90000 00000', verifiedName: 'Traveon' })),
    fetchMedia: vi.fn(async ({ mediaId }) => {
      meta.media = mediaId;
      return { body: new Blob(['jpeg-bytes']).stream(), mimeType: 'image/jpeg', size: 10 };
    }),
  };
});

vi.mock('../../src/services/conversation.service.js', async (importOriginal) => {
  const actual = await importOriginal();
  const { prisma: db } = await import('../../src/lib/prisma.js');
  const { runAsSystem: system } = await import('../../src/lib/tenant-scope.js');
  return {
    ...actual,
    // Records the turn the way the real one does, so the inbox has something to list.
    ask: vi.fn(async ({ tenantId, agentId, question, externalId, endUser }) => {
      agent.asked.push(question);
      const conversation =
        (await db.conversation.findFirst({ where: { tenantId, channel: 'WHATSAPP', externalId } })) ??
        (await system('test', () =>
          db.conversation.create({
            data: { tenantId, agentId, channel: 'WHATSAPP', externalId, endUserIdentifier: externalId, endUserName: endUser?.name },
          }),
        ));
      await system('test', () =>
        db.$transaction([
          db.message.create({ data: { tenantId, conversationId: conversation.id, role: 'USER', content: question } }),
          db.message.create({ data: { tenantId, conversationId: conversation.id, role: 'ASSISTANT', content: 'From the agent.' } }),
          db.conversation.update({
            where: { id: conversation.id },
            data: { lastMessageAt: new Date(), lastMessagePreview: 'From the agent.', unreadCount: { increment: 1 }, messageCount: { increment: 2 } },
          }),
        ]),
      );
      return { answer: 'From the agent.', answered: true, reason: null, conversationId: conversation.id, citations: [] };
    }),
  };
});

const { createApp } = await import('../../src/app.js');
const { runWithContext } = await import('../../src/lib/request-context.js');

const app = createApp();
const suffix = Date.now();
const PASSWORD = 'correct-horse-battery-staple';
const PHONE_ID = `3085550${String(suffix).slice(-4)}`;
const SECRET = 'inbox-app-secret';
const CUSTOMER = '919717647225';

const cleanup = { tenants: [], plans: [] };
let tenantA;
let ownerA;
let neha;
let outsider;
let tokenA;
let tokenB;

const as = (token) => ({
  get: (path) => request(app).get(path).set('Authorization', `Bearer ${token}`),
  post: (path) => request(app).post(path).set('Authorization', `Bearer ${token}`),
  patch: (path) => request(app).patch(path).set('Authorization', `Bearer ${token}`),
});

const login = async (email) => {
  const res = await request(app).post('/v1/auth/login').send({ email, password: PASSWORD });
  expect(res.status).toBe(200);
  return res.body.accessToken;
};

function envelope(value) {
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
              metadata: { display_phone_number: '919000000000', phone_number_id: PHONE_ID },
              ...value,
            },
          },
        ],
      },
    ],
  };
}

function inbound({ text, image }) {
  const message = { id: `wamid.${Math.random().toString(36).slice(2)}`, from: CUSTOMER };
  if (image) {
    message.type = 'image';
    message.image = { id: 'media-77', mime_type: 'image/jpeg' };
  } else {
    message.type = 'text';
    message.text = { body: text };
  }
  return envelope({ contacts: [{ profile: { name: 'Ankita Bansal' }, wa_id: CUSTOMER }], messages: [message] });
}

const receipt = (id, status) => envelope({ statuses: [{ id, status, recipient_id: CUSTOMER, timestamp: String(Math.floor(Date.now() / 1000)) }] });

const deliver = (payload) =>
  request(app)
    .post('/v1/webhooks/whatsapp')
    .set('Content-Type', 'application/json')
    .set('x-hub-signature-256', `sha256=${createHmac('sha256', SECRET).update(JSON.stringify(payload), 'utf8').digest('hex')}`)
    .send(payload);

async function until(check) {
  for (let attempt = 0; attempt < 120; attempt += 1) {
    if (await check()) return;
    await new Promise((resolve) => {
      setTimeout(resolve, 25);
    });
  }
  throw new Error('timed out');
}

const list = async (query = '') => (await as(tokenA).get(`/v1/inbox/conversations${query}`)).body.data.items;
const counts = async () => (await as(tokenA).get('/v1/inbox/counts')).body.data;
const conversationRow = () =>
  runAsSystem('read', () => prisma.conversation.findFirst({ where: { tenantId: tenantA.id, externalId: CUSTOMER } }));

/** A contact writes, and the agent answers. */
async function contactWrites(text) {
  const asked = agent.asked.length;
  const sent = meta.sent.length;
  await deliver(inbound({ text }));
  // Answered, and the answer sent — the send happens just after `ask()` returns.
  await until(() => agent.asked.length > asked && meta.sent.length > sent);
  return conversationRow();
}

beforeAll(async () => {
  const passwordHash = await hashPassword(PASSWORD);

  await runAsSystem('inbox fixtures', async () => {
    const plan = await prisma.plan.create({ data: { key: `inbox-plan-${suffix}`, name: 'Inbox Plan', currency: 'INR' } });
    cleanup.plans.push(plan.id);
    const version = await prisma.planVersion.create({
      data: { planId: plan.id, version: 1, isCurrent: true, monthlyPriceMinor: 100_000, features: { whatsapp: true } },
    });

    const make = async (label) => {
      const tenant = await prisma.tenant.create({
        data: { slug: `inbox-${label}-${suffix}`, name: `Inbox ${label}`, status: 'ACTIVE', contactEmail: `inbox-${label}-${suffix}@test.dev` },
      });
      cleanup.tenants.push(tenant.id);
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
      const owner = await prisma.tenantUser.create({
        data: { tenantId: tenant.id, email: `inbox-${label}-${suffix}@test.dev`, passwordHash, firstName: 'Moksha', lastName: label.toUpperCase(), role: 'OWNER', status: 'ACTIVE' },
      });
      await prisma.agent.create({ data: { tenantId: tenant.id, name: 'Support', slug: 'support' } });
      return { tenant, owner };
    };

    ({ tenant: tenantA, owner: ownerA } = await make('a'));
    ({ owner: outsider } = await make('b'));
    neha = await prisma.tenantUser.create({
      data: { tenantId: tenantA.id, email: `inbox-neha-${suffix}@test.dev`, passwordHash, firstName: 'Neha', lastName: 'K', role: 'EDITOR', status: 'ACTIVE' },
    });
  });

  const agentA = await runAsSystem('read', () => prisma.agent.findFirst({ where: { tenantId: tenantA.id } }));
  const { connectIntegration } = await import('../../src/services/integration.service.js');
  await runWithContext({ tenantId: tenantA.id, actorType: 'TENANT_USER', requestId: 'test' }, () =>
    connectIntegration({
      tenantId: tenantA.id,
      type: 'WHATSAPP',
      agentId: agentA.id,
      credentials: { accessToken: 'EAAG-inbox', phoneNumberId: PHONE_ID, appSecret: SECRET },
      actor: { userId: null },
    }),
  );

  tokenA = await login(ownerA.email);
  tokenB = await login(outsider.email);
});

afterAll(async () => {
  await runAsSystem('inbox teardown', async () => {
    await prisma.processedWebhook.deleteMany({ where: { tenantId: { in: cleanup.tenants } } });
    await prisma.tenant.deleteMany({ where: { id: { in: cleanup.tenants } } });
    await prisma.planVersion.deleteMany({ where: { planId: { in: cleanup.plans } } });
    await prisma.plan.deleteMany({ where: { id: { in: cleanup.plans } } });
  });
});

beforeEach(() => {
  meta.sent = [];
  meta.media = null;
  agent.asked = [];
});

afterEach(async () => {
  await runAsSystem('inbox reset', async () => {
    await prisma.botSession.deleteMany({ where: { tenantId: { in: cleanup.tenants } } });
    await prisma.bot.deleteMany({ where: { tenantId: { in: cleanup.tenants } } });
    await prisma.conversation.deleteMany({ where: { tenantId: { in: cleanup.tenants } } });
    await prisma.processedWebhook.deleteMany({ where: { tenantId: { in: cleanup.tenants } } });
  });
});

// =============================================================================

describe('filing', () => {
  it('lists a new conversation as New and unread, and opening it clears both', async () => {
    const conversation = await contactWrites('Is Oman good for June travel?');

    const items = await list('?folder=new');
    expect(items).toEqual([
      expect.objectContaining({
        id: conversation.id,
        name: 'Ankita Bansal',
        identifier: CUSTOMER,
        channel: 'WHATSAPP',
        preview: 'From the agent.',
        unreadCount: 1,
        isNew: true,
        status: 'OPEN',
        assignee: null,
      }),
    ]);
    expect(await counts()).toMatchObject({ all: 1, new: 1, open: 1, resolved: 0, spam: 0, unassigned: 1, unread: 1 });

    const thread = (await as(tokenA).get(`/v1/inbox/conversations/${conversation.id}`)).body.data;
    expect(thread.messages.map((message) => [message.direction, message.content])).toEqual([
      ['in', 'Is Oman good for June travel?'],
      ['out', 'From the agent.'],
    ]);
    expect(thread.serviceWindow.open).toBe(true);
    expect(thread.contact).toMatchObject({ name: 'Ankita Bansal', phone: CUSTOMER });

    expect((await as(tokenA).post(`/v1/inbox/conversations/${conversation.id}/read`).send({})).status).toBe(204);
    expect(await list('?folder=new')).toEqual([]);
    expect((await list('?folder=open'))[0]).toMatchObject({ unreadCount: 0, isNew: false });
  });

  it('resolves, and a new message from the contact reopens it', async () => {
    const conversation = await contactWrites('Hello');
    await as(tokenA).patch(`/v1/inbox/conversations/${conversation.id}`).send({ status: 'RESOLVED' });

    expect((await list('?folder=resolved')).map((item) => item.id)).toEqual([conversation.id]);
    expect(await list('?folder=open')).toEqual([]);

    await deliver(inbound({ image: true }));
    await until(async () => (await conversationRow()).status === 'OPEN');
    expect((await list('?folder=open')).map((item) => item.id)).toEqual([conversation.id]);
  });

  it('assigns and unassigns, noting who did it in the thread', async () => {
    const conversation = await contactWrites('Hello');

    const assigned = await as(tokenA).patch(`/v1/inbox/conversations/${conversation.id}`).send({ assignedToId: neha.id });
    expect(assigned.body.data.assignee).toEqual({ id: neha.id, name: 'Neha K' });
    expect((await list('?assignee=unassigned'))).toEqual([]);

    // Not somebody from another workspace.
    const foreign = await as(tokenA).patch(`/v1/inbox/conversations/${conversation.id}`).send({ assignedToId: outsider.id });
    expect(foreign.status).toBe(422);

    const unassigned = await as(tokenA).patch(`/v1/inbox/conversations/${conversation.id}`).send({ assignedToId: null });
    const events = unassigned.body.data.messages.filter((message) => message.direction === 'event').map((m) => m.content);
    expect(events).toEqual(['Assigned to Neha K by Moksha A', 'Unassigned by Moksha A']);
  });

  it('marks spam: filed apart, and nothing automated answers again', async () => {
    const conversation = await contactWrites('Hello');
    await as(tokenA).patch(`/v1/inbox/conversations/${conversation.id}`).send({ spam: true });

    expect((await list('?folder=spam')).map((item) => item.id)).toEqual([conversation.id]);
    expect(await list()).toEqual([]);

    meta.sent = [];
    await deliver(inbound({ text: 'buy followers cheap' }));
    await until(async () => (await conversationRow()).unreadCount === 2);
    expect(agent.asked).toEqual(['Hello']);
    expect(meta.sent).toEqual([]);
  });
});

describe('intervening and replying', () => {
  it('takes over: the bot stops, the agent stays quiet, until it is handed back', async () => {
    // A live bot mid-question.
    await runAsSystem('bot', () =>
      prisma.bot.create({
        data: {
          tenantId: tenantA.id,
          name: 'Oman',
          channelType: 'WHATSAPP',
          triggers: ['oman'],
          status: 'PUBLISHED',
          version: 1,
          completionWaitMinutes: 5,
          draftFlow: {},
          publishedFlow: {
            nodes: [
              { id: 'start', type: 'start', position: { x: 0, y: 0 }, data: {} },
              { id: 'q', type: 'ask_text', position: { x: 1, y: 0 }, data: { question: 'Which month?', variable: 'month' } },
            ],
            edges: [{ source: 'start', sourceHandle: 'next', target: 'q' }],
          },
        },
      }),
    );
    await deliver(inbound({ text: 'oman' }));
    await until(() => meta.sent.length === 1);
    const conversation = await conversationRow();
    expect((await list())[0].bot).toMatchObject({ name: 'Oman', status: 'ACTIVE' });

    const taken = await as(tokenA).post(`/v1/inbox/conversations/${conversation.id}/intervene`).send({});
    expect(taken.body.data).toMatchObject({ humanTakeover: true, assignee: { id: ownerA.id }, bot: { status: 'STOPPED' } });
    expect(taken.body.data.messages.at(-1)).toMatchObject({ direction: 'event', content: 'Moksha A took over the conversation' });

    // Neither the bot nor the agent answers now.
    meta.sent = [];
    await deliver(inbound({ text: 'June around 8th to 13th' }));
    await until(async () => (await conversationRow()).unreadCount >= 2);
    expect(meta.sent).toEqual([]);
    expect(agent.asked).toEqual([]);

    // Handed back: the agent answers again.
    await as(tokenA).post(`/v1/inbox/conversations/${conversation.id}/release`).send({});
    await contactWrites('Pl send the itinerary');
    expect(agent.asked).toEqual(['Pl send the itinerary']);
  });

  it('replies on WhatsApp as a person, and the ticks follow Meta’s receipts forwards only', async () => {
    const conversation = await contactWrites('We are 4 adults');

    const res = await as(tokenA).post(`/v1/inbox/conversations/${conversation.id}/messages`).send({ text: 'Which month are you planning for?' });
    expect(res.status).toBe(201);
    expect(res.body.data).toMatchObject({ direction: 'out', source: 'human', authorName: 'Moksha A', deliveryStatus: 'sent' });
    expect(meta.sent.at(-1)).toEqual({ type: 'text', to: CUSTOMER, text: 'Which month are you planning for?' });

    // Replying took it over, so the agent stays out of it.
    expect((await conversationRow()).humanTakeover).toBe(true);

    // The fake Graph API numbers its message ids in order.
    const wamid = `wamid.out.${meta.sent.length}`;
    await deliver(receipt(wamid, 'read'));
    await deliver(receipt(wamid, 'delivered')); // late, must not undo "read"
    const thread = (await as(tokenA).get(`/v1/inbox/conversations/${conversation.id}`)).body.data;
    expect(thread.messages.find((message) => message.source === 'human').deliveryStatus).toBe('read');
  });

  it('refuses a free-form reply outside WhatsApp’s 24-hour window', async () => {
    const conversation = await contactWrites('Hello');
    await runAsSystem('age', () =>
      prisma.message.updateMany({ where: { conversationId: conversation.id }, data: { createdAt: new Date(Date.now() - 25 * 3_600_000) } }),
    );

    const res = await as(tokenA).post(`/v1/inbox/conversations/${conversation.id}/messages`).send({ text: 'Hi?' });
    expect(res.status).toBe(409);
    expect(res.body.error.message).toMatch(/24 hours/);
    expect((await as(tokenA).get(`/v1/inbox/conversations/${conversation.id}`)).body.data.serviceWindow.open).toBe(false);
  });
});

describe('the contact panel, notes and media', () => {
  it('edits the contact and keeps internal notes', async () => {
    const conversation = await contactWrites('Hello');

    const updated = await as(tokenA)
      .patch(`/v1/inbox/conversations/${conversation.id}/contact`)
      .send({ email: 'ankita@example.com', company: 'Traveon', leadStatus: 'Hot', marketingOptIn: true, ownerId: neha.id });
    expect(updated.body.data.contact).toMatchObject({
      email: 'ankita@example.com',
      company: 'Traveon',
      leadStatus: 'Hot',
      marketingOptIn: true,
      owner: { id: neha.id, name: 'Neha K' },
    });

    const notes = await as(tokenA).post(`/v1/inbox/conversations/${conversation.id}/notes`).send({ body: 'Wants June, 4 adults' });
    expect(notes.status).toBe(201);
    expect(notes.body.data).toEqual([expect.objectContaining({ body: 'Wants June, 4 adults', author: { id: ownerA.id, name: 'Moksha A' } })]);
  });

  it('keeps a photo the agent could not read, and serves it to the workspace only', async () => {
    await deliver(inbound({ image: true }));
    await until(() => meta.sent.length === 1);
    const conversation = await conversationRow();

    const thread = (await as(tokenA).get(`/v1/inbox/conversations/${conversation.id}`)).body.data;
    const photo = thread.messages.find((message) => message.media);
    expect(photo).toMatchObject({ direction: 'in', media: { kind: 'image', mimeType: 'image/jpeg' } });

    const file = await as(tokenA).get(`/v1/inbox/media/${photo.id}`);
    expect(file.status).toBe(200);
    expect(file.headers['content-type']).toBe('image/jpeg');
    expect(meta.media).toBe('media-77');

    expect((await as(tokenB).get(`/v1/inbox/media/${photo.id}`)).status).toBe(404);
    expect((await as(tokenB).get(`/v1/inbox/conversations/${conversation.id}`)).status).toBe(404);
    expect((await as(tokenB).get('/v1/inbox/conversations')).body.data.items).toEqual([]);
  });
});
