import { createHmac } from 'node:crypto';

import request from 'supertest';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { hashPassword } from '../../src/lib/crypto.js';
import { prisma } from '../../src/lib/prisma.js';
import { runAsSystem } from '../../src/lib/tenant-scope.js';

/**
 * Phase 38 — bots.
 *
 * ## What is stubbed
 *
 * Meta's Graph API, and the AI agent's `ask()` — so a test can prove whether a
 * message reached the agent at all. Everything else is the product: Postgres,
 * the routes, the real signature check, the real webhook parser and the real
 * bot runtime.
 *
 * ## The things worth being sure of
 *
 * 1. **A bot runs before the agent, and only when it should.** A trigger starts
 *    it; an answer continues it; anything else still goes to the agent.
 * 2. **An answer routes by what was tapped**, and something that is not an
 *    answer asks again rather than guessing.
 * 3. **Publish refuses what would fail in front of a customer** — unfinished
 *    steps, no trigger, a trigger another live bot already owns.
 * 4. **One workspace cannot see or run another's bots.**
 */

const meta = vi.hoisted(() => ({ sent: [], fail: null }));
const agent = vi.hoisted(() => ({ asked: [] }));

vi.mock('../../src/services/whatsapp.service.js', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    sendText: vi.fn(async ({ to, text }) => {
      meta.sent.push({ type: 'text', to, text });
      return { messageId: `wamid.out.${meta.sent.length}`, to };
    }),
    sendMessage: vi.fn(async ({ to, message }) => {
      if (meta.fail) throw meta.fail;
      meta.sent.push({ ...message, to });
      return { messageId: `wamid.out.${meta.sent.length}`, to };
    }),
    markRead: vi.fn(async () => {}),
    checkConnection: vi.fn(async () => ({ displayNumber: '+91 90000 00000', verifiedName: 'Traveon' })),
  };
});

vi.mock('../../src/services/conversation.service.js', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    ask: vi.fn(async ({ question }) => {
      agent.asked.push(question);
      return { answer: 'From the agent.', answered: true, reason: null, conversationId: null, citations: [] };
    }),
  };
});

const { createApp } = await import('../../src/app.js');
const { runWithContext } = await import('../../src/lib/request-context.js');
const { runDueDelays } = await import('../../src/services/bot-runtime.service.js');

const app = createApp();
const suffix = Date.now();
const PASSWORD = 'correct-horse-battery-staple';
const PHONE_ID = `2085550${String(suffix).slice(-4)}`;
const SECRET = 'bots-app-secret';
const CUSTOMER = '919717647225';

const cleanup = { tenants: [], plans: [] };
let tenantA;

let ownerA;
let ownerB;
let agentA;
let tokenA;
let tokenB;

const as = (token) => ({
  get: (path) => request(app).get(path).set('Authorization', `Bearer ${token}`),
  post: (path) => request(app).post(path).set('Authorization', `Bearer ${token}`),
  put: (path) => request(app).put(path).set('Authorization', `Bearer ${token}`),
  patch: (path) => request(app).patch(path).set('Authorization', `Bearer ${token}`),
  del: (path) => request(app).delete(path).set('Authorization', `Bearer ${token}`),
});

const login = async (email) => {
  const res = await request(app).post('/v1/auth/login').send({ email, password: PASSWORD });
  expect(res.status).toBe(200);
  return res.body.accessToken;
};

/** A message in the shape Meta sends: text, or a tap on a button. */
function inbound({ text, buttonId, buttonTitle, id }) {
  const message = { id: id ?? `wamid.${Math.random().toString(36).slice(2)}`, from: CUSTOMER };
  if (buttonId) {
    message.type = 'interactive';
    message.interactive = { type: 'button_reply', button_reply: { id: buttonId, title: buttonTitle } };
  } else {
    message.type = 'text';
    message.text = { body: text };
  }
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
              contacts: [{ profile: { name: 'Ankita' }, wa_id: CUSTOMER }],
              messages: [message],
            },
          },
        ],
      },
    ],
  };
}

const deliver = (payload) =>
  request(app)
    .post('/v1/webhooks/whatsapp')
    .set('Content-Type', 'application/json')
    .set(
      'x-hub-signature-256',
      `sha256=${createHmac('sha256', SECRET).update(JSON.stringify(payload), 'utf8').digest('hex')}`,
    )
    .send(payload);

/** The webhook answers after acknowledging; wait for the work it started. */
async function until(check) {
  for (let attempt = 0; attempt < 120; attempt += 1) {
    if (await check()) return;
    await new Promise((resolve) => {
      setTimeout(resolve, 25);
    });
  }
  throw new Error('timed out waiting for the bot');
}

const botSessionsMetered = (botId) =>
  runAsSystem('read bot usage', () =>
    prisma.usageRecord.findMany({ where: { metric: 'BOT_SESSIONS', resourceId: botId } }),
  );

const sessionsOf = (botId) =>
  runAsSystem('read sessions', () =>
    prisma.botSession.findMany({ where: { botId }, orderBy: { startedAt: 'asc' } }),
  );

/** The flow the screenshots describe: greet, ask, branch on the answer. */
function tripFlow() {
  return {
    nodes: [
      { id: 'start', type: 'start', position: { x: 0, y: 0 }, data: {} },
      {
        id: 'greet',
        type: 'send_text',
        position: { x: 200, y: 0 },
        data: { text: 'Thanks {{contact.name}}! Our Oman women-only trip.' },
      },
      {
        id: 'ask',
        type: 'ask_button',
        position: { x: 400, y: 0 },
        data: {
          body: 'How would you like to proceed?',
          variable: 'choice',
          buttons: [
            { id: 'book', title: 'I want to book' },
            { id: 'call', title: 'Arrange a call' },
          ],
        },
      },
      {
        id: 'booked',
        type: 'send_text',
        position: { x: 600, y: 0 },
        data: { text: 'Great, you chose {{choice}}.' },
      },
      { id: 'note', type: 'add_note', position: { x: 800, y: 0 }, data: { note: 'Wants: {{choice}}' } },
      { id: 'done', type: 'resolve_conversation', position: { x: 1000, y: 0 }, data: {} },
      {
        id: 'call',
        type: 'send_text',
        position: { x: 600, y: 200 },
        data: { text: 'Our team will call you.' },
      },
    ],
    edges: [
      { source: 'start', sourceHandle: 'next', target: 'greet' },
      { source: 'greet', sourceHandle: 'next', target: 'ask' },
      { source: 'ask', sourceHandle: 'btn:book', target: 'booked' },
      { source: 'ask', sourceHandle: 'btn:call', target: 'call' },
      { source: 'booked', sourceHandle: 'next', target: 'note' },
      { source: 'note', sourceHandle: 'next', target: 'done' },
    ],
  };
}

