import request from 'supertest';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { hashPassword } from '../../src/lib/crypto.js';
import { prisma } from '../../src/lib/prisma.js';
import { runAsSystem } from '../../src/lib/tenant-scope.js';

/**
 * Phase 25 — the website widget.
 *
 * ## The thing being defended
 *
 * A widget key is in the page source of every site that uses it. Anybody can
 * read it, and no amount of obfuscation changes that — so the key is not a
 * secret and is not treated as one. What stops somebody using a stolen key is
 * the **domain lock**: a browser cannot forge `Origin`.
 *
 * Most of this file is therefore about origins. A key that worked from an
 * unregistered site would let anybody spend a customer's quota, read their
 * documents through their own agent, and do it from a page the customer has
 * never heard of.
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
        tokensIn: 70,
        tokensOut: 14,
        latencyMs: 2,
        finishReason: 'stop',
      };
    }),
  };
});

const { createApp } = await import('../../src/app.js');
const { runIngestionJob } = await import('../../src/services/ingestion.service.js');
await import('../../src/services/parsing.service.js');
const { configureWidget, widgetSettings } = await import('../../src/services/widget.service.js');
const { runWithContext } = await import('../../src/lib/request-context.js');

const app = createApp();
const suffix = Date.now();
const PASSWORD = 'correct-horse-battery-staple';

/** Worded from the seeded passage — the embedding stub has no semantics. */
const REFUND_Q = 'Refunds are accepted within thirty days of delivery to which payment method?';

const SITE = 'https://shop.example.com';

let plan;
let planVersion;
let tenantA;
let ownerA;
let editorA;
let agentA;
let agentB;
let tenantB;

const cleanup = { tenants: [], plans: [] };

const login = async (email) => {
  const res = await request(app).post('/v1/auth/login').send({ email, password: PASSWORD });
  expect(res.status).toBe(200);
  return res.body.accessToken;
};

const as = (token) => ({
  get: (path) => request(app).get(path).set('Authorization', `Bearer ${token}`),
  put: (path) => request(app).put(path).set('Authorization', `Bearer ${token}`),
  del: (path) => request(app).delete(path).set('Authorization', `Bearer ${token}`),
});

const asTenant = (tenantId, fn) =>
  runWithContext({ tenantId, actorType: 'TENANT_USER', requestId: 'test' }, fn);

/** A request as a browser would make it, with an Origin. */
const fromSite = (origin) => ({
  get: (path) => request(app).get(path).set('Origin', origin),
  post: (path) => request(app).post(path).set('Origin', origin),
});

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

/** Configure the widget through the real service and return its public key. */
async function setUpWidget(tenantId = tenantA.id, agentId = agentA.id, domains = ['shop.example.com']) {
  const result = await asTenant(tenantId, () =>
    configureWidget({ tenantId, agentId, allowedDomains: domains, actor: { userId: null } }),
  );

  return result.publicKey;
}

