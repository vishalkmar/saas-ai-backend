import request from 'supertest';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import { costOf } from '../../src/config/cost-model.js';
import { hashPassword } from '../../src/lib/crypto.js';
import { meter, withMeteringTenant } from '../../src/lib/metering.js';
import { prisma } from '../../src/lib/prisma.js';
import { runWithContext } from '../../src/lib/request-context.js';
import { runAsSystem } from '../../src/lib/tenant-scope.js';
import { versionData } from '../helpers/plan-version.js';

/**
 * Phase 29 — metering, rollups, quota warnings, enforcement and margin.
 *
 * Against a real database. The clock is fixed (`NOW`) and passed explicitly,
 * so a run at 00:30 UTC tests the same days as one at noon.
 *
 * The rollup tests are the heart of it (module 29.08): raw records are written
 * by hand with known quantities, models and timestamps, and every rollup row is
 * checked against a number worked out independently with `costOf`.
 */

/** The agent graph is not what is under test; enforcement happens before it. */
vi.mock('../../src/services/agent-graph.service.js', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    answerQuestion: vi.fn(async () => ({
      answer: 'Hello.',
      answered: true,
      citations: [],
      trace: {},
      usage: { model: 'm', tokensIn: 1, tokensOut: 1 },
      latencyMs: 1,
    })),
  };
});

const { createApp } = await import('../../src/app.js');
const { assertMessageAllowance } = await import('../../src/services/usage.service.js');
const { ask } = await import('../../src/services/conversation.service.js');
const { runMarginChecks, runQuotaChecks, runUsageRollup } =
  await import('../../src/services/usage-rollup.service.js');
const { getPlatformUsage, getTenantUsage } = await import('../../src/services/usage-monitor.service.js');
const { getMargin } = await import('../../src/services/revenue.service.js');

const app = createApp();
const suffix = String(Date.now()).slice(-9);
const PASSWORD = 'correct-horse-battery-staple';

const NOW = new Date('2026-11-15T12:00:00Z');
const YESTERDAY = new Date('2026-11-14T00:00:00Z');
const at = (iso) => new Date(iso);

const MODEL_A = 'nvidia/nemotron-3.5-lightning-30b-a3b';
const MODEL_B = 'mistralai/mistral-large-4-1t-a52b';

const cleanup = { tenants: [], plans: [], staff: [] };
const tokens = {};
let tenantA;
let tenantB;
let agentA;
let ownerA;

async function makeTenant(key, { messageQuota, overagePer1k = 0, amountMinor = 100_000 }) {
  return runAsSystem('usage fixtures', async () => {
    const plan = await prisma.plan.create({
      data: { key: `usage-${key}-${suffix}`, name: `Usage ${key}`, currency: 'INR' },
    });
    cleanup.plans.push(plan.id);

    const version = await prisma.planVersion.create({
      data: versionData({
        planId: plan.id,
        version: 1,
        isCurrent: true,
        monthlyPriceMinor: amountMinor,
        monthlyMessageQuota: messageQuota,
        overagePer1kMessagesMinor: overagePer1k,
        monthlyReportQuota: 5,
        storageMbQuota: 100,
        features: {},
      }), include: { limits: true },
    });

    const tenant = await prisma.tenant.create({
      data: {
        slug: `usage-${key}-${suffix}`,
        name: `Usage ${key}`,
        status: 'ACTIVE',
        contactEmail: `u-${key}-${suffix}@test.dev`,
      },
    });
    cleanup.tenants.push(tenant.id);

    await prisma.subscription.create({
      data: {
        tenantId: tenant.id,
        planId: plan.id,
        planVersionId: version.id,
        status: 'ACTIVE',
        amountMinor,
        currentPeriodStart: at('2026-11-01T00:00:00Z'),
        currentPeriodEnd: at('2026-12-01T00:00:00Z'),
      },
    });

    return tenant;
  });
}

const usage = (tenantId, metric, quantity, occurredAt, model = null) => ({
  tenantId,
  metric,
  quantity,
  unit: 'x',
  model,
  occurredAt,
  periodDate: at('2026-11-01T00:00:00Z'),
});

async function writeUsage(rows) {
  await runAsSystem('write usage', () => prisma.usageRecord.createMany({ data: rows }));
}