async function createPublished(token, { name, triggers, flow }) {
  const created = await as(token)
    .post('/v1/bots')
    .send({ name, channelType: 'WHATSAPP', triggers, completionWaitMinutes: 5 });
  expect(created.status).toBe(201);
  const saved = await as(token).put(`/v1/bots/${created.body.data.id}/flow`).send({ flow });
  expect(saved.status).toBe(200);
  const published = await as(token).post(`/v1/bots/${created.body.data.id}/publish`).send({});
  expect(published.status).toBe(200);
  return published.body.data;
}

beforeAll(async () => {
  const passwordHash = await hashPassword(PASSWORD);

  await runAsSystem('bot fixtures', async () => {
    const plan = await prisma.plan.create({
      data: { key: `bot-plan-${suffix}`, name: 'Bot Plan', currency: 'INR' },
    });
    cleanup.plans.push(plan.id);
    const version = await prisma.planVersion.create({
      data: {
        planId: plan.id,
        version: 1,
        isCurrent: true,
        monthlyPriceMinor: 100_000,
        features: { whatsapp: true },
      },
    });

    const make = async (label) => {
      const tenant = await prisma.tenant.create({
        data: {
          slug: `bot-${label}-${suffix}`,
          name: `Bot ${label}`,
          status: 'ACTIVE',
          contactEmail: `bot-${label}-${suffix}@test.dev`,
        },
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
        data: {
          tenantId: tenant.id,
          email: `bot-${label}-owner-${suffix}@test.dev`,
          passwordHash,
          firstName: 'Moksha',
          lastName: label,
          role: 'OWNER',
          status: 'ACTIVE',
        },
      });
      const agentRow = await prisma.agent.create({
        data: { tenantId: tenant.id, name: 'Support', slug: 'support' },
      });
      return { tenant, owner, agent: agentRow };
    };

    ({ tenant: tenantA, owner: ownerA, agent: agentA } = await make('a'));
    ({ owner: ownerB } = await make('b'));
  });

  const { connectIntegration } = await import('../../src/services/integration.service.js');
  await runWithContext({ tenantId: tenantA.id, actorType: 'TENANT_USER', requestId: 'test' }, () =>
    connectIntegration({
      tenantId: tenantA.id,
      type: 'WHATSAPP',
      agentId: agentA.id,
      credentials: { accessToken: 'EAAG-bots', phoneNumberId: PHONE_ID, appSecret: SECRET },
      actor: { userId: null },
    }),
  );

  tokenA = await login(ownerA.email);
  tokenB = await login(ownerB.email);
});

afterAll(async () => {
  await runAsSystem('bot teardown', async () => {
    await prisma.processedWebhook.deleteMany({ where: { tenantId: { in: cleanup.tenants } } });
    await prisma.tenant.deleteMany({ where: { id: { in: cleanup.tenants } } });
    await prisma.planVersion.deleteMany({ where: { planId: { in: cleanup.plans } } });
    await prisma.plan.deleteMany({ where: { id: { in: cleanup.plans } } });
  });
});

beforeEach(() => {
  meta.sent = [];
  meta.fail = null;
  agent.asked = [];
});

afterEach(async () => {
  await runAsSystem('bot reset', async () => {
    await prisma.botSession.deleteMany({ where: { tenantId: { in: cleanup.tenants } } });
    await prisma.bot.deleteMany({ where: { tenantId: { in: cleanup.tenants } } });
    await prisma.conversation.deleteMany({ where: { tenantId: { in: cleanup.tenants } } });
    await prisma.processedWebhook.deleteMany({ where: { tenantId: { in: cleanup.tenants } } });
  });
});

// =============================================================================

