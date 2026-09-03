import request from 'supertest';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { hashPassword } from '../../src/lib/crypto.js';
import { prisma } from '../../src/lib/prisma.js';
import { runAsSystem } from '../../src/lib/tenant-scope.js';

/**
 * Phase 23, module 23.07 — inbound → parse → reply.
 *
 * ## What is stubbed
 *
 * IMAP and SMTP. Everything else is the product: the real loop guard, the real
 * encryption, Postgres, retrieval, the Phase 18 agent, the conversation store
 * and the routes.
 *
 * ## What these tests are protecting
 *
 * 1. **Nothing answers a machine.** Two auto-responders replying to each other
 *    is tens of thousands of emails and a blocklisted domain, and it cannot be
 *    undone.
 * 2. **Auto-send is off until somebody turns it on.** An agent answering a
 *    company's support mail in their name is a decision, not a default.
 * 3. **A reply threads into the conversation it answers**, or the recipient
 *    gets a disconnected email quoting something they have to go and find.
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
 * The mail servers.
 *
 * `inbox` is what the next poll finds; `sent` records everything that went out,
 * with the credentials it went out under — so a test can prove the decrypted
 * password reached SMTP and nowhere else.
 */
const mail = vi.hoisted(() => ({ inbox: [], sent: [], marked: [], checkError: null }));

vi.mock('../../src/lib/mailbox.js', () => ({
  fetchUnread: vi.fn(async (credentials, options) => {
    mail.marked.push({ user: credentials.imapUser, mailbox: options?.mailbox });
    const messages = mail.inbox;
    mail.inbox = [];
    return messages;
  }),
  sendReply: vi.fn(async (credentials, message) => {
    mail.sent.push({ ...message, from: credentials.fromAddress, password: credentials.smtpPassword });
    return { messageId: `<sent.${mail.sent.length}@northwind.example>`, accepted: [message.to] };
  }),
  checkMailbox: vi.fn(async (credentials) => {
    if (mail.checkError) throw mail.checkError;
    return { imap: 'ok', smtp: 'ok', address: credentials.fromAddress, inboxMessages: 3 };
  }),
}));

const { createApp } = await import('../../src/app.js');
const { runIngestionJob } = await import('../../src/services/ingestion.service.js');
await import('../../src/services/parsing.service.js');
const { connectIntegration } = await import('../../src/services/integration.service.js');
const { listDrafts, pollAllMailboxes, pollMailbox, sendDraft } = await import(
  '../../src/services/email-channel.service.js'
);
const { runWithContext } = await import('../../src/lib/request-context.js');

const app = createApp();
const suffix = Date.now();
const PASSWORD = 'correct-horse-battery-staple';

/** Worded from the seeded passage — the embedding stub has no semantics. */
const REFUND_Q = 'Refunds are accepted within thirty days of delivery to which payment method?';

const MAILBOX = 'support@northwind.example';
const IMAP_PASSWORD = 'imap-app-password-1234';
const SMTP_PASSWORD = 'smtp-app-password-5678';

let plan;
let planVersion;
let tenantA;
let ownerA;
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
  patch: (path) => request(app).patch(path).set('Authorization', `Bearer ${token}`),
});

const asTenant = (tenantId, fn) =>
  runWithContext({ tenantId, actorType: 'TENANT_USER', requestId: 'test' }, fn);

