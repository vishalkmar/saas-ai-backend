/* eslint-disable require-atomic-updates -- the fixtures are filled in once, in order, in beforeAll; nothing runs concurrently with them. */
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { hashPassword } from '../../src/lib/crypto.js';
import { prisma } from '../../src/lib/prisma.js';
import { runWithContext } from '../../src/lib/request-context.js';
import { runAsSystem } from '../../src/lib/tenant-scope.js';
import { routeTable } from '../helpers/route-table.js';

/**
 * Phase 30, module 30.08 — a penetration sweep of every tenant-facing route.
 *
 * `tenant-isolation.test.js` proves the data layer refuses cross-tenant
 * queries. This proves it from the outside, the way an attacker would try:
 * tenant B, fully authenticated as its Owner (and with its own API key), calls
 * **every** route that takes an id — read off the live router — with the real
 * ids of tenant A's records, using a body that passes validation so the request
 * reaches the ownership check rather than bouncing off a 422.
 *
 * The rules:
 *
 * 1. No such request may succeed (no 2xx).
 * 2. Afterwards, every one of A's records is still there and unchanged.
 * 3. A route with an id this file does not know how to fill fails the test —
 *    so a module added later cannot quietly sit outside the sweep.
 */

const { createApp } = await import('../../src/app.js');
const { issueApiKey } = await import('../../src/services/api-key.service.js');

const app = createApp();
const suffix = String(Date.now()).slice(-9);
const PASSWORD = 'correct-horse-battery-staple';

const cleanup = { tenants: [], plans: [] };
const A = {};
const B = {};

/** What to put in each `:param`, by the path segment in front of it. */
function idFor(path, param) {
  if (param === 'version') return '1';
  if (param === 'token') return null;
  if (path.startsWith('/v1/calling/calls') || path.startsWith('/v1/voice/agent/calls')) return A.phoneCallId;

  const segment = path
    .split('/')
    .filter(Boolean)
    .at(path.split('/').filter(Boolean).indexOf(`:${param}`) - 1);
  return {
    sessions: A.sessionId,
    'api-keys': A.apiKeyId,
    invoices: A.invoiceId,
    team: A.editorId,
    uploads: A.dataSourceId,
    'data-sources': A.dataSourceId,
    'knowledge-databases': A.knowledgeDatabaseId,
    checkout: A.checkoutId,
    alarms: A.alarmId,
    'add-ons': A.tenantAddOnId,
    requests: A.quotaRequestId,
    documents: A.dataSourceId,
    agents: A.agentId,
    'ai-agents': A.agentId,
    integrations: A.integrationId,
    drafts: A.messageId,
    messages: A.messageId,
    calls: A.conversationId,
    conversations: A.conversationId,
    'ingestion-jobs': A.jobId,
    webhooks: A.webhookId,
    reports: A.reportId,
    tickets: A.ticketId,
    bots: A.botId,
    test: A.botSessionId,
    media: A.messageId,
    answers: A.trainedAnswerId,
    'live-apis': A.liveApiId,
    roles: A.roleId,
    syncs: A.syncId,
    campaigns: A.campaignId,
    tests: A.testCallId,
    'do-not-call': A.doNotCallId,
  }[segment];
}

/** A body each route accepts, so the request gets past validation. */
/** A query each GET route needs to get past validation. */
const QUERIES = {
  'GET /v1/knowledge-databases/:id/rows': { table: 'public.customers' },
};