describe('building bots', () => {
  it('creates a draft with an empty flow and lists it', async () => {
    const res = await as(tokenA)
      .post('/v1/bots')
      .send({
        name: 'Muscat (All women)',
        channelType: 'WHATSAPP',
        triggers: ['Hello! Can I get more info on this only women trip?'],
      });

    expect(res.status).toBe(201);
    expect(res.body.data.status).toBe('DRAFT');
    expect(res.body.data.flow.nodes).toEqual([expect.objectContaining({ type: 'start' })]);

    const list = await as(tokenA).get('/v1/bots?channel=WHATSAPP');
    expect(list.body.data).toEqual([
      expect.objectContaining({
        name: 'Muscat (All women)',
        channelLabel: 'WhatsApp',
        sessions7d: 0,
        status: 'DRAFT',
      }),
    ]);
    expect(list.body.data[0].flow).toBeUndefined();

    const other = await as(tokenA).get('/v1/bots?channel=WEB_WIDGET');
    expect(other.body.data).toEqual([]);
  });

  it('refuses a name-less bot and an unknown channel', async () => {
    expect((await as(tokenA).post('/v1/bots').send({ name: '', channelType: 'WHATSAPP' })).status).toBe(422);
    expect((await as(tokenA).post('/v1/bots').send({ name: 'x', channelType: 'FAX' })).status).toBe(422);
  });

  it('saves a half-built draft but never a malformed one', async () => {
    const bot = (await as(tokenA).post('/v1/bots').send({ name: 'Draft', channelType: 'WHATSAPP' })).body
      .data;

    const unfinished = {
      nodes: [...bot.flow.nodes, { id: 'a', type: 'send_text', position: { x: 1, y: 1 }, data: {} }],
      edges: [],
    };
    expect((await as(tokenA).put(`/v1/bots/${bot.id}/flow`).send({ flow: unfinished })).status).toBe(200);

    const broken = { ...unfinished, edges: [{ source: 'start', sourceHandle: 'next', target: 'missing' }] };
    const res = await as(tokenA).put(`/v1/bots/${bot.id}/flow`).send({ flow: broken });
    expect(res.status).toBe(422);
    expect(JSON.stringify(res.body)).toContain('does not exist');
  });

  it('refuses to publish an unfinished flow, and says which step', async () => {
    const bot = (
      await as(tokenA)
        .post('/v1/bots')
        .send({ name: 'Unfinished', channelType: 'WHATSAPP', triggers: ['hi'] })
    ).body.data;
    const flow = {
      nodes: [...bot.flow.nodes, { id: 'a', type: 'send_text', position: { x: 1, y: 1 }, data: {} }],
      edges: [{ source: 'start', sourceHandle: 'next', target: 'a' }],
    };
    await as(tokenA).put(`/v1/bots/${bot.id}/flow`).send({ flow });

    const res = await as(tokenA).post(`/v1/bots/${bot.id}/publish`).send({});
    expect(res.status).toBe(422);
    expect(JSON.stringify(res.body)).toContain('write the message');
  });

  it('refuses to publish a keyword bot with no trigger', async () => {
    const bot = (await as(tokenA).post('/v1/bots').send({ name: 'No trigger', channelType: 'WHATSAPP' })).body
      .data;
    await as(tokenA).put(`/v1/bots/${bot.id}/flow`).send({ flow: tripFlow() });
    const res = await as(tokenA).post(`/v1/bots/${bot.id}/publish`).send({});
    expect(res.status).toBe(422);
    expect(JSON.stringify(res.body)).toContain('trigger phrase');
  });

  it('refuses a trigger another live bot already answers', async () => {
    await createPublished(tokenA, { name: 'Oman', triggers: ['Oman tour'], flow: tripFlow() });

    const second = (
      await as(tokenA)
        .post('/v1/bots')
        .send({ name: 'Oman 2', channelType: 'WHATSAPP', triggers: ['  oman TOUR '] })
    ).body.data;
    await as(tokenA).put(`/v1/bots/${second.id}/flow`).send({ flow: tripFlow() });
    const res = await as(tokenA).post(`/v1/bots/${second.id}/publish`).send({});
    expect(res.status).toBe(409);
    expect(res.body.error.message).toContain('Oman');
  });

  it('keeps one workspace’s bots away from another', async () => {
    const bot = (await as(tokenA).post('/v1/bots').send({ name: 'Private', channelType: 'WHATSAPP' })).body
      .data;
    expect((await as(tokenB).get(`/v1/bots/${bot.id}`)).status).toBe(404);
    expect((await as(tokenB).post(`/v1/bots/${bot.id}/publish`).send({})).status).toBe(404);
    expect((await as(tokenB).get('/v1/bots')).body.data).toEqual([]);
  });
});