async function rollupsFor(tenantId) {
  const rows = await runAsSystem('read rollups', () =>
    prisma.usageRollup.findMany({ where: { tenantId }, orderBy: [{ periodDate: 'asc' }, { metric: 'asc' }] }),
  );
  return rows.map((r) => ({
    day: r.periodDate.toISOString().slice(0, 10),
    metric: r.metric,
    quantity: r.quantity,
    costMinor: r.costMinor,
  }));
}

async function events(type, tenantId) {
  return runAsSystem('read events', () => prisma.notificationEvent.findMany({ where: { type, tenantId } }));
}

beforeAll(async () => {
  const passwordHash = await hashPassword(PASSWORD);

  tenantA = await makeTenant('a', { messageQuota: 10 });
  tenantB = await makeTenant('b', { messageQuota: 10, overagePer1k: 5000 });

  await runAsSystem('usage people', async () => {
    agentA = await prisma.agent.create({ data: { tenantId: tenantA.id, name: 'Agent A', slug: 'a' } });
    ownerA = await prisma.tenantUser.create({
      data: {
        tenantId: tenantA.id,
        email: `u-a-owner-${suffix}@test.dev`,
        passwordHash,
        firstName: 'O',
        lastName: 'A',
        role: 'OWNER',
        status: 'ACTIVE',
      },
    });
    for (const role of ['FINANCE_ADMIN', 'SALES']) {
      const staff = await prisma.adminStaff.create({
        data: {
          email: `u-${role.toLowerCase()}-${suffix}@test.dev`,
          passwordHash,
          firstName: 'S',
          lastName: role,
          role,
          status: 'ACTIVE',
        },
      });
      cleanup.staff.push(staff.id);
    }
  });

  tokens.owner = (
    await request(app).post('/v1/auth/login').send({ email: ownerA.email, password: PASSWORD })
  ).body.accessToken;
  for (const role of ['finance_admin', 'sales']) {
    tokens[role] = (
      await request(app)
        .post('/v1/auth/admin/login')
        .send({ email: `u-${role}-${suffix}@test.dev`, password: PASSWORD })
    ).body.accessToken;
  }
}, 120_000);

afterEach(async () => {
  vi.useRealTimers();
  await runAsSystem('reset usage', async () => {
    await prisma.usageRecord.deleteMany({ where: { tenantId: { in: cleanup.tenants } } });
    await prisma.usageRollup.deleteMany({ where: { tenantId: { in: cleanup.tenants } } });
    await prisma.notificationEvent.deleteMany({ where: { tenantId: { in: cleanup.tenants } } });
    await prisma.dataSource.deleteMany({ where: { tenantId: { in: cleanup.tenants } } });
    await prisma.storageObject.deleteMany({ where: { tenantId: { in: cleanup.tenants } } });
    await prisma.conversation.deleteMany({ where: { tenantId: { in: cleanup.tenants } } });
  });
});

afterAll(async () => {
  await runAsSystem('usage teardown', async () => {
    await prisma.tenant.deleteMany({ where: { id: { in: cleanup.tenants } } });
    await prisma.planVersion.deleteMany({ where: { planId: { in: cleanup.plans } } });
    await prisma.plan.deleteMany({ where: { id: { in: cleanup.plans } } });
    await prisma.adminStaff.deleteMany({ where: { id: { in: cleanup.staff } } });
  });
}, 120_000);

// =============================================================================

describe('metering model calls (29.01)', () => {
  it('records tokens in and out, with the model, for the tenant in context', async () => {
    await runWithContext({ tenantId: tenantA.id, requestId: 't' }, () =>
      meter({ kind: 'llm', model: MODEL_A, tokensIn: 120, tokensOut: 30 }),
    );

    const rows = await runAsSystem('read', () =>
      prisma.usageRecord.findMany({ where: { tenantId: tenantA.id }, orderBy: { metric: 'asc' } }),
    );
    expect(rows.map((r) => [r.metric, r.quantity, r.model, r.unit])).toEqual([
      ['TOKENS_IN', 120, MODEL_A, 'tokens'],
      ['TOKENS_OUT', 30, MODEL_A, 'tokens'],
    ]);
  });

  it('attributes background work through withMeteringTenant, and skips calls with no tenant', async () => {
    await withMeteringTenant(tenantB.id, () => meter({ kind: 'embedding', model: 'e', tokens: 900 }));
    await meter({ kind: 'llm', model: MODEL_A, tokensIn: 5, tokensOut: 5 });

    const rows = await runAsSystem('read', () =>
      prisma.usageRecord.findMany({ where: { tenantId: { in: [tenantA.id, tenantB.id] } } }),
    );
    expect(rows.map((r) => [r.tenantId, r.metric, r.quantity])).toEqual([[tenantB.id, 'EMBEDDINGS', 900]]);
  });
});