const BODIES = {
  'POST /v1/knowledge-databases/agents/:agentId': { engine: 'postgres', host: 'db.example.com', database: 'shop', username: 'reader', password: 'x' },
  'POST /v1/knowledge-databases/agents/:agentId/test': { engine: 'postgres', host: 'db.example.com', database: 'shop' },
  'PATCH /v1/knowledge-databases/:id': { name: 'Taken over' },
  'PATCH /v1/tenant/usage/alarms/:id': { threshold: 1 },
  'POST /v1/calling/campaigns/:id/contacts': { contacts: [{ phone: '+919876500003' }] },
  'PATCH /v1/calling/campaigns/:id': { name: 'Taken over' },
  'POST /v1/calling/campaigns/:id/status': { status: 'PAUSED' },
  'PATCH /v1/calling/calls/:id': { outcome: 'CONVERTED' },
  'POST /v1/calling/tests/:id/say': { text: 'hello' },
  'POST /v1/data-sync/agents/:agentId/syncs': { kind: 'URL', name: 'Hijack', url: 'https://example.com/feed' },
  'POST /v1/data-sync/agents/:agentId/preview': { kind: 'URL', url: 'https://example.com/feed' },
  'PATCH /v1/data-sync/syncs/:id': { status: 'PAUSED' },
  'POST /v1/data-sync/syncs/:id/run': {},
  'POST /v1/data-sync/agents/:agentId/key': {},
  'PATCH /v1/tenant/team/:id/role': { role: 'DEVELOPER' },
  'PUT /v1/tenant/team/:id/permissions': { allow: [], deny: ['inbox:read'] },
  'PUT /v1/tenant/agents/:id/prompt/draft': { personaName: 'Hijacked' },
  'POST /v1/tenant/agents/:id/prompt/preview': { question: 'hi', run: false },
  'POST /v1/tenant/voice/calls/:id/consent': { consented: true },
  'POST /v1/tenant/messages/:id/feedback': { feedback: 'NEGATIVE' },
  'POST /v1/tenant/conversations/:id/rating': { rating: 1 },
  'PATCH /v1/tenant/data-sources/:id/refresh': { refreshInterval: 'daily' },
  'PATCH /v1/tenant/data-sources/:id/transcript': { text: 'Replaced by another tenant.' },
  'POST /v1/tenant/email/drafts/:id/send': {},
  'PATCH /v1/webhooks/:id': { isActive: false },
  'POST /v1/tickets/:id/reply': { body: 'Written by another tenant.' },
  'PATCH /v1/ai-agents/:id': { name: 'Hijacked' },
  'POST /v1/ai-agents/:id/keys': { type: 'LIVE' },
  'PATCH /v1/bots/:id': { name: 'Hijacked' },
  'PATCH /v1/tenant/roles/:id': { name: 'Hijacked' },
  'PUT /v1/bots/:id/flow': {
    flow: { nodes: [{ id: 'start', type: 'start', position: { x: 0, y: 0 } }], edges: [] },
  },
  'POST /v1/bots/:id/test': { text: 'hi' },
  'POST /v1/bots/:id/test/:sessionId': { text: 'hi' },
  'PATCH /v1/inbox/conversations/:id': { pinned: true, spam: true },
  'PATCH /v1/inbox/conversations/:id/contact': { name: 'Hijacked' },
  'POST /v1/inbox/conversations/:id/messages': { text: 'Written by another tenant.' },
  'POST /v1/inbox/conversations/:id/notes': { body: 'Written by another tenant.' },
  'POST /v1/training/agents/:agentId/answers': { question: 'Injected?', answer: 'By another tenant.' },
  'POST /v1/training/agents/:agentId/answers/bulk': { text: 'Q: Injected? | A: By another tenant.' },
  'POST /v1/training/agents/:agentId/answers/status': { allDrafts: true, status: 'PUBLISHED' },
  'POST /v1/training/agents/:agentId/answers/test': { question: 'Secret?' },
  'PATCH /v1/training/agents/:agentId/answers/:id': { answer: 'Hijacked' },
  'POST /v1/training/agents/:agentId/live-apis': {
    name: 'Injected',
    description: 'Added by another workspace.',
    url: 'https://example.com/x',
  },
  'PATCH /v1/training/agents/:agentId/live-apis/:id': { enabled: true },
  'POST /v1/training/agents/:agentId/live-apis/:id/test': { values: {} },
};

/** Raw-body routes. */
const RAW = new Set([
  'POST /v1/tenant/uploads/:id/content',
  'POST /v1/tenant/voice/calls/:id/utterance',
  'POST /v1/training/agents/:agentId/answers/import',
]);