describe('running bots on WhatsApp', () => {
  it('starts on its trigger, asks, and follows the button that was tapped', async () => {
    const bot = await createPublished(tokenA, {
      name: 'Muscat',
      triggers: ['Hello! Can I get more info on this only women’s trip to Oman?'],
      flow: tripFlow(),
    });

    // Whitespace, case and trailing punctuation do not matter to an exact match.
    expect(
      (await deliver(inbound({ text: 'hello!  can i get more info on this only women’s trip to oman' })))
        .status,
    ).toBe(200);
    await until(() => meta.sent.length >= 2);

    expect(meta.sent[0]).toMatchObject({
      type: 'text',
      text: 'Thanks Ankita! Our Oman women-only trip.',
      to: CUSTOMER,
    });
    expect(meta.sent[1]).toMatchObject({ type: 'buttons', body: 'How would you like to proceed?' });
    expect(meta.sent[1].buttons.map((button) => button.id)).toEqual(['book', 'call']);
    expect(agent.asked).toEqual([]); // the agent never saw it

    await deliver(inbound({ buttonId: 'book', buttonTitle: 'I want to book' }));
    await until(async () => (await sessionsOf(bot.id))[0]?.status === 'COMPLETED');

    expect(meta.sent[2]).toMatchObject({ type: 'text', text: 'Great, you chose I want to book.' });
    const [session] = await sessionsOf(bot.id);
    expect(session.variables).toMatchObject({ choice: 'I want to book' });

    // Phase 48.1: one bot conversation metered, labelled as the bot's.
    const metered = await botSessionsMetered(bot.id);
    expect(metered.map((row) => [row.feature, row.channel, row.actorType, row.quantity])).toEqual([
      ['BOT', 'whatsapp', 'END_USER', 1],
    ]);

    const conversation = await runAsSystem('read', () =>
      prisma.conversation.findFirst({
        where: { tenantId: tenantA.id, externalId: CUSTOMER },
        include: { messages: { orderBy: { createdAt: 'asc' } }, notes: true },
      }),
    );
    // One thread: two from the customer, three from the bot.
    expect(conversation.messages.map((message) => message.role)).toEqual([
      'USER',
      'ASSISTANT',
      'ASSISTANT',
      'USER',
      'ASSISTANT',
    ]);
    expect(conversation.messages[2].meta).toMatchObject({ source: 'bot', botId: bot.id, nodeId: 'ask' });
    expect(conversation.notes.map((note) => note.body)).toEqual(['Wants: I want to book']);
    expect(conversation.status).toBe('CLOSED');

    // Counted on the list.
    const list = await as(tokenA).get('/v1/bots');
    expect(list.body.data[0].sessions7d).toBe(1);
  });

  it('asks again when the reply is not one of the buttons', async () => {
    const bot = await createPublished(tokenA, { name: 'Retry', triggers: ['oman'], flow: tripFlow() });

    await deliver(inbound({ text: 'Oman' }));
    await until(() => meta.sent.length >= 2);

    await deliver(inbound({ text: 'maybe later?' }));
    await until(() => meta.sent.length >= 3);

    expect(meta.sent[2]).toMatchObject({ type: 'buttons' });
    const [session] = await sessionsOf(bot.id);
    expect(session).toMatchObject({ status: 'ACTIVE', waitingNodeId: 'ask' });

    // Typing a button's label is as good as tapping it.
    await deliver(inbound({ text: 'arrange a call' }));
    await until(() => meta.sent.length >= 4);
    expect(meta.sent[3]).toMatchObject({ text: 'Our team will call you.' });
    expect(agent.asked).toEqual([]);
  });

  it('leaves everything else to the AI agent', async () => {
    await createPublished(tokenA, { name: 'Oman', triggers: ['oman tour'], flow: tripFlow() });

    await deliver(inbound({ text: 'Is Oman good for June travel?' }));
    await until(() => agent.asked.length === 1);

    expect(agent.asked).toEqual(['Is Oman good for June travel?']);
    expect(meta.sent).toEqual([{ type: 'text', to: CUSTOMER, text: 'From the agent.' }]);
  });

  it('stops a running session when the bot is unpublished', async () => {
    const bot = await createPublished(tokenA, { name: 'Stop', triggers: ['oman'], flow: tripFlow() });
    await deliver(inbound({ text: 'oman' }));
    await until(() => meta.sent.length >= 2);

    expect((await as(tokenA).post(`/v1/bots/${bot.id}/unpublish`).send({})).status).toBe(200);
    const [session] = await sessionsOf(bot.id);
    expect(session.status).toBe('STOPPED');

    // The next message is the agent's again.
    await deliver(inbound({ buttonId: 'book', buttonTitle: 'I want to book' }));
    await until(() => agent.asked.length === 1);
  });

  it('sleeps through a Delay step and wakes on time', async () => {
    const flow = {
      nodes: [
        { id: 'start', type: 'start', position: { x: 0, y: 0 }, data: {} },
        { id: 'one', type: 'send_text', position: { x: 1, y: 0 }, data: { text: 'one' } },
        { id: 'wait', type: 'delay', position: { x: 2, y: 0 }, data: { amount: 1, unit: 'seconds' } },
        { id: 'two', type: 'send_text', position: { x: 3, y: 0 }, data: { text: 'two' } },
      ],
      edges: [
        { source: 'start', sourceHandle: 'next', target: 'one' },
        { source: 'one', sourceHandle: 'next', target: 'wait' },
        { source: 'wait', sourceHandle: 'complete', target: 'two' },
      ],
    };
    const bot = await createPublished(tokenA, { name: 'Delay', triggers: ['delay'], flow });

    await deliver(inbound({ text: 'delay' }));
    await until(() => meta.sent.length >= 1);
    expect(meta.sent.map((message) => message.text)).toEqual(['one']);

    // Woken by the in-process timer, or by the job — whichever comes first.
    await new Promise((resolve) => {
      setTimeout(resolve, 1100);
    });
    await runDueDelays();
    await until(() => meta.sent.length >= 2);

    expect(meta.sent.map((message) => message.text)).toEqual(['one', 'two']);
    expect((await sessionsOf(bot.id))[0].status).toBe('COMPLETED');
  });

  it('records a failed send as a failed session, in the log', async () => {
    const bot = await createPublished(tokenA, { name: 'Fail', triggers: ['fail'], flow: tripFlow() });
    meta.fail = new Error('Meta is down');

    await deliver(inbound({ text: 'fail' }));
    await until(async () => (await sessionsOf(bot.id))[0]?.status === 'FAILED');

    const logs = await as(tokenA).get(`/v1/bots/${bot.id}/sessions`);
    expect(logs.body.data[0]).toMatchObject({ status: 'FAILED', error: 'Meta is down' });
    expect(logs.body.data[0].log.at(-1)).toMatchObject({ kind: 'error' });
  });

  it('takes a send step’s On Failure path when one is drawn', async () => {
    const flow = {
      nodes: [
        { id: 'start', type: 'start', position: { x: 0, y: 0 }, data: {} },
        { id: 'media', type: 'send_media', position: { x: 1, y: 0 }, data: { mediaType: 'image', url: 'https://example.com/a.jpg' } },
        { id: 'note', type: 'add_note', position: { x: 2, y: 0 }, data: { note: 'Media failed: {{lastError}}' } },
      ],
      edges: [
        { source: 'start', sourceHandle: 'next', target: 'media' },
        { source: 'media', sourceHandle: 'failure', target: 'note' },
      ],
    };
    const bot = await createPublished(tokenA, { name: 'Media fail', triggers: ['brochure'], flow });
    meta.fail = new Error('Media URL could not be downloaded');

    await deliver(inbound({ text: 'brochure' }));
    await until(async () => (await sessionsOf(bot.id))[0]?.status === 'COMPLETED');

    const [session] = await sessionsOf(bot.id);
    expect(session.variables.lastError).toBe('Media URL could not be downloaded');
    expect(session.log.find((entry) => entry.nodeId === 'media' && entry.kind === 'step')).toMatchObject({ handle: 'failure' });
    const notes = await runAsSystem('read', () => prisma.conversationNote.findMany({ where: { tenantId: session.tenantId } }));
    expect(notes.map((note) => note.body)).toEqual(['Media failed: Media URL could not be downloaded']);
  });

  it('runs every step one outlet leads to, top to bottom, each branch to its end', async () => {
    const flow = {
      nodes: [
        { id: 'start', type: 'start', position: { x: 0, y: 0 }, data: {} },
        { id: 'hello', type: 'send_text', position: { x: 1, y: 0 }, data: { text: 'hello' } },
        // Drawn lower, so it runs after the upper branch has finished — question and all.
        { id: 'low', type: 'send_text', position: { x: 2, y: 300 }, data: { text: 'second branch' } },
        { id: 'ask', type: 'ask_text', position: { x: 2, y: -100 }, data: { question: 'Your name?', variable: 'name' } },
        { id: 'thanks', type: 'send_text', position: { x: 3, y: -100 }, data: { text: 'thanks {{name}}' } },
      ],
      edges: [
        { source: 'start', sourceHandle: 'next', target: 'hello' },
        { source: 'hello', sourceHandle: 'next', target: 'low' },
        { source: 'hello', sourceHandle: 'next', target: 'ask' },
        { source: 'ask', sourceHandle: 'next', target: 'thanks' },
      ],
    };
    const bot = await createPublished(tokenA, { name: 'Fan out', triggers: ['fan'], flow });

    await deliver(inbound({ text: 'fan' }));
    await until(() => meta.sent.length >= 2);
    expect(meta.sent.map((message) => message.text)).toEqual(['hello', 'Your name?']);

    await deliver(inbound({ text: 'Ankita' }));
    await until(async () => (await sessionsOf(bot.id))[0]?.status === 'COMPLETED');
    expect(meta.sent.map((message) => message.text)).toEqual(['hello', 'Your name?', 'thanks Ankita', 'second branch']);
  });
});