// =============================================================================

describe('daily rollups (29.02, 29.08)', () => {
  it('sums each tenant’s day and metric, and prices tokens per model', async () => {
    await writeUsage([
      usage(tenantA.id, 'MESSAGES', 3, at('2026-11-15T01:00:00Z')),
      usage(tenantA.id, 'MESSAGES', 4, at('2026-11-15T23:59:59Z')),
      usage(tenantA.id, 'MESSAGES', 2, at('2026-11-14T10:00:00Z')),
      usage(tenantA.id, 'TOKENS_IN', 400_000, at('2026-11-15T02:00:00Z'), MODEL_A),
      usage(tenantA.id, 'TOKENS_IN', 100_000, at('2026-11-15T03:00:00Z'), MODEL_B),
      usage(tenantA.id, 'TOKENS_OUT', 50_000, at('2026-11-15T03:00:00Z'), MODEL_B),
      usage(tenantA.id, 'CALL_MINUTES', 7, at('2026-11-14T12:00:00Z')),
      usage(tenantB.id, 'MESSAGES', 100, at('2026-11-15T05:00:00Z')),
    ]);

    await runUsageRollup({ now: NOW });

    const tokensInCost = Math.round(
      costOf('TOKENS_IN', 400_000, MODEL_A) + costOf('TOKENS_IN', 100_000, MODEL_B),
    );
    expect(await rollupsFor(tenantA.id)).toEqual([
      { day: '2026-11-14', metric: 'MESSAGES', quantity: 2, costMinor: 0 },
      {
        day: '2026-11-14',
        metric: 'CALL_MINUTES',
        quantity: 7,
        costMinor: Math.round(costOf('CALL_MINUTES', 7)),
      },
      { day: '2026-11-15', metric: 'MESSAGES', quantity: 7, costMinor: 0 },
      { day: '2026-11-15', metric: 'TOKENS_IN', quantity: 500_000, costMinor: tokensInCost },
      {
        day: '2026-11-15',
        metric: 'TOKENS_OUT',
        quantity: 50_000,
        costMinor: Math.round(costOf('TOKENS_OUT', 50_000, MODEL_B)),
      },
    ]);
    expect(await rollupsFor(tenantB.id)).toEqual([
      { day: '2026-11-15', metric: 'MESSAGES', quantity: 100, costMinor: 0 },
    ]);
  });

  it('is idempotent, and recomputes a day when its records change', async () => {
    await writeUsage([usage(tenantA.id, 'MESSAGES', 5, at('2026-11-15T09:00:00Z'))]);

    await runUsageRollup({ now: NOW });
    await runUsageRollup({ now: NOW });
    expect(await rollupsFor(tenantA.id)).toEqual([
      { day: '2026-11-15', metric: 'MESSAGES', quantity: 5, costMinor: 0 },
    ]);

    await writeUsage([usage(tenantA.id, 'MESSAGES', 1, at('2026-11-15T10:00:00Z'))]);
    await runUsageRollup({ now: NOW });
    expect((await rollupsFor(tenantA.id))[0].quantity).toBe(6);
  });

  it('leaves days outside the window alone', async () => {
    await runAsSystem('an old rollup', () =>
      prisma.usageRollup.create({
        data: {
          tenantId: tenantA.id,
          periodDate: at('2026-11-10T00:00:00Z'),
          metric: 'MESSAGES',
          quantity: 42,
          costMinor: 9,
        },
      }),
    );
    // A record for that day which the default window does not reach.
    await writeUsage([usage(tenantA.id, 'MESSAGES', 1, at('2026-11-10T08:00:00Z'))]);

    await runUsageRollup({ now: NOW });
    expect(await rollupsFor(tenantA.id)).toEqual([
      { day: '2026-11-10', metric: 'MESSAGES', quantity: 42, costMinor: 9 },
    ]);

    // …until asked to go back that far.
    await runUsageRollup({ now: NOW, days: 7 });
    expect((await rollupsFor(tenantA.id))[0]).toMatchObject({ day: '2026-11-10', quantity: 1, costMinor: 0 });
  });

  it('snapshots storage for today only, and keeps yesterday’s snapshot', async () => {
    await runAsSystem('documents', async () => {
      // Since Phase 48.2 storage is the inventory: everything stored, not only files.
      const source = await prisma.dataSource.create({
        data: { tenantId: tenantA.id, agentId: agentA.id, type: 'PDF', name: 'a.pdf', sizeBytes: 3 * 1_048_576 + 1 },
      });
      await prisma.storageObject.create({
        data: {
          tenantId: tenantA.id,
          agentId: agentA.id,
          category: 'TRAINING_FILE',
          contentClass: 'PDF',
          bytes: 3n * 1_048_576n + 1n,
          ownerType: 'data_source',
          ownerId: source.id,
        },
      });
      await prisma.usageRollup.create({
        data: {
          tenantId: tenantA.id,
          periodDate: YESTERDAY,
          metric: 'STORAGE_MB',
          quantity: 1,
          costMinor: 0,
        },
      });
    });

    await runUsageRollup({ now: NOW });

    const storage = (await rollupsFor(tenantA.id)).filter((r) => r.metric === 'STORAGE_MB');
    expect(storage).toEqual([
      { day: '2026-11-14', metric: 'STORAGE_MB', quantity: 1, costMinor: 0 },
      {
        day: '2026-11-15',
        metric: 'STORAGE_MB',
        quantity: 4,
        costMinor: Math.round(costOf('STORAGE_MB', 4)),
      },
    ]);
  });

  it('feeds the revenue dashboard’s margin with real cost', async () => {
    await writeUsage([usage(tenantA.id, 'CALL_MINUTES', 100, at('2026-11-15T09:00:00Z'))]);
    await runUsageRollup({ now: NOW });

    const margin = await getMargin({ months: 1, now: NOW });
    expect(margin.costDataAvailable).toBe(true);
    expect(margin.series[0].costMinor).toBeGreaterThanOrEqual(Math.round(costOf('CALL_MINUTES', 100)));
  });
});