/** Routes whose path parameter is not a tenant record. */
const NOT_TENANT_SCOPED = new Set([
  // Phase 41: the public website's legal pages; the same for every visitor.
  'GET /v1/public/site/legal/:slug',
  // The signing token is the credential for a prospect who has no account.
  'GET /v1/contracts/sign/:token',
  'POST /v1/contracts/sign/:token',
  // Telegram's bot id: the integration is found from it, and the secret header proves the caller.
  'POST /v1/webhooks/telegram/:botId',
]);

async function snapshot() {
  return runAsSystem('snapshot tenant A', async () => ({
    agent: await prisma.agent.findUnique({ where: { id: A.agentId } }),
    dataSource: await prisma.dataSource.findUnique({ where: { id: A.dataSourceId } }),
    conversation: await prisma.conversation.findUnique({ where: { id: A.conversationId } }),
    message: await prisma.message.findUnique({ where: { id: A.messageId } }),
    integration: await prisma.integration.findUnique({ where: { id: A.integrationId } }),
    webhook: await prisma.webhookEndpoint.findUnique({ where: { id: A.webhookId } }),
    report: await prisma.report.findUnique({ where: { id: A.reportId } }),
    editor: await prisma.tenantUser.findUnique({ where: { id: A.editorId } }),
    apiKey: await prisma.apiKey.findUnique({ where: { id: A.apiKeyId } }),
    session: await prisma.session.findUnique({ where: { id: A.sessionId } }),
    invoice: await prisma.invoice.findUnique({ where: { id: A.invoiceId } }),
    job: await prisma.ingestionJob.findUnique({ where: { id: A.jobId } }),
    ticket: await prisma.supportTicket.findUnique({ where: { id: A.ticketId }, include: { messages: true } }),
    bot: await prisma.bot.findUnique({ where: { id: A.botId }, include: { sessions: true } }),
    trainedAnswers: await prisma.trainedAnswer.findMany({
      where: { tenantId: A.tenantId },
      orderBy: { id: 'asc' },
    }),
    liveApis: await prisma.liveApi.findMany({ where: { tenantId: A.tenantId }, orderBy: { id: 'asc' } }),
    role: await prisma.role.findUnique({ where: { id: A.roleId } }),
    sync: await prisma.dataSync.findUnique({ where: { id: A.syncId } }),
    knowledgeDatabase: await prisma.knowledgeDatabase.findUnique({ where: { id: A.knowledgeDatabaseId } }),
    checkout: await prisma.checkoutSession.findUnique({ where: { id: A.checkoutId } }),
    alarm: await prisma.alarm.findUnique({ where: { id: A.alarmId } }),
    tenantAddOn: await prisma.tenantAddOn.findUnique({ where: { id: A.tenantAddOnId } }),
    quotaRequest: await prisma.quotaRequest.findUnique({ where: { id: A.quotaRequestId } }),
    calling: await prisma.callingAgent.findUnique({ where: { tenantId: A.tenantId }, include: { campaigns: true, calls: { orderBy: { id: 'asc' } } } }),
    doNotCall: await prisma.doNotCall.findMany({ where: { tenantId: A.tenantId } }),
  }));
}