describe('the editor’s test chat', () => {
  it('runs the draft without a channel and shows what the bot would send', async () => {
    const bot = (await as(tokenA).post('/v1/bots').send({ name: 'Test me', channelType: 'WHATSAPP' })).body
      .data;
    await as(tokenA).put(`/v1/bots/${bot.id}/flow`).send({ flow: tripFlow() });

    const started = await as(tokenA).post(`/v1/bots/${bot.id}/test`).send({ text: 'hi' });
    expect(started.status).toBe(201);
    const outgoing = started.body.data.log.filter((entry) => entry.kind === 'out');
    expect(outgoing.map((entry) => entry.message.type)).toEqual(['text', 'buttons']);
    expect(meta.sent).toEqual([]); // nothing went to WhatsApp

    const replied = await as(tokenA)
      .post(`/v1/bots/${bot.id}/test/${started.body.data.id}`)
      .send({ text: 'I want to book', replyId: 'book' });
    expect(replied.body.data.status).toBe('COMPLETED');
    expect(replied.body.data.variables.choice).toBe('I want to book');

    // Test runs are not counted as real sessions, nor metered as usage.
    expect((await as(tokenA).get('/v1/bots')).body.data[0].sessions7d).toBe(0);
    expect(await botSessionsMetered(bot.id)).toEqual([]);
  });
});