// =============================================================================

describe('quota warnings (29.03)', () => {
  it('warns at 80%, says so once, and raises exceeded at 100%', async () => {
    await writeUsage([usage(tenantA.id, 'MESSAGES', 8, at('2026-11-10T09:00:00Z'))]);

    await runQuotaChecks({ now: NOW });
    await runQuotaChecks({ now: NOW });

    const warnings = await events('usage.quota_warning', tenantA.id);
    expect(warnings).toHaveLength(1);
    expect(warnings[0].payload).toMatchObject({
      metric: 'MESSAGES',
      percentUsed: 80,
      used: 8,
      included: 10,
      overagePriced: false,
    });

    await writeUsage([usage(tenantA.id, 'MESSAGES', 2, at('2026-11-12T09:00:00Z'))]);
    await runQuotaChecks({ now: NOW });
    await runQuotaChecks({ now: NOW });

    expect(await events('usage.quota_exceeded', tenantA.id)).toHaveLength(1);
    expect(await events('usage.quota_warning', tenantA.id)).toHaveLength(1);
  });

  it('counts only the current billing period', async () => {
    await writeUsage([usage(tenantA.id, 'MESSAGES', 50, at('2026-10-20T09:00:00Z'))]);
    await runQuotaChecks({ now: NOW });
    expect(await events('usage.quota_warning', tenantA.id)).toHaveLength(0);
  });
});

describe('the message allowance', () => {
  it('stops answering on a plan with no overage price once the allowance is used', async () => {
    // Since Phase 48.1 the allowance counts over the usage month at the moment
    // of asking, so the clock must be inside the fixture's November period.
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
    await writeUsage([usage(tenantA.id, 'MESSAGES', 10, at('2026-11-10T09:00:00Z'))]);

    await expect(assertMessageAllowance(tenantA.id)).rejects.toMatchObject({
      code: 'QUOTA_EXCEEDED',
      status: 402,
    });

    await expect(
      runWithContext({ tenantId: tenantA.id, requestId: 't' }, () =>
        ask({
          tenantId: tenantA.id,
          agentId: agentA.id,
          question: 'hi',
          channel: 'WEB_WIDGET',
          externalId: 's1',
        }),
      ),
    ).rejects.toMatchObject({ code: 'QUOTA_EXCEEDED' });

    // Refused before anything was written.
    expect(
      await runAsSystem('count', () => prisma.conversation.count({ where: { tenantId: tenantA.id } })),
    ).toBe(0);
  });

  it('never blocks the playground', async () => {
    await writeUsage([usage(tenantA.id, 'MESSAGES', 10, at('2026-11-10T09:00:00Z'))]);

    const result = await runWithContext({ tenantId: tenantA.id, requestId: 't' }, () =>
      ask({ tenantId: tenantA.id, agentId: agentA.id, question: 'hi', channel: 'PLAYGROUND' }),
    );
    expect(result.answer).toBe('Hello.');
  });

  it('lets a plan with an overage price go over — that usage is billed instead', async () => {
    await writeUsage([usage(tenantB.id, 'MESSAGES', 500, at('2026-11-10T09:00:00Z'))]);
    await expect(assertMessageAllowance(tenantB.id)).resolves.toBeUndefined();
  });
});