beforeAll(async () => {
  const passwordHash = await hashPassword(PASSWORD);

  await runAsSystem('widget fixtures', async () => {
    plan = await prisma.plan.create({
      data: { key: `wgt-plan-${suffix}`, name: 'Widget Plan', currency: 'INR' },
    });
    cleanup.plans.push(plan.id);

    planVersion = await prisma.planVersion.create({
      data: {
        planId: plan.id,
        version: 1,
        isCurrent: true,
        monthlyPriceMinor: 100_000,
        features: { hybrid_search: true, website_widget: true },
      },
    });

    const makeTenant = async (label) => {
      const tenant = await prisma.tenant.create({
        data: {
          slug: `wgt-${label}-${suffix}`,
          name: `Widget ${label}`,
          status: 'ACTIVE',
          contactEmail: `wgt-${label}-${suffix}@test.dev`,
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
          email: `wgt-${label}-owner-${suffix}@test.dev`,
          passwordHash,
          firstName: 'Widget',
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
        email: `wgt-a-editor-${suffix}@test.dev`,
        passwordHash,
        firstName: 'Widget',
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
  await runAsSystem('widget teardown', async () => {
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
  const leftover = llm.script.length;
  llm.script = [];

  await runAsSystem('reset', async () => {
    await prisma.apiKey.deleteMany({ where: { tenantId: { in: cleanup.tenants } } });
    await prisma.integration.deleteMany({ where: { tenantId: { in: cleanup.tenants } } });
    await prisma.conversation.deleteMany({ where: { tenantId: { in: cleanup.tenants } } });
    await prisma.usageRecord.deleteMany({ where: { tenantId: { in: cleanup.tenants } } });
  });

  expect(leftover).toBe(0);
});

// =============================================================================
//  The script (module 25.01)
// =============================================================================

describe('the embed script', () => {
  it('is served to anybody, with a cache header', async () => {
    // It is a public asset, fetched by every visitor to every customer's site.
    const res = await request(app).get('/v1/widget/widget.js');

    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toMatch(/javascript/);
    expect(res.headers['cache-control']).toMatch(/max-age=3600/);
    expect(res.headers['access-control-allow-origin']).toBe('*');
    expect(res.text).toContain('AgentWidget');
  });

  it('stays small', async () => {
    // Loaded before a customer's own content on every page. The budget is what
    // keeps "no dependencies" an actual rule rather than a preference.
    const res = await request(app).get('/v1/widget/widget.js');
    expect(res.text.length).toBeLessThan(20_000);
  });

  it('answers a preflight', async () => {
    const res = await request(app).options('/v1/widget/chat').set('Origin', SITE);
    expect(res.status).toBe(204);
  });
});

// =============================================================================
//  The domain lock (module 25.03)
// =============================================================================

describe('the domain lock', () => {
  it('serves the configuration to a registered site', async () => {
    const key = await setUpWidget();

    const res = await fromSite(SITE).get(`/v1/widget/config?key=${key}`);

    expect(res.status).toBe(200);
    expect(res.body.data.agentName).toBe('Support a');
    expect(res.body.data.appearance.title).toBeTruthy();
    /*
     * Nothing about the workspace. A page that embeds this should learn nothing
     * it could not already see.
     */
    expect(JSON.stringify(res.body)).not.toContain(tenantA.id);
    expect(JSON.stringify(res.body)).not.toContain(agentA.id);
  });

  it('refuses a site nobody registered', async () => {
    /*
     * The whole control. The key is public — it is in the page source of the
     * real site — so this is what stops somebody pasting it onto their own page
     * and spending a customer's quota.
     */
    const key = await setUpWidget();

    const res = await fromSite('https://someone-else.example').get(`/v1/widget/config?key=${key}`);

    expect(res.status).toBe(403);
    expect(res.body.error.message).toMatch(/not authorised/i);
  });

  it('refuses a request with no Origin at all', async () => {
    // A public key is only ever used from a browser, and a browser always sends
    // one. Something else is a script.
    const key = await setUpWidget();

    const res = await request(app).get(`/v1/widget/config?key=${key}`);
    expect(res.status).toBe(403);
  });

  it('covers subdomains of a registered domain', async () => {
    const key = await setUpWidget(tenantA.id, agentA.id, ['example.com']);

    for (const origin of ['https://example.com', 'https://www.example.com', 'https://shop.example.com']) {
      expect((await fromSite(origin).get(`/v1/widget/config?key=${key}`)).status).toBe(200);
    }
  });

  it('does not treat a lookalike domain as a subdomain', async () => {
    // `notexample.com` ends with `example.com` as a *string*. It is somebody
    // else's website.
    const key = await setUpWidget(tenantA.id, agentA.id, ['example.com']);

    expect((await fromSite('https://notexample.com').get(`/v1/widget/config?key=${key}`)).status).toBe(
      403,
    );
  });

  it('refuses a key that has been revoked', async () => {
    const key = await setUpWidget();

    const token = await login(ownerA.email);
    await as(token).del('/v1/tenant/widget');

    expect((await fromSite(SITE).get(`/v1/widget/config?key=${key}`)).status).toBe(404);
  });

  it('refuses a key nobody issued', async () => {
    const res = await fromSite(SITE).get('/v1/widget/config?key=pk_web_notarealkeyatall12345678');
    expect(res.status).toBe(404);
  });
});

// =============================================================================
//  Chatting (module 25.04)
// =============================================================================

describe('a visitor asking a question', () => {
  it('gets an answer from the right agent', async () => {
    const key = await setUpWidget();
    llm.script.push('Refunds take thirty days, to the original method [1].');

    const res = await fromSite(SITE)
      .post('/v1/widget/chat')
      .send({ key, question: REFUND_Q, sessionId: 'w-abc123' });

    expect(res.status).toBe(200);
    expect(res.body.data.answer).toContain('thirty days');
    expect(res.body.data.answered).toBe(true);
    expect(res.body.data.citations[0].label).toContain('handbook.md');
  });

  it('is told nothing the customer would not want on their own site', async () => {
    /*
     * The trace, the model, the token counts and the refusal reason are the
     * customer's business — visible to them in their dashboard, not on their
     * website in front of their own customers.
     */
    const key = await setUpWidget();
    llm.script.push('Thirty days [1].');

    const res = await fromSite(SITE).post('/v1/widget/chat').send({ key, question: REFUND_Q });

    expect(res.body.data).not.toHaveProperty('trace');
    expect(res.body.data).not.toHaveProperty('usage');
    expect(res.body.data).not.toHaveProperty('reason');
    expect(res.body.data.citations[0]).not.toHaveProperty('excerpt');
    expect(res.body.data.citations[0]).not.toHaveProperty('chunkId');
  });

  it('keeps one visitor’s messages in one conversation', async () => {
    const key = await setUpWidget();
    llm.script.push('Thirty days [1].', 'Still thirty days [1].');

    await fromSite(SITE).post('/v1/widget/chat').send({ key, question: REFUND_Q, sessionId: 'w-same' });
    await fromSite(SITE).post('/v1/widget/chat').send({ key, question: REFUND_Q, sessionId: 'w-same' });

    const conversations = await runAsSystem('read', () =>
      prisma.conversation.findMany({ where: { tenantId: tenantA.id, channel: 'WEB_WIDGET' } }),
    );

    expect(conversations).toHaveLength(1);
    expect(conversations[0].messageCount).toBe(4);
    // Tied to the key, so a customer can see which surface a conversation came
    // from.
    expect(conversations[0].apiKeyId).toBeTruthy();
  });

  it('keeps two visitors apart', async () => {
    const key = await setUpWidget();
    llm.script.push('Thirty days [1].', 'Thirty days [1].');

    await fromSite(SITE).post('/v1/widget/chat').send({ key, question: REFUND_Q, sessionId: 'w-one' });
    await fromSite(SITE).post('/v1/widget/chat').send({ key, question: REFUND_Q, sessionId: 'w-two' });

    const conversations = await runAsSystem('read', () =>
      prisma.conversation.findMany({ where: { tenantId: tenantA.id, channel: 'WEB_WIDGET' } }),
    );

    expect(conversations).toHaveLength(2);
  });

  it('refuses to answer for an unregistered site', async () => {
    const key = await setUpWidget();

    const res = await fromSite('https://someone-else.example')
      .post('/v1/widget/chat')
      .send({ key, question: REFUND_Q });

    expect(res.status).toBe(403);
    expect(llm.calls).toHaveLength(0);
  });

  it('meters the message', async () => {
    const key = await setUpWidget();
    llm.script.push('Thirty days [1].');

    await fromSite(SITE).post('/v1/widget/chat').send({ key, question: REFUND_Q });

    const usage = await runAsSystem('read usage', () =>
      prisma.usageRecord.findMany({ where: { tenantId: tenantA.id, metric: 'MESSAGES' } }),
    );

    expect(usage).toHaveLength(1);
    expect(usage[0].meta.channel).toBe('widget');
  });

  it('rejects a question that is not one', async () => {
    const key = await setUpWidget();

    expect(
      (await fromSite(SITE).post('/v1/widget/chat').send({ key, question: '   ' })).status,
    ).toBe(422);

    expect(
      (await fromSite(SITE).post('/v1/widget/chat').send({ key, question: 'x'.repeat(3000) })).status,
    ).toBe(422);
  });

  it('rejects a session id that is not one', async () => {
    // It becomes a conversation's `externalId` — indexed, logged, and shown in
    // a transcript list.
    const key = await setUpWidget();

    const res = await fromSite(SITE)
      .post('/v1/widget/chat')
      .send({ key, question: REFUND_Q, sessionId: '../../etc/passwd' });

    expect(res.status).toBe(422);
  });

  it('never reaches another workspace’s agent', async () => {
    const keyA = await setUpWidget(tenantA.id, agentA.id, ['shop.example.com']);
    await setUpWidget(tenantB.id, agentB.id, ['other.example.com']);

    llm.script.push('Thirty days [1].');
    await fromSite(SITE).post('/v1/widget/chat').send({ key: keyA, question: REFUND_Q });

    const conversations = await runAsSystem('read', () =>
      prisma.conversation.findMany({ where: { channel: 'WEB_WIDGET' } }),
    );

    expect(conversations).toHaveLength(1);
    expect(conversations[0].tenantId).toBe(tenantA.id);
    expect(conversations[0].agentId).toBe(agentA.id);
  });
});

// =============================================================================
//  Settings (module 25.06)
// =============================================================================

describe('configuring the widget', () => {
  it('issues a key the customer can read again', async () => {
    /*
     * Unlike every other key in this product. A widget key goes into a script
     * tag on a website; a customer who loses it should not have to re-issue one
     * and re-edit their site, and hashing something designed to be published
     * protects nothing.
     */
    const token = await login(ownerA.email);

    const created = await as(token)
      .put('/v1/tenant/widget')
      .send({ agentId: agentA.id, allowedDomains: ['shop.example.com'] });

    expect(created.status).toBe(200);
    expect(created.body.data.publicKey).toMatch(/^pk_web_/);

    const read = await as(token).get('/v1/tenant/widget');
    expect(read.body.data.publicKey).toBe(created.body.data.publicKey);
  });

  it('will not create a key locked to nothing', async () => {
    // A key with an empty allow-list is a key with no protection at all.
    const token = await login(ownerA.email);

    const res = await as(token)
      .put('/v1/tenant/widget')
      .send({ agentId: agentA.id, allowedDomains: [] });

    expect(res.status).toBe(422);
  });

  it('accepts a pasted URL as a domain', async () => {
    // The two mistakes everybody makes, forgiven rather than rejected.
    const token = await login(ownerA.email);

    const res = await as(token)
      .put('/v1/tenant/widget')
      .send({ agentId: agentA.id, allowedDomains: ['https://shop.example.com/', 'WWW.Example.COM'] });

    expect(res.status).toBe(200);
    expect(res.body.data.allowedDomains).toEqual(['shop.example.com', 'www.example.com']);
  });

  it('keeps the key when only the appearance changes', async () => {
    /*
     * Forcing a customer to re-edit their website to change a colour would be
     * absurd.
     */
    const token = await login(ownerA.email);

    const first = await as(token)
      .put('/v1/tenant/widget')
      .send({ agentId: agentA.id, allowedDomains: ['shop.example.com'] });

    const second = await as(token)
      .put('/v1/tenant/widget')
      .send({
        agentId: agentA.id,
        allowedDomains: ['shop.example.com'],
        appearance: { primaryColor: '#16a34a', title: 'Northwind' },
      });

    expect(second.body.data.publicKey).toBe(first.body.data.publicKey);
    expect(second.body.data.appearance.primaryColor).toBe('#16a34a');
  });

  it('re-issues the key when the domains change', async () => {
    /*
     * Changing where a key may be used is exactly the change somebody makes
     * after a key has been misused, so the old one has to stop working.
     */
    const token = await login(ownerA.email);

    const first = await as(token)
      .put('/v1/tenant/widget')
      .send({ agentId: agentA.id, allowedDomains: ['shop.example.com'] });

    const second = await as(token)
      .put('/v1/tenant/widget')
      .send({ agentId: agentA.id, allowedDomains: ['newshop.example.com'] });

    expect(second.body.data.publicKey).not.toBe(first.body.data.publicKey);

    // And the old one no longer works anywhere.
    expect(
      (await fromSite(SITE).get(`/v1/widget/config?key=${first.body.data.publicKey}`)).status,
    ).toBe(404);
  });

  it('refuses a colour that is not a colour', async () => {
    /*
     * It is interpolated straight into the widget's stylesheet, so anything
     * that is not a colour is a way to write CSS onto a customer's own page.
     */
    const token = await login(ownerA.email);

    const res = await as(token).put('/v1/tenant/widget').send({
      agentId: agentA.id,
      allowedDomains: ['shop.example.com'],
      appearance: { primaryColor: 'red; } body { display: none } .x {' },
    });

    expect(res.status).toBe(422);
  });

  it('says whether the snippet has ever run', async () => {
    /*
     * A customer who has pasted it incorrectly otherwise cannot tell the
     * difference between "not installed" and "nobody has asked anything".
     */
    const key = await setUpWidget();

    const before = await asTenant(tenantA.id, () => widgetSettings(tenantA.id));
    expect(before.installed).toBe(false);

    llm.script.push('Thirty days [1].');
    await fromSite(SITE).post('/v1/widget/chat').send({ key, question: REFUND_Q });

    const after = await asTenant(tenantA.id, () => widgetSettings(tenantA.id));
    expect(after.installed).toBe(true);
  });

  it('says plainly when nothing is set up', async () => {
    const token = await login(ownerA.email);
    const res = await as(token).get('/v1/tenant/widget');

    expect(res.body.data.configured).toBe(false);
    // Still returns the defaults, so the form opens with something sensible.
    expect(res.body.data.appearance.primaryColor).toMatch(/^#/);
  });

  it('is Owner-only to change and open to read', async () => {
    const editor = await login(editorA.email);

    expect((await as(editor).get('/v1/tenant/widget')).status).toBe(200);
    expect(
      (await as(editor)
        .put('/v1/tenant/widget')
        .send({ agentId: agentA.id, allowedDomains: ['shop.example.com'] })).status,
    ).toBe(403);
  });

  it('will not point the widget at another workspace’s agent', async () => {
    const token = await login(ownerA.email);

    const res = await as(token)
      .put('/v1/tenant/widget')
      .send({ agentId: agentB.id, allowedDomains: ['shop.example.com'] });

    expect(res.status).toBe(404);
  });

  it('needs authentication', async () => {
    expect((await request(app).get('/v1/tenant/widget')).status).toBe(401);
  });
});