describe('advanced questions and conversational forms', () => {
  function questionFlow(type, data) {
    return {
      nodes: [
        { id: 'start', type: 'start', position: { x: 0, y: 0 }, data: {} },
        { id: 'q', type, position: { x: 100, y: 0 }, data },
        {
          id: 'done',
          type: 'send_text',
          position: { x: 200, y: 0 },
          data: { text: 'Done {{form.email}} {{form.guests}}' },
        },
        { id: 'fallback', type: 'send_text', position: { x: 200, y: 100 }, data: { text: 'Fallback' } },
        { id: 'late', type: 'send_text', position: { x: 200, y: 200 }, data: { text: 'Timed out' } },
      ],
      edges: [
        { source: 'start', sourceHandle: 'next', target: 'q' },
        { source: 'q', sourceHandle: 'next', target: 'done' },
        {
          source: 'q',
          sourceHandle: ['ask_button', 'ask_list'].includes(type) ? 'fallback' : 'invalid',
          target: 'fallback',
        },
        { source: 'q', sourceHandle: 'timeout', target: 'late' },
      ],
    };
  }
  async function testFlow(flow) {
    const bot = (await as(tokenA).post('/v1/bots').send({ name: 'Advanced', channelType: 'WHATSAPP' })).body
      .data;
    expect(
      (
        await as(tokenA)
          .put('/v1/bots/' + bot.id + '/flow')
          .send({ flow })
      ).status,
    ).toBe(200);
    const started = await as(tokenA)
      .post('/v1/bots/' + bot.id + '/test')
      .send({ text: 'hello' });
    expect(started.status, JSON.stringify(started.body)).toBe(201);
    return {
      bot,
      session: started.body.data,
      reply: async (message) => {
        const result = await as(tokenA)
          .post('/v1/bots/' + bot.id + '/test/' + started.body.data.id)
          .send(message);
        expect(result.status, JSON.stringify(result.body)).toBe(200);
        return result.body.data;
      },
    };
  }
  it('collects a form, retries an invalid email, skips an optional field and saves typed answers', async () => {
    const flow = questionFlow('send_form', {
      body: 'Complete your booking',
      buttonText: 'Fill form',
      variable: 'form',
      attempts: 3,
      invalidAction: 'fallback',
      timeoutEnabled: false,
      fields: [
        { key: 'email', label: 'Email address?', type: 'email', required: true },
        { key: 'phone', label: 'Phone?', type: 'phone', required: false },
        { key: 'guests', label: 'Guests?', type: 'number', min: 1, max: 5, required: true },
      ],
    });
    const test = await testFlow(flow);
    expect(test.session.log.at(-1).message.buttons[0].id).toBe('form_start');
    let session = await test.reply({ text: '', replyId: 'form_start' });
    expect(session.log.at(-1).message.text).toContain('1/3');
    session = await test.reply({ text: 'bad-email' });
    expect(session.waitingNodeId).toBe('q');
    expect(session.log.at(-1).message.text).toContain('Email address?');
    expect(session.variables.form).toBeUndefined();
    await test.reply({ text: 'customer@example.com' });
    await test.reply({ text: '/skip' });
    session = await test.reply({ text: '2' });
    expect(session.status).toBe('COMPLETED');
    expect(session.variables.form).toEqual({ email: 'customer@example.com', phone: null, guests: 2 });
    expect(session.variables.__bot).toBeUndefined();
    expect(session.log.filter((entry) => entry.kind === 'out').at(-1).message.text).toBe(
      'Done customer@example.com 2',
    );
  });
  it.each(['drop', 'skip', 'fallback'])('honours retry limit and %s action', async (invalidAction) => {
    const test = await testFlow(
      questionFlow('ask_text', {
        question: 'Email?',
        validation: 'email',
        variable: 'email',
        attempts: 2,
        invalidAction,
        timeoutEnabled: false,
      }),
    );
    const first = await test.reply({ text: 'bad' });
    expect(first.status).toBe('ACTIVE');
    const second = await test.reply({ text: 'still bad' });
    expect(second.status).toBe(invalidAction === 'drop' ? 'STOPPED' : 'COMPLETED');
    expect(second.variables.email).toBeUndefined();
    if (invalidAction === 'fallback')
      expect(second.log.filter((entry) => entry.kind === 'out').at(-1).message.text).toBe('Fallback');
  });
  it('uses the durable timeout outlet and leaves disabled timeouts unset', async () => {
    const test = await testFlow(
      questionFlow('ask_text', { question: 'Name?', attempts: 2, timeoutEnabled: true, timeoutMinutes: 1 }),
    );
    await runAsSystem('make question due', () =>
      prisma.botSession.update({
        where: { id: test.session.id },
        data: { expiresAt: new Date(Date.now() - 1000) },
      }),
    );
    await runDueDelays();
    const current = await as(tokenA).get('/v1/bots/' + test.bot.id + '/test/' + test.session.id);
    expect(current.body.data.status).toBe('COMPLETED');
    expect(current.body.data.log.filter((entry) => entry.kind === 'out').at(-1).message.text).toBe(
      'Timed out',
    );
    const disabled = await testFlow(questionFlow('ask_text', { question: 'Name?', timeoutEnabled: false }));
    expect(disabled.session.expiresAt).toBeNull();
  });
  it('rejects wrong media kinds, then accepts the expected kind', async () => {
    const test = await testFlow(
      questionFlow('ask_media', {
        question: 'Send a photo',
        mediaTypes: ['image'],
        variable: 'photo',
        attempts: 3,
      }),
    );
    let session = await test.reply({ text: '', media: { kind: 'audio', id: 'audio' } });
    expect(session.status).toBe('ACTIVE');
    session = await test.reply({ text: '', media: { kind: 'image', id: 'photo' } });
    expect(session.variables.photo).toEqual({ kind: 'image', id: 'photo' });
    expect(session.status).toBe('COMPLETED');
  });
  it('retains uploaded PDF captions and sends audio descriptions as a following text message', async () => {
    const pdfFlow = questionFlow('send_media', {
      mediaType: 'document',
      mediaKey: `bot-media/${tenantA.id}/12345678-1234-1234-1234-123456789abc.pdf`,
      mimeType: 'application/pdf',
      filename: 'Guide.pdf',
      caption: 'Hello {{contact.name}}, read this guide.',
    });
    pdfFlow.edges = pdfFlow.edges.slice(0, 2);
    const pdf = await testFlow(pdfFlow);
    expect(pdf.session.log.find((entry) => entry.kind === 'out').message).toMatchObject({
      type: 'media',
      mediaType: 'document',
      filename: 'Guide.pdf',
      caption: 'Hello Test user, read this guide.',
      mediaKey: pdfFlow.nodes[1].data.mediaKey,
    });
    const audioFlow = questionFlow('send_media', {
      mediaType: 'audio',
      url: 'https://example.com/audio.mp3',
      caption: 'Listen to this recording.',
    });
    audioFlow.edges = audioFlow.edges.slice(0, 2);
    const audio = await testFlow(audioFlow);
    const outgoing = audio.session.log.filter((entry) => entry.kind === 'out').map((entry) => entry.message);
    expect(outgoing[0]).toMatchObject({ type: 'media', mediaType: 'audio', caption: '' });
    expect(outgoing[1]).toEqual({ type: 'text', text: 'Listen to this recording.' });
  });
  it('collects choices, locations and media inside a form', async () => {
    const test = await testFlow(
      questionFlow('send_form', {
        body: 'Details',
        buttonText: 'Start',
        variable: 'form',
        attempts: 3,
        fields: [
          { key: 'choice', label: 'Choose', type: 'select', options: ['One', 'Two'], required: true },
          { key: 'place', label: 'Location?', type: 'location', required: true },
          { key: 'photo', label: 'Photo?', type: 'media', required: true },
        ],
      }),
    );
    await test.reply({ replyId: 'form_start' });
    await test.reply({ replyId: 'form_option_1' });
    await test.reply({ location: { latitude: 0, longitude: 0 } });
    const done = await test.reply({ media: { kind: 'image', id: 'image-1' } });
    expect(done.variables.form).toEqual({
      choice: 'Two',
      place: { latitude: 0, longitude: 0 },
      photo: { kind: 'image', id: 'image-1' },
    });
  });
  it('rejects cross-workspace upload references before publication', async () => {
    const bot = (
      await as(tokenA)
        .post('/v1/bots')
        .send({ name: 'Media', channelType: 'WHATSAPP', triggers: ['media'] })
    ).body.data;
    const flow = questionFlow('send_media', {
      mediaKey: 'bot-media/' + ownerB.tenantId + '/12345678-1234-1234-1234-123456789abc.pdf',
      mediaType: 'document',
      mimeType: 'application/pdf',
    });
    flow.edges = flow.edges.slice(0, 2);
    expect(
      (
        await as(tokenA)
          .put('/v1/bots/' + bot.id + '/flow')
          .send({ flow })
      ).status,
    ).toBe(200);
    const published = await as(tokenA)
      .post('/v1/bots/' + bot.id + '/publish')
      .send({});
    expect(published.status).toBe(422);
  });
  it('assigns a routing team to an active tenant member and pauses human automation', async () => {
    const flow = questionFlow('assign_conversation', {
      assigneeType: 'team',
      teamName: 'Sales',
      memberIds: [ownerA.id],
      pauseBot: true,
    });
    flow.edges = flow.edges.slice(0, 2);
    await createPublished(tokenA, { name: 'Assign', triggers: ['assign'], flow });
    await deliver(inbound({ text: 'assign' }));
    await until(async () =>
      runAsSystem('read handoff', async () =>
        Boolean((await prisma.conversation.findFirst({ where: { tenantId: tenantA.id } }))?.humanTakeover),
      ),
    );
    const conversation = await runAsSystem('read assignment', () =>
      prisma.conversation.findFirst({ where: { tenantId: tenantA.id } }),
    );
    expect(conversation.assignedToId).toBe(ownerA.id);
  });
});