// =============================================================================

describe('margin (29.04, 29.05, 29.07)', () => {
  it('projects this month’s cost and alerts once when margin is below the threshold', async () => {
    // Tenant A pays ₹1,000 a month. 15 days of voice at 5,000 minutes a day:
    // projected far above revenue.
    await writeUsage([usage(tenantA.id, 'CALL_MINUTES', 5000, at('2026-11-15T09:00:00Z'))]);
    await runUsageRollup({ now: NOW });

    const monitor = await getPlatformUsage({ now: NOW });
    const row = monitor.tenants.find((t) => t.tenantId === tenantA.id);

    const cost = Math.round(costOf('CALL_MINUTES', 5000));
    expect(row).toMatchObject({ revenueMinor: 100_000, costMinor: cost, belowThreshold: true });
    expect(row.projectedCostMinor).toBe(Math.round((cost / 14.5) * 30));
    expect(row.marginPct).toBeLessThan(30);

    await runMarginChecks({ now: NOW, monitor: getPlatformUsage });
    await runMarginChecks({ now: NOW, monitor: getPlatformUsage });

    const alerts = await events('usage.margin_low', tenantA.id);
    expect(alerts).toHaveLength(1);
    expect(alerts[0].payload).toMatchObject({ tenantName: 'Usage a', month: '2026-11' });
    expect(await events('usage.margin_low', tenantB.id)).toHaveLength(0);
  });

  it('shows the monitor to Finance and keeps it from Sales', async () => {
    const finance = await request(app)
      .get('/v1/admin/usage')
      .set('Authorization', `Bearer ${tokens.finance_admin}`);
    expect(finance.status).toBe(200);
    expect(finance.body.data).toHaveProperty('totals');

    const drill = await request(app)
      .get(`/v1/admin/usage/tenants/${tenantA.id}`)
      .set('Authorization', `Bearer ${tokens.finance_admin}`);
    expect(drill.status).toBe(200);
    expect(drill.body.data.tenant.id).toBe(tenantA.id);

    const sales = await request(app).get('/v1/admin/usage').set('Authorization', `Bearer ${tokens.sales}`);
    expect(sales.status).toBe(403);
  });
});

describe('the tenant’s usage screen (29.06)', () => {
  it('shows usage against the plan and never the platform’s cost', async () => {
    await writeUsage([
      usage(tenantA.id, 'MESSAGES', 6, new Date()),
      usage(tenantA.id, 'TOKENS_IN', 1_000_000, new Date(), MODEL_A),
    ]);
    await runUsageRollup({});

    const res = await request(app).get('/v1/tenant/usage').set('Authorization', `Bearer ${tokens.owner}`);
    expect(res.status).toBe(200);

    const messages = res.body.data.meters.find((m) => m.metric === 'MESSAGES');
    expect(messages).toMatchObject({ used: 6, included: 10, percentUsed: 60, atLimit: 'blocked' });
    expect(JSON.stringify(res.body)).not.toMatch(/costMinor|TOKENS_IN/);
  });

  it('works out overage so far on a plan that prices it', async () => {
    await writeUsage([usage(tenantB.id, 'MESSAGES', 2510, new Date())]);

    const result = await getTenantUsage(tenantB.id);
    // 2,500 over at ₹50 per started 1,000 → 3 blocks.
    expect(result.overage).toMatchObject({
      totalMinor: 15_000,
      lines: [{ metric: 'MESSAGES', excess: 2500, blocks: 3 }],
    });
    expect(result.meters.find((m) => m.metric === 'MESSAGES').atLimit).toBe('billed');
  });
});