beforeAll(async () => {
  const passwordHash = await hashPassword(PASSWORD);

  await runAsSystem('isolation fixtures', async () => {
    const plan = await prisma.plan.create({ data: { key: `iso-${suffix}`, name: 'Iso', currency: 'INR' } });
    cleanup.plans.push(plan.id);
    // Every feature on, so no request is stopped by a plan check before it
    // reaches the ownership check this test is about.
    const features = Object.fromEntries(
      [
        'website_widget',
        'whatsapp',
        'email_channel',
        'voice_calls',
        'api_access',
        'custom_database',
        'hybrid_search',
        'reports_pdf',
        'reports_excel',
        'reports_ppt',
        'custom_branding',
        'priority_model',
      ].map((k) => [k, true]),
    );
    const version = await prisma.planVersion.create({
      data: { planId: plan.id, version: 1, isCurrent: true, monthlyPriceMinor: 100_000, features },
    });

    for (const [key, side] of [
      ['a', A],
      ['b', B],
    ]) {
      const tenant = await prisma.tenant.create({
        data: {
          slug: `iso-${key}-${suffix}`,
          name: `Iso ${key}`,
          status: 'ACTIVE',
          contactEmail: `iso-${key}-${suffix}@test.dev`,
        },
      });
      cleanup.tenants.push(tenant.id);
      side.tenantId = tenant.id;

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

      side.ownerEmail = `iso-${key}-owner-${suffix}@test.dev`;
      await prisma.tenantUser.create({
        data: {
          tenantId: tenant.id,
          email: side.ownerEmail,
          passwordHash,
          firstName: 'O',
          lastName: key,
          role: 'OWNER',
          status: 'ACTIVE',
        },
      });
    }

    const agent = await prisma.agent.create({ data: { tenantId: A.tenantId, name: 'A agent', slug: 'a' } });
    A.agentId = agent.id;

    A.editorId = (
      await prisma.tenantUser.create({
        data: {
          tenantId: A.tenantId,
          email: `iso-a-editor-${suffix}@test.dev`,
          passwordHash,
          firstName: 'E',
          lastName: 'A',
          role: 'EDITOR',
          status: 'ACTIVE',
        },
      })
    ).id;

    A.dataSourceId = (
      await prisma.dataSource.create({
        data: {
          tenantId: A.tenantId,
          agentId: agent.id,
          type: 'AUDIO',
          name: 'a.mp3',
          status: 'INDEXED',
          metadata: { transcript: 'original' },
        },
      })
    ).id;

    A.jobId = (
      await prisma.ingestionJob.create({
        data: { tenantId: A.tenantId, agentId: agent.id, dataSourceId: A.dataSourceId, status: 'FAILED' },
      })
    ).id;

    const conversation = await prisma.conversation.create({
      data: { tenantId: A.tenantId, agentId: agent.id, channel: 'EMAIL', messageCount: 1 },
    });
    A.conversationId = conversation.id;
    A.messageId = (
      await prisma.message.create({
        data: {
          tenantId: A.tenantId,
          conversationId: conversation.id,
          role: 'ASSISTANT',
          content: 'A secret answer',
          meta: { draft: true },
        },
      })
    ).id;

    A.integrationId = (
      await prisma.integration.create({
        data: {
          tenantId: A.tenantId,
          agentId: agent.id,
          type: 'EMAIL',
          name: 'A mailbox',
          status: 'CONNECTED',
        },
      })
    ).id;

    A.webhookId = (
      await prisma.webhookEndpoint.create({
        data: {
          tenantId: A.tenantId,
          url: 'https://a.example.com/hook',
          secret: 'whsec_a',
          events: ['report.completed'],
        },
      })
    ).id;

    A.reportId = (
      await prisma.report.create({
        data: {
          tenantId: A.tenantId,
          title: 'A report',
          query: 'q',
          format: 'PDF',
          status: 'COMPLETED',
          fileKey: 'reports/a.pdf',
        },
      })
    ).id;

    A.ticketId = (
      await prisma.supportTicket.create({
        data: {
          tenantId: A.tenantId,
          number: `ISO-T-${suffix}`,
          subject: 'A private ticket',
          description: 'Only A should see this.',
        },
      })
    ).id;

    // Phase 38 — a bot, and a run of it in the editor's test chat.
    A.botId = (
      await prisma.bot.create({
        data: {
          tenantId: A.tenantId,
          name: 'A private bot',
          channelType: 'WHATSAPP',
          triggers: ['secret'],
          draftFlow: {
            nodes: [{ id: 'start', type: 'start', position: { x: 0, y: 0 }, data: {} }],
            edges: [],
          },
        },
      })
    ).id;
    A.botSessionId = (
      await prisma.botSession.create({
        data: {
          tenantId: A.tenantId,
          botId: A.botId,
          channel: 'PLAYGROUND',
          contactId: 'test:a',
          waitingNodeId: 'x',
        },
      })
    ).id;

    A.trainedAnswerId = (
      await prisma.trainedAnswer.create({
        data: {
          tenantId: A.tenantId,
          agentId: A.agentId,
          question: 'Secret price?',
          answer: 'Rs 1',
          status: 'DRAFT',
        },
      })
    ).id;

    A.liveApiId = (
      await prisma.liveApi.create({
        data: {
          tenantId: A.tenantId,
          agentId: A.agentId,
          name: 'Orders',
          description: 'Order status by order number.',
          url: 'https://example.com/orders/{{order_id}}',
          params: [{ name: 'order_id', required: true }],
        },
      })
    ).id;

    // 2026-12-21: tenant A's calling agent, a campaign, a call, a test and a blocked number.
    const brain = await prisma.agent.create({
      data: { tenantId: A.tenantId, name: 'A calls', slug: `a-calls-${suffix}`, purpose: 'CALLING' },
    });
    const caller = await prisma.callingAgent.create({
      data: { tenantId: A.tenantId, agentId: brain.id, name: 'Asha', companyName: 'A Co', voice: 'Polly.Kajal-Neural' },
    });
    A.campaignId = (await prisma.callCampaign.create({ data: { tenantId: A.tenantId, callingAgentId: caller.id, name: 'A leads' } })).id;
    const callBase = { tenantId: A.tenantId, callingAgentId: caller.id, phone: '+919876500001' };
    A.phoneCallId = (await prisma.phoneCall.create({ data: { ...callBase, status: 'QUEUED', campaignId: A.campaignId } })).id;
    A.testCallId = (await prisma.phoneCall.create({ data: { ...callBase, status: 'IN_PROGRESS', direction: 'TEST' } })).id;
    A.doNotCallId = (await prisma.doNotCall.create({ data: { tenantId: A.tenantId, phone: '+919876500002' } })).id;

    // 2026-12-22: a database tenant A's agent learns from.
    A.knowledgeDatabaseId = (
      await prisma.knowledgeDatabase.create({
        data: {
          tenantId: A.tenantId,
          agentId: A.agentId,
          name: 'A shop',
          engine: 'postgres',
          host: 'db.a.example.com',
          database: 'shop',
          username: 'reader',
          tables: [{ schema: 'public', name: 'customers', kind: 'table', columns: [], rowCount: 1, enabled: true }],
        },
      })
    ).id;

    // 2026-12-11: a data sync of tenant A's agent.
    A.syncId = (
      await prisma.dataSync.create({
        data: {
          tenantId: A.tenantId,
          agentId: A.agentId,
          kind: 'URL',
          name: 'A products',
          config: { url: 'https://example.com/products', idField: 'id' },
        },
      })
    ).id;

    // Phase 40.6: a workspace's own role.
    A.roleId = (
      await prisma.role.create({
        data: { side: 'TENANT', tenantId: A.tenantId, key: `iso_role_${suffix}`, name: 'Iso role' },
      })
    ).id;

    A.invoiceId = (
      await prisma.invoice.create({
        data: {
          tenantId: A.tenantId,
          number: `ISO-${suffix}`,
          status: 'OPEN',
          totalMinor: 1000,
          subtotalMinor: 1000,
        },
      })
    ).id;

    // 2026-12-24 (Phase 48.16): a request tenant A made.
    A.quotaRequestId = (
      await prisma.quotaRequest.create({ data: { tenantId: A.tenantId, key: 'bots', currentValue: 1n, requestedValue: 5n, reason: 'More bots for A' } })
    ).id;

    // 2026-12-24 (Phase 48.15): an add-on tenant A owns.
    const addOn = await prisma.addOn.create({ data: { key: `iso-addon-${suffix}`, name: 'Iso add-on', limitKey: 'storage_bytes', amount: 1n, priceMinor: 100 } });
    cleanup.addOns = [addOn.id];
    A.tenantAddOnId = (await prisma.tenantAddOn.create({ data: { tenantId: A.tenantId, addOnId: addOn.id } })).id;

    // 2026-12-24 (Phase 48.14): an alarm tenant A set.
    A.alarmId = (
      await prisma.alarm.create({
        data: { tenantId: A.tenantId, name: 'A budget', source: 'budget', window: 'PERIOD', threshold: 100_000 },
      })
    ).id;

    // 2026-12-24 (Phase 48.8): a checkout tenant A opened.
    A.checkoutId = (
      await prisma.checkoutSession.create({
        data: {
          tenantId: A.tenantId,
          kind: 'upgrade',
          planId: plan.id,
          planVersionId: version.id,
          billingCycle: 'MONTHLY',
          priceMinor: 100_000,
          amountMinor: 1000,
          invoiceId: A.invoiceId,
          expiresAt: new Date(Date.now() + 30 * 60_000),
        },
      })
    ).id;
  });

  const issue = (tenantId, name) =>
    runWithContext({ tenantId, requestId: 'fixture' }, () =>
      issueApiKey({ tenantId, name, type: 'LIVE', scopes: ['chat', 'read', 'train'] }),
    );
  A.apiKeyId = (await issue(A.tenantId, 'A key')).id;
  const bKey = await issue(B.tenantId, 'B key');
  B.apiKey = bKey.key;

  // A real session for A, so B can try to revoke it.
  const loginA = await request(app).post('/v1/auth/login').send({ email: A.ownerEmail, password: PASSWORD });
  expect(loginA.status).toBe(200);
  A.sessionId = (
    await runAsSystem('find A session', () =>
      prisma.session.findFirst({
        where: { revokedAt: null },
        orderBy: { createdAt: 'desc' },
        select: { id: true },
      }),
    )
  ).id;

  const loginB = await request(app).post('/v1/auth/login').send({ email: B.ownerEmail, password: PASSWORD });
  expect(loginB.status).toBe(200);
  B.token = loginB.body.accessToken;
}, 120_000);