describe('bot asset endpoints', () => {
  it('stores authenticated binary uploads and isolates their downloads', async () => {
    const { setStorageDriver } = await import('../../src/lib/storage.js');
    const files = new Map();
    setStorageDriver({
      put: async (key, bytes) => {
        files.set(key, bytes);
        return { key };
      },
      get: async (key) => files.get(key),
    });
    try {
      const response = await request(app)
        .post('/v1/bots/media?mime=application%2Fpdf&filename=guide.pdf')
        .set('Authorization', 'Bearer ' + tokenA)
        .set('Content-Type', 'application/octet-stream')
        .send(Buffer.from('%PDF-1.7\nTest'));
      expect(response.status, JSON.stringify(response.body)).toBe(201);
      expect(response.body.data).toMatchObject({
        mediaType: 'document',
        filename: 'guide.pdf',
        mimeType: 'application/pdf',
      });
      expect(response.body.data.mediaKey).toContain('/' + tenantA.id + '/');
      const contentPath = '/v1/bots/media?key=' + encodeURIComponent(response.body.data.mediaKey);
      const preview = await as(tokenA).get(contentPath);
      expect(preview.status).toBe(200);
      expect(preview.headers['content-type']).toContain('application/pdf');
      expect(preview.headers['cache-control']).toBe('private, no-store');
      expect(preview.body).toEqual(Buffer.from('%PDF-1.7\nTest'));
      expect((await as(tokenB).get(contentPath)).status).toBe(404);
      expect((await request(app).get(contentPath)).status).toBe(401);
      expect(
        (
          await as(tokenA).get(
            '/v1/bots/media?key=' + encodeURIComponent(`bot-media/${tenantA.id}/../../contracts/file.pdf`),
          )
        ).status,
      ).toBe(404);
      const mimeSamples = [
        ['image/png', Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])],
        ['video/mp4', Buffer.from([0, 0, 0, 20, 102, 116, 121, 112, 109, 112, 52, 50])],
        ['audio/mpeg', Buffer.from('ID3sample')],
      ];
      for (const [mime, bytes] of mimeSamples) {
        const uploaded = await request(app)
          .post('/v1/bots/media')
          .query({ mime, filename: 'attachment' })
          .set('Authorization', 'Bearer ' + tokenA)
          .set('Content-Type', 'application/octet-stream')
          .send(bytes);
        expect(uploaded.status).toBe(201);
        const loaded = await as(tokenA).get(
          '/v1/bots/media?key=' + encodeURIComponent(uploaded.body.data.mediaKey),
        );
        expect(loaded.status).toBe(200);
        expect(loaded.headers['content-type']).toContain(mime);
      }
      expect((await as(tokenA).get('/v1/files/' + response.body.data.mediaKey)).status).toBe(200);
      expect((await as(tokenB).get('/v1/files/' + response.body.data.mediaKey)).status).toBe(404);
      const fake = await request(app)
        .post('/v1/bots/media?mime=image%2Fpng&filename=fake.png')
        .set('Authorization', 'Bearer ' + tokenA)
        .set('Content-Type', 'application/octet-stream')
        .send(Buffer.from('not an image'));
      expect(fake.status).toBe(422);
    } finally {
      setStorageDriver(null);
    }
  });
  it('refuses cross-tenant assignees and returns actual AI bot options', async () => {
    const created = await as(tokenA)
      .post('/v1/bots')
      .send({ name: 'Bad assignee', channelType: 'WHATSAPP', triggers: ['assign'] });
    const id = created.body.data.id;
    const flow = {
      nodes: [
        { id: 'start', type: 'start', position: { x: 0, y: 0 }, data: {} },
        {
          id: 'assign',
          type: 'assign_conversation',
          position: { x: 10, y: 0 },
          data: { assigneeType: 'user', assigneeId: ownerB.id },
        },
      ],
      edges: [{ source: 'start', target: 'assign', sourceHandle: 'next' }],
    };
    await as(tokenA)
      .put('/v1/bots/' + id + '/flow')
      .send({ flow });
    expect(
      (
        await as(tokenA)
          .post('/v1/bots/' + id + '/publish')
          .send({})
      ).status,
    ).toBe(422);
    const options = await as(tokenA).get('/v1/bots/options');
    expect(options.body.data.agents).toContainEqual({ id: agentA.id, name: 'Support' });
    expect(options.body.data.assignees.some((person) => person.id === ownerB.id)).toBe(false);
  });
});