/** A message in the shape `mailbox.js` hands on. */
function email({
  from = 'alex@example.com',
  name = 'Alex',
  subject = 'Refund question',
  text = REFUND_Q,
  messageId,
  inReplyTo = null,
  references = [],
  headers = {},
  uid = Math.floor(Math.random() * 100000),
} = {}) {
  return {
    uid,
    messageId: messageId ?? `<${Math.random().toString(36).slice(2)}@example.com>`,
    inReplyTo,
    references,
    from: { address: from, name },
    to: [MAILBOX],
    subject,
    date: new Date(),
    text,
    headers,
    hasAttachments: false,
  };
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

/** Connect a mailbox through the real service, so credentials are encrypted. */
async function connectMailbox(tenantId, agentId, config = {}) {
  return asTenant(tenantId, () =>
    connectIntegration({
      tenantId,
      type: 'EMAIL',
      agentId,
      credentials: {
        imapHost: 'imap.example.com',
        imapPort: 993,
        imapUser: MAILBOX,
        imapPassword: IMAP_PASSWORD,
        smtpHost: 'smtp.example.com',
        smtpPort: 587,
        smtpUser: MAILBOX,
        smtpPassword: SMTP_PASSWORD,
        fromAddress: MAILBOX,
        fromName: 'Northwind Support',
      },
      config,
      actor: { userId: null },
    }),
  );
}

/** The raw row, which `pollMailbox` needs. */
const mailboxRow = (tenantId) =>
  runAsSystem('read mailbox', () =>
    prisma.integration.findFirst({ where: { tenantId, type: 'EMAIL', deletedAt: null } }),
  );

/** Deliver mail and run one poll. */
async function deliver(messages, tenantId = tenantA.id) {
  mail.inbox = Array.isArray(messages) ? messages : [messages];
  return pollMailbox(await mailboxRow(tenantId));
}

beforeAll(async () => {
  const passwordHash = await hashPassword(PASSWORD);

  await runAsSystem('email fixtures', async () => {
    plan = await prisma.plan.create({
      data: { key: `mail-plan-${suffix}`, name: 'Mail Plan', currency: 'INR' },
    });
    cleanup.plans.push(plan.id);

    planVersion = await prisma.planVersion.create({
      data: {
        planId: plan.id,
        version: 1,
        isCurrent: true,
        monthlyPriceMinor: 100_000,
        features: { hybrid_search: true, email_channel: true },
      },
    });

    const makeTenant = async (label) => {
      const tenant = await prisma.tenant.create({
        data: {
          slug: `mail-${label}-${suffix}`,
          name: `Mail ${label}`,
          status: 'ACTIVE',
          contactEmail: `mail-${label}-${suffix}@test.dev`,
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
          email: `mail-${label}-owner-${suffix}@test.dev`,
          passwordHash,
          firstName: 'Mail',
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
    ({ agent: agentB } = await makeTenant('b'));
  });

  await seed(tenantA.id, agentA.id, 'handbook.md', [
    'Refunds are accepted within thirty days of delivery to the original payment method.',
  ]);
});

afterAll(async () => {
  await runAsSystem('email teardown', async () => {
    await prisma.processedWebhook.deleteMany({ where: { tenantId: { in: cleanup.tenants } } });
    await prisma.tenant.deleteMany({ where: { id: { in: cleanup.tenants } } });
    await prisma.planVersion.deleteMany({ where: { planId: { in: cleanup.plans } } });
    await prisma.plan.deleteMany({ where: { id: { in: cleanup.plans } } });
  });
});

beforeEach(() => {
  llm.script = [];
  llm.calls = [];
  mail.inbox = [];
  mail.sent = [];
  mail.marked = [];
  mail.checkError = null;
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
//  Connecting (module 23.06)
// =============================================================================

describe('connecting a mailbox', () => {
  it('stores both passwords encrypted and hands neither back', async () => {
    const connected = await connectMailbox(tenantA.id, agentA.id);

    expect(connected.status).toBe('CONNECTED');
    expect(connected.credentials.imapPassword).toBe('••••••••');
    expect(JSON.stringify(connected)).not.toContain(IMAP_PASSWORD);
    expect(JSON.stringify(connected)).not.toContain(SMTP_PASSWORD);

    const stored = await mailboxRow(tenantA.id);
    expect(stored.credentials.imapPassword).toMatch(/^v1\./);
    expect(stored.credentials.smtpPassword).toMatch(/^v1\./);
    // The host and address stay readable — they are shown back.
    expect(stored.credentials.fromAddress).toBe(MAILBOX);
  });

  it('refuses without the details it cannot work without', async () => {
    const token = await login(ownerA.email);

    const res = await as(token).post('/v1/tenant/integrations').send({
      type: 'EMAIL',
      agentId: agentA.id,
      credentials: { imapHost: 'imap.example.com' },
    });

    expect(res.status).toBe(422);
    expect(JSON.stringify(res.body)).toMatch(/fromAddress|imapUser/);
  });

  it('reports what the mail server said when it will not connect', async () => {
    // Mail servers give unusually specific errors, and a customer setting up
    // Gmail needs to read exactly that one.
    mail.checkError = Object.assign(
      new Error('Reading failed: Application-specific password required'),
      { expose: true },
    );

    const connected = await connectMailbox(tenantA.id, agentA.id);

    expect(connected.status).toBe('ERROR');
    expect(connected.lastError).toMatch(/Application-specific password required/);
  });

  it('starts with auto-send off', async () => {
    /*
     * An agent answering a company's support mail in their name, unsupervised,
     * from the moment it is connected is a decision they should make after
     * reading a few drafts — not one they discover they made.
     */
    await connectMailbox(tenantA.id, agentA.id);

    const token = await login(ownerA.email);
    const res = await as(token).get('/v1/tenant/email/status');

    expect(res.body.data.connected).toBe(true);
    expect(res.body.data.autoSend).toBe(false);
  });
});

// =============================================================================
//  Answering (modules 23.01–23.04)
// =============================================================================

describe('answering an email', () => {
  beforeEach(async () => {
    await connectMailbox(tenantA.id, agentA.id, { autoSend: true });
  });

  it('reads it, asks the agent and replies', async () => {
    llm.script.push('Refunds take thirty days, to the original payment method [1].');

    const summary = await deliver(email());

    expect(summary).toMatchObject({ fetched: 1, answered: 1 });
    expect(mail.sent[0].to).toBe('alex@example.com');
    expect(mail.sent[0].text).toContain('thirty days');
    // Sent under the decrypted password, which is the round trip working.
    expect(mail.sent[0].password).toBe(SMTP_PASSWORD);
  });

  it('threads the reply into the conversation it answers', async () => {
    /*
     * Without these headers the recipient gets a disconnected email quoting
     * something they have to go and find, which reads as an automated system
     * rather than an answer.
     */
    llm.script.push('Thirty days [1].');

    await deliver(
      email({ messageId: '<b@example.com>', references: ['<a@example.com>'], subject: 'Refund question' }),
    );

    expect(mail.sent[0].inReplyTo).toBe('<b@example.com>');
    expect(mail.sent[0].references).toEqual(['<a@example.com>', '<b@example.com>']);
    expect(mail.sent[0].subject).toBe('Re: Refund question');
  });

  it('keeps a whole thread in one conversation', async () => {
    llm.script.push('Thirty days [1].', 'Still thirty days [1].');

    await deliver(email({ messageId: '<a@example.com>' }));
    await deliver(
      email({ messageId: '<b@example.com>', inReplyTo: '<a@example.com>', references: ['<a@example.com>'] }),
    );

    const conversations = await runAsSystem('read', () =>
      prisma.conversation.findMany({ where: { tenantId: tenantA.id, channel: 'EMAIL' } }),
    );

    // Keyed on the thread's root, which is stable — `In-Reply-To` changes with
    // every reply and would split one thread into many.
    expect(conversations).toHaveLength(1);
    expect(conversations[0].externalId).toBe('<a@example.com>');
    expect(conversations[0].messageCount).toBe(4);
  });

  it('asks about the new sentence, not the quoted history', async () => {
    llm.script.push('Yes, within thirty days of delivery [1].');

    await deliver(
      email({
        subject: 'Re: Refund question',
        /*
         * The new sentence carries the vocabulary the seeded passage uses, and
         * the quoted part deliberately does not — the embedding stub has no
         * semantics, so a paraphrase would retrieve nothing and the agent would
         * never be asked, which is not what this test is about.
         */
        text: [
          'Thanks — are refunds accepted within thirty days of delivery?',
          '',
          'On Tue, 3 Sep 2026 at 14:32, Northwind <support@northwind.example> wrote:',
          '> Some earlier answer about warehouse despatch in Bhopal.',
        ].join('\n'),
      }),
    );

    const asked = llm.calls.at(-1).messages.at(-1).content;

    expect(asked).toContain('are refunds accepted within thirty days');
    // Otherwise retrieval matches the quote rather than the question.
    expect(asked).not.toContain('On Tue, 3 Sep 2026');
  });

  it('puts the subject in front of a short body', async () => {
    // An email's subject often carries the whole enquiry, with a two-word body.
    llm.script.push('Thirty days [1].');

    await deliver(email({ subject: REFUND_Q, text: 'Please advise.' }));

    const asked = llm.calls.at(-1).messages.at(-1).content;
    expect(asked).toContain(REFUND_Q);
  });

  it('does not read the same message twice', async () => {
    llm.script.push('Thirty days [1].');

    await deliver(email({ messageId: '<same@example.com>' }));
    const second = await deliver(email({ messageId: '<same@example.com>' }));

    // A mailbox restored from backup, or two polls overlapping.
    expect(second.skipped).toBe(1);
    expect(mail.sent).toHaveLength(1);
  });

  it('meters the message', async () => {
    llm.script.push('Thirty days [1].');
    await deliver(email());

    const usage = await runAsSystem('read usage', () =>
      prisma.usageRecord.findMany({ where: { tenantId: tenantA.id, metric: 'MESSAGES' } }),
    );

    expect(usage).toHaveLength(1);
    expect(usage[0].meta.channel).toBe('email');
  });

  it('keeps the sender’s own message id on the stored question', async () => {
    llm.script.push('Thirty days [1].');
    await deliver(email({ messageId: '<trace@example.com>' }));

    const stored = await runAsSystem('read', () =>
      prisma.message.findFirst({
        where: { tenantId: tenantA.id, role: 'USER' },
        orderBy: { createdAt: 'desc' },
      }),
    );

    expect(stored.meta.emailMessageId).toBe('<trace@example.com>');
  });

  it('skips a message with nothing in it', async () => {
    const summary = await deliver(email({ text: '   ' }));

    expect(summary.skipped).toBe(1);
    expect(llm.calls).toHaveLength(0);
  });
});

// =============================================================================
//  Loop protection (module 23.05)
// =============================================================================

describe('not answering machines', () => {
  beforeEach(async () => {
    await connectMailbox(tenantA.id, agentA.id, { autoSend: true });
  });

  it('ignores an auto-reply', async () => {
    /*
     * The failure this whole guard exists for. Two auto-responders answering
     * each other is tens of thousands of emails overnight and a blocklisted
     * domain, and it cannot be undone.
     */
    const summary = await deliver(email({ headers: { 'auto-submitted': 'auto-replied' } }));

    expect(summary.skipped).toBe(1);
    expect(mail.sent).toHaveLength(0);
    expect(llm.calls).toHaveLength(0);
  });

  it('ignores a mailing list', async () => {
    const summary = await deliver(email({ headers: { 'list-id': '<news.example.com>' } }));
    expect(summary.skipped).toBe(1);
  });

  it('ignores a bounce', async () => {
    const summary = await deliver(email({ headers: { 'return-path': '<>' } }));
    expect(summary.skipped).toBe(1);
  });

  it('ignores mail from itself', async () => {
    // A customer's own forwarding rule looping mail back in.
    const summary = await deliver(email({ from: MAILBOX }));
    expect(summary.skipped).toBe(1);
  });

  it('ignores an address nobody reads', async () => {
    const summary = await deliver(email({ from: 'no-reply@shop.example' }));
    expect(summary.skipped).toBe(1);
  });

  it('stops after too many replies to one address', async () => {
    /*
     * The second guard, for an auto-responder that sets no headers at all. Five
     * is already more than any real exchange needs in an hour.
     */
    for (let i = 0; i < 5; i += 1) {
      llm.script.push(`Thirty days [1]. (${i})`);
      await deliver(email({ messageId: `<loop-${i}@example.com>` }));
    }

    expect(mail.sent).toHaveLength(5);

    const summary = await deliver(email({ messageId: '<loop-6@example.com>' }));

    expect(summary.skipped).toBe(1);
    expect(mail.sent).toHaveLength(5);
  });

  it('keeps answering a different person', async () => {
    // The limit is per sender, not a blanket stop.
    llm.script.push('Thirty days [1].', 'Thirty days [1].');

    await deliver(email({ from: 'alex@example.com', messageId: '<x1@example.com>' }));
    await deliver(email({ from: 'sam@example.com', messageId: '<x2@example.com>' }));

    expect(mail.sent).toHaveLength(2);
  });
});

// =============================================================================
//  Drafts (module 23.03)
// =============================================================================

describe('drafts', () => {
  it('drafts rather than sends when auto-send is off', async () => {
    await connectMailbox(tenantA.id, agentA.id);
    llm.script.push('Thirty days, to the original method [1].');

    const summary = await deliver(email());

    expect(summary).toMatchObject({ answered: 0, drafted: 1 });
    expect(mail.sent).toHaveLength(0);

    const drafts = await asTenant(tenantA.id, () => listDrafts(tenantA.id));
    expect(drafts).toHaveLength(1);
    expect(drafts[0].to).toBe('alex@example.com');
    expect(drafts[0].body).toMatch(/thirty days/i);
  });

  it('sends a draft that a person approved', async () => {
    await connectMailbox(tenantA.id, agentA.id);
    llm.script.push('Thirty days [1].');
    await deliver(email({ messageId: '<orig@example.com>', references: ['<root@example.com>'] }));

    const [draft] = await asTenant(tenantA.id, () => listDrafts(tenantA.id));
    const token = await login(ownerA.email);

    const res = await as(token).post(`/v1/tenant/email/drafts/${draft.id}/send`).send({});

    expect(res.status).toBe(200);
    expect(mail.sent[0].to).toBe('alex@example.com');
    // The threading was kept with the draft rather than recomputed, so an
    // approved reply still lands inside the original conversation.
    expect(mail.sent[0].references).toEqual(['<root@example.com>', '<orig@example.com>']);
  });

  it('sends an edited draft, and keeps the edit', async () => {
    await connectMailbox(tenantA.id, agentA.id);
    llm.script.push('Thirty days [1].');
    await deliver(email());

    const [draft] = await asTenant(tenantA.id, () => listDrafts(tenantA.id));
    const token = await login(ownerA.email);

    await as(token)
      .post(`/v1/tenant/email/drafts/${draft.id}/send`)
      .send({ text: 'Thirty days from delivery. Anything else?' });

    expect(mail.sent[0].text).toBe('Thirty days from delivery. Anything else?');

    const stored = await runAsSystem('read', () =>
      prisma.message.findFirst({ where: { id: draft.id } }),
    );
    // The transcript shows what was actually sent, not what the agent wrote.
    expect(stored.content).toBe('Thirty days from delivery. Anything else?');
  });

  it('will not send the same draft twice', async () => {
    await connectMailbox(tenantA.id, agentA.id);
    llm.script.push('Thirty days [1].');
    await deliver(email());

    const [draft] = await asTenant(tenantA.id, () => listDrafts(tenantA.id));
    const token = await login(ownerA.email);

    await as(token).post(`/v1/tenant/email/drafts/${draft.id}/send`).send({});
    const second = await as(token).post(`/v1/tenant/email/drafts/${draft.id}/send`).send({});

    expect(second.status).toBe(409);
    expect(mail.sent).toHaveLength(1);
  });

  it('drops a sent draft off the list', async () => {
    await connectMailbox(tenantA.id, agentA.id);
    llm.script.push('Thirty days [1].');
    await deliver(email());

    const [draft] = await asTenant(tenantA.id, () => listDrafts(tenantA.id));
    await asTenant(tenantA.id, () => sendDraft(tenantA.id, draft.id, {}));

    expect(await asTenant(tenantA.id, () => listDrafts(tenantA.id))).toHaveLength(0);
  });

  it('drafts an answer the agent could not give, even with auto-send on', async () => {
    /*
     * On a chat channel a fallback is a reply. In an inbox it is an email
     * saying "I do not know", which is worse than the enquiry sitting there for
     * a person to pick up.
     */
    await connectMailbox(tenantA.id, agentA.id, { autoSend: true });

    // Nothing retrievable, so the agent falls back without calling the model.
    const summary = await deliver(
      email({ subject: 'Zirconium', text: 'Which zirconium bearings does Reykjavik press?' }),
    );

    expect(summary).toMatchObject({ answered: 0, drafted: 1 });
    expect(mail.sent).toHaveLength(0);

    const [draft] = await asTenant(tenantA.id, () => listDrafts(tenantA.id));
    expect(draft.reason).toBe('no_context');
  });

  it('counts what is waiting', async () => {
    await connectMailbox(tenantA.id, agentA.id);
    llm.script.push('Thirty days [1].');
    await deliver(email());

    const token = await login(ownerA.email);
    const res = await as(token).get('/v1/tenant/email/status');

    expect(res.body.data.pendingDrafts).toBe(1);
  });
});

// =============================================================================
//  Settings and the routes (module 23.06)
// =============================================================================

describe('the email endpoints', () => {
  it('turns auto-send on without touching the passwords', async () => {
    await connectMailbox(tenantA.id, agentA.id);

    const token = await login(ownerA.email);
    const res = await as(token).patch('/v1/tenant/email/settings').send({ autoSend: true });

    expect(res.status).toBe(200);

    const stored = await mailboxRow(tenantA.id);
    expect(stored.config.autoSend).toBe(true);
    // Still there, still encrypted: changing a setting must not need the
    // password the customer was never shown again.
    expect(stored.credentials.imapPassword).toMatch(/^v1\./);
  });

  it('bounds the rate limits a customer can set', async () => {
    await connectMailbox(tenantA.id, agentA.id);

    const token = await login(ownerA.email);
    const res = await as(token).patch('/v1/tenant/email/settings').send({ perSenderLimit: 10_000 });

    // Raising it that far is a misunderstanding of what it is for.
    expect(res.status).toBe(422);
  });

  it('is Owner-only to change and open to read', async () => {
    await connectMailbox(tenantA.id, agentA.id);

    const editorEmail = `mail-editor-${suffix}@test.dev`;
    const editorHash = await hashPassword(PASSWORD);

    await runAsSystem('make an editor', () =>
      prisma.tenantUser.create({
        data: {
          tenantId: tenantA.id,
          email: editorEmail,
          passwordHash: editorHash,
          firstName: 'Mail',
          lastName: 'Editor',
          role: 'EDITOR',
          status: 'ACTIVE',
        },
      }),
    ).catch(() => {});

    const token = await login(editorEmail);

    expect((await as(token).get('/v1/tenant/email/status')).status).toBe(200);
    expect((await as(token).patch('/v1/tenant/email/settings').send({ autoSend: true })).status).toBe(
      403,
    );
  });

  it('polls on request', async () => {
    await connectMailbox(tenantA.id, agentA.id, { autoSend: true });
    llm.script.push('Thirty days [1].');
    mail.inbox = [email()];

    const token = await login(ownerA.email);
    const res = await as(token).post('/v1/tenant/email/poll');

    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ fetched: 1, answered: 1 });
  });

  it('says plainly when nothing is connected', async () => {
    const token = await login(ownerA.email);
    const res = await as(token).get('/v1/tenant/email/status');

    expect(res.body.data.connected).toBe(false);
    expect(res.body.data.reason).toMatch(/No mailbox/i);
  });

  it('needs authentication', async () => {
    expect((await request(app).get('/v1/tenant/email/status')).status).toBe(401);
  });
});

describe('polling every mailbox', () => {
  it('only reads the ones that are connected', async () => {
    await connectMailbox(tenantA.id, agentA.id, { autoSend: true });
    llm.script.push('Thirty days [1].');
    mail.inbox = [email()];

    const result = await pollAllMailboxes({});

    expect(result.mailboxes).toBeGreaterThanOrEqual(1);
    expect(mail.marked.some((call) => call.user === MAILBOX)).toBe(true);
  });

  it('marks a mailbox broken rather than failing the whole sweep', async () => {
    /*
     * One customer's expired password must not stop every other customer's mail
     * being read.
     */
    await connectMailbox(tenantA.id, agentA.id, { autoSend: true });

    const { fetchUnread } = await import('../../src/lib/mailbox.js');
    fetchUnread.mockRejectedValueOnce(new Error('Reading failed: Invalid credentials (Failure)'));

    const result = await pollAllMailboxes({});

    expect(result.results.some((entry) => entry.failed)).toBe(true);

    const stored = await mailboxRow(tenantA.id);
    expect(stored.status).toBe('ERROR');
    expect(stored.lastError).toMatch(/Invalid credentials/);
  });
});

describe('isolation', () => {
  it('will not connect another workspace’s agent', async () => {
    const token = await login(ownerA.email);

    const res = await as(token).post('/v1/tenant/integrations').send({
      type: 'EMAIL',
      agentId: agentB.id,
      credentials: {
        imapHost: 'imap.example.com',
        imapUser: MAILBOX,
        imapPassword: IMAP_PASSWORD,
        smtpHost: 'smtp.example.com',
        smtpUser: MAILBOX,
        fromAddress: MAILBOX,
      },
    });

    expect(res.status).toBe(404);
  });

  it('will not send another workspace’s draft', async () => {
    await connectMailbox(tenantA.id, agentA.id);
    llm.script.push('Thirty days [1].');
    await deliver(email());

    const [draft] = await asTenant(tenantA.id, () => listDrafts(tenantA.id));

    await expect(
      asTenant(cleanup.tenants[1], () => sendDraft(cleanup.tenants[1], draft.id, {})),
    ).rejects.toThrow(/not found/i);
  });
});