afterAll(async () => {
  await runAsSystem('isolation teardown', async () => {
    await prisma.tenant.deleteMany({ where: { id: { in: cleanup.tenants } } });
    await prisma.planVersion.deleteMany({ where: { planId: { in: cleanup.plans } } });
    await prisma.addOn.deleteMany({ where: { id: { in: cleanup.addOns ?? [] } } });
    await prisma.plan.deleteMany({ where: { id: { in: cleanup.plans } } });
  });
}, 120_000);

// =============================================================================

describe('tenant B attacking tenant A’s records over HTTP', () => {
  const routes = routeTable(app).filter((r) => r.path.includes(':') && !r.path.startsWith('/v1/admin'));

  it('covers every parameterised tenant-facing route', () => {
    expect(routes.length).toBeGreaterThan(40);

    const unmapped = routes
      .filter((r) => !NOT_TENANT_SCOPED.has(`${r.method} ${r.path}`))
      .filter((r) => [...r.path.matchAll(/:(\w+)/g)].some(([, param]) => !idFor(r.path, param)))
      .map((r) => `${r.method} ${r.path}`);

    expect(unmapped, 'teach idFor() which of tenant A’s records this route takes').toEqual([]);
  });

  it('gets nothing back from any of them, and changes nothing', async () => {
    const before = await snapshot();
    const breaches = [];

    for (const route of routes) {
      const key = `${route.method} ${route.path}`;
      if (NOT_TENANT_SCOPED.has(key)) continue;

      const path = route.path.replace(/:(\w+)/g, (_, param) => idFor(route.path, param));
      const usesApiKey = route.path.startsWith('/v1/conversations') || route.path.startsWith('/v1/documents');

      const agent = request(app);
      const call = agent[route.method.toLowerCase()].bind(agent);
      let req = call(path).set('Authorization', `Bearer ${usesApiKey ? B.apiKey : B.token}`);

      if (RAW.has(key)) {
        req = req.set('content-type', 'application/octet-stream').send(Buffer.from('payload'));
      } else if (['POST', 'PUT', 'PATCH'].includes(route.method)) req = req.send(BODIES[key] ?? {});
      if (QUERIES[key]) req = req.query(QUERIES[key]);

      const res = await req;
      if (res.status >= 200 && res.status < 300) breaches.push(`${key} → ${res.status}`);
      // A 422 would mean the body never reached the ownership check, so the
      // route would not really have been tested.
      if (res.status === 422) breaches.push(`${key} → 422 (fix its entry in BODIES)`);
    }

    expect(breaches).toEqual([]);
    expect(await snapshot()).toEqual(before);
  }, 120_000);
});