describe('choice, date and rating questions (2026-11-18)', () => {
  const out = (session) => session.log.filter((entry) => entry.kind === 'out').at(-1).message;

  async function run(nodes, edges) {
    const flow = {
      nodes: [{ id: 'start', type: 'start', position: { x: 0, y: 0 }, data: {} }, ...nodes],
      edges: [{ source: 'start', sourceHandle: 'next', target: 'q' }, ...edges],
    };
    const bot = (await as(tokenA).post('/v1/bots').send({ name: 'Ask', channelType: 'WHATSAPP' })).body.data;
    const saved = await as(tokenA).put(`/v1/bots/${bot.id}/flow`).send({ flow });
    expect(saved.status, JSON.stringify(saved.body)).toBe(200);
    const started = await as(tokenA).post(`/v1/bots/${bot.id}/test`).send({ text: 'hello' });
    expect(started.status, JSON.stringify(started.body)).toBe(201);
    return {
      first: started.body.data,
      reply: async (message) =>
        (await as(tokenA).post(`/v1/bots/${bot.id}/test/${started.body.data.id}`).send(message)).body.data,
    };
  }

  const say = (id, text) => ({ id, type: 'send_text', position: { x: 300, y: 0 }, data: { text } });

  it('asks a choice as a list when it has more than three options, and follows the one picked by number', async () => {
    const options = ['Hotel', 'Excursion', 'Transfer', 'Something else'].map((label, i) => ({
      id: `o${i}`,
      label,
      value: label.toLowerCase(),
    }));
    const { first, reply } = await run(
      [
        { id: 'q', type: 'ask_choice', position: { x: 100, y: 0 }, data: { question: 'What do you need?', variable: 'need', options } },
        say('hotel', 'Hotels: {{need}}'),
        say('trip', 'Trips: {{need}}'),
      ],
      [
        { source: 'q', sourceHandle: 'opt:o0', target: 'hotel' },
        { source: 'q', sourceHandle: 'opt:o1', target: 'trip' },
      ],
    );
    expect(out(first)).toMatchObject({ type: 'list', body: 'What do you need?' });
    expect(out(first).items).toHaveLength(4);

    const done = await reply({ text: '2' });
    expect(done.variables.need).toBe('excursion');
    expect(out(done).text).toBe('Trips: excursion');
  });

  it('uses buttons for three or fewer, sends anything else down "other", and re-asks without it', async () => {
    const base = {
      question: 'Room type?',
      variable: 'room',
      options: [
        { id: 'a', label: 'Single' },
        { id: 'b', label: 'Double' },
      ],
    };
    const withOther = await run(
      [
        { id: 'q', type: 'ask_choice', position: { x: 100, y: 0 }, data: { ...base, allowOther: true } },
        say('other', 'Noted: {{room}}'),
      ],
      [{ source: 'q', sourceHandle: 'other', target: 'other' }],
    );
    expect(out(withOther.first).type).toBe('buttons');
    const other = await withOther.reply({ text: 'A family suite' });
    expect(out(other).text).toBe('Noted: A family suite');

    const strict = await run(
      [{ id: 'q', type: 'ask_choice', position: { x: 100, y: 0 }, data: base }, say('one', 'Single it is')],
      [{ source: 'q', sourceHandle: 'opt:a', target: 'one' }],
    );
    const again = await strict.reply({ text: 'A family suite' });
    expect(again.waitingNodeId).toBe('q');
    expect(out(again).body).toContain('Room type?');
    const picked = await strict.reply({ replyId: 'a', text: 'Single' });
    expect(out(picked).text).toBe('Single it is');
  });

  it('asks a date with tappable days, reads a typed date, and refuses one outside the allowed range', async () => {
    const { first, reply } = await run(
      [
        {
          id: 'q',
          type: 'ask_date',
          position: { x: 100, y: 0 },
          data: { question: 'Check-in date?', variable: 'checkin', allow: 'future', suggestDays: 5 },
        },
        say('ok', 'Check-in on {{checkin}}'),
      ],
      [{ source: 'q', sourceHandle: 'next', target: 'ok' }],
    );
    const asked = out(first);
    expect(asked.type).toBe('list');
    expect(asked.items).toHaveLength(5);
    expect(asked.items[0]).toMatchObject({ title: 'Today' });
    expect(asked.items[1]).toMatchObject({ title: 'Tomorrow' });
    expect(asked.input).toMatchObject({ kind: 'date' });

    const past = await reply({ text: '01/01/2020' });
    expect(past.waitingNodeId).toBe('q');
    expect(out(past).body).toMatch(/today or a later date/);

    const done = await reply({ text: '25/12/2030' });
    expect(done.variables.checkin).toBe('2030-12-25');
    expect(out(done).text).toBe('Check-in on 2030-12-25');
  });

  it('takes a picked date by its id', async () => {
    const { first, reply } = await run(
      [
        { id: 'q', type: 'ask_date', position: { x: 100, y: 0 }, data: { question: 'When?', variable: 'when' } },
        say('ok', 'On {{when}}'),
      ],
      [{ source: 'q', sourceHandle: 'next', target: 'ok' }],
    );
    const pick = out(first).items[2];
    const done = await reply({ replyId: pick.id, text: pick.title });
    expect(done.variables.when).toBe(pick.id.slice(5));
  });

  it('rates one to five, and sends a low score down its own path', async () => {
    const nodes = [
      { id: 'q', type: 'ask_rating', position: { x: 100, y: 0 }, data: { question: 'How did we do?', variable: 'score', lowThreshold: 2 } },
      say('thanks', 'Thanks for {{score}} stars'),
      say('sorry', 'Sorry — a person will call you'),
    ];
    const edges = [
      { source: 'q', sourceHandle: 'next', target: 'thanks' },
      { source: 'q', sourceHandle: 'low', target: 'sorry' },
    ];

    const happy = await run(nodes, edges);
    expect(out(happy.first).items.map((item) => item.id)).toEqual(['rate:5', 'rate:4', 'rate:3', 'rate:2', 'rate:1']);
    expect(out(await happy.reply({ replyId: 'rate:5', text: '⭐⭐⭐⭐⭐' })).text).toBe('Thanks for 5 stars');

    const unhappy = await run(nodes, edges);
    const low = await unhappy.reply({ text: '1' });
    expect(low.variables.score).toBe(1);
    expect(out(low).text).toBe('Sorry — a person will call you');
  });

  it('moves on through "Skipped" when a choice runs out of attempts, and through "No rating" on fallback', async () => {
    const choice = await run(
      [
        {
          id: 'q',
          type: 'ask_choice',
          position: { x: 100, y: 0 },
          data: {
            question: 'Pick one',
            variable: 'pick',
            attempts: 2,
            invalidAction: 'skip',
            options: [
              { id: 'a', label: 'Alpha' },
              { id: 'b', label: 'Beta' },
            ],
          },
        },
        say('skipped', 'No worries, moving on'),
      ],
      [{ source: 'q', sourceHandle: 'next', target: 'skipped' }],
    );
    expect((await choice.reply({ text: 'gamma' })).waitingNodeId).toBe('q');
    const skipped = await choice.reply({ text: 'delta' });
    expect(out(skipped).text).toBe('No worries, moving on');
    expect(skipped.variables.pick).toBeUndefined();

    const rating = await run(
      [
        {
          id: 'q',
          type: 'ask_rating',
          position: { x: 100, y: 0 },
          data: { question: 'Rate us', variable: 'score', attempts: 1, invalidAction: 'fallback' },
        },
        say('none', 'We will ask another time'),
      ],
      [{ source: 'q', sourceHandle: 'invalid', target: 'none' }],
    );
    expect(out(await rating.reply({ text: 'meh' })).text).toBe('We will ask another time');
  });

  it('refuses to publish a choice with one option, or a date range that ends before it starts', async () => {
    const bot = (await as(tokenA).post('/v1/bots').send({ name: 'Broken', channelType: 'WHATSAPP' })).body.data;
    const flow = {
      nodes: [
        { id: 'start', type: 'start', position: { x: 0, y: 0 }, data: {} },
        { id: 'c', type: 'ask_choice', position: { x: 1, y: 0 }, data: { question: 'Pick', options: [{ id: 'x', label: 'Only' }] } },
        { id: 'd', type: 'ask_date', position: { x: 2, y: 0 }, data: { question: 'When', minDate: '2030-01-02', maxDate: '2030-01-01' } },
      ],
      edges: [
        { source: 'start', sourceHandle: 'next', target: 'c' },
        { source: 'c', sourceHandle: 'opt:x', target: 'd' },
      ],
    };
    await as(tokenA).put(`/v1/bots/${bot.id}/flow`).send({ flow });
    const res = await as(tokenA).post(`/v1/bots/${bot.id}/publish`).send({});
    expect(res.status).toBe(422);
    const text = JSON.stringify(res.body);
    expect(text).toMatch(/at least two options/);
    expect(text).toMatch(/earliest date is after the latest/);
  });
});
