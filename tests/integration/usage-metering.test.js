import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { meter, meteredIterator, withMetering } from '../../src/lib/metering.js';
import { prisma } from '../../src/lib/prisma.js';
import { runWithContext } from '../../src/lib/request-context.js';
import { runAsSystem } from '../../src/lib/tenant-scope.js';
import { recordMeter } from '../../src/services/metering.service.js';
import { backfillUsageDimensions } from '../../src/services/usage-backfill.service.js';
import { NO_AGENT, rebuildHourlyRollups, runHourlyRollup } from '../../src/services/usage-hourly.service.js';
import { currentUsagePeriod } from '../../src/services/usage-period.service.js';
import { usageThisPeriod } from '../../src/services/usage.service.js';

// Registers the model-call sink, as the app does at start-up.
import '../../src/services/usage.service.js';

/**
 * Phase 48.1 — metering foundation, against a real database: dimensions,
 * idempotency, the metering context, the usage month, hourly totals and the
 * backfill of old rows.
 */

const suffix = String(Date.now()).slice(-9);
const cleanup = { tenants: [], plans: [] };
let tenant;
let plain; // a tenant with no subscription
let agent;
let member;

const rowsFor = (tenantId, where = {}) =>
  runAsSystem('read usage', () =>
    prisma.usageRecord.findMany({ where: { tenantId, ...where }, orderBy: { occurredAt: 'asc' } }),
  );

beforeAll(async () => {
  await runAsSystem('metering fixtures', async () => {
    const plan = await prisma.plan.create({ data: { key: `meter-${suffix}`, name: 'Meter', currency: 'INR' } });
    cleanup.plans.push(plan.id);
    const version = await prisma.planVersion.create({ data: { planId: plan.id, version: 1, isCurrent: true } });

    tenant = await prisma.tenant.create({
      data: { slug: `meter-${suffix}`, name: 'Meter', status: 'ACTIVE', contactEmail: `m-${suffix}@test.dev` },
    });
    plain = await prisma.tenant.create({
      data: { slug: `meter-p-${suffix}`, name: 'Plain', status: 'ACTIVE', contactEmail: `mp-${suffix}@test.dev` },
    });
    cleanup.tenants.push(tenant.id, plain.id);

    // A yearly subscription that started on the 10th: usage months run 10th → 10th.
    await prisma.subscription.create({
      data: {
        tenantId: tenant.id,
        planId: plan.id,
        planVersionId: version.id,
        status: 'ACTIVE',
        billingCycle: 'YEARLY',
        amountMinor: 0,
        currentPeriodStart: new Date('2026-03-10T00:00:00Z'),
        currentPeriodEnd: new Date('2027-03-10T00:00:00Z'),
      },
    });

    agent = await prisma.agent.create({ data: { tenantId: tenant.id, name: 'Meter agent', slug: `m-${suffix}` } });
    member = await prisma.tenantUser.create({
      data: {
        tenantId: tenant.id,
        email: `member-${suffix}@test.dev`,
        firstName: 'Meter',
        lastName: 'Member',
        passwordHash: 'x',
        role: 'EDITOR',
      },
    });
  });
});

afterAll(async () => {
  await runAsSystem('metering teardown', async () => {
    await prisma.tenant.deleteMany({ where: { id: { in: cleanup.tenants } } });
    await prisma.planVersion.deleteMany({ where: { planId: { in: cleanup.plans } } });
    await prisma.plan.deleteMany({ where: { id: { in: cleanup.plans } } });
  });
}, 60_000);

describe('recording usage', () => {
  it('stores the dimensions and the usage month', async () => {
    const occurredAt = new Date('2026-08-20T12:00:00Z');
    const row = await recordMeter({
      tenantId: tenant.id,
      agentId: agent.id,
      metric: 'MESSAGES',
      quantity: 1,
      channel: 'WHATSAPP',
      actorType: 'END_USER',
      resourceType: 'conversation',
      resourceId: agent.id,
      occurredAt,
    });

    expect(row).toMatchObject({
      metric: 'MESSAGES',
      unit: 'messages',
      feature: 'CHAT',
      channel: 'whatsapp',
      actorType: 'END_USER',
      actorId: null,
      resourceType: 'conversation',
    });
    // Yearly plan anchored on the 10th → this month runs 10 Aug to 10 Sep.
    expect(row.periodStart.toISOString()).toBe('2026-08-10T00:00:00.000Z');
    expect(row.periodDate.toISOString().slice(0, 10)).toBe('2026-08-01');
  });

  it('takes the feature from the channel, then the meter', async () => {
    const api = await recordMeter({ tenantId: tenant.id, metric: 'MESSAGES', quantity: 1, channel: 'api' });
    const crawl = await recordMeter({ tenantId: tenant.id, metric: 'PAGES_CRAWLED', quantity: 3 });
    const told = await recordMeter({ tenantId: tenant.id, metric: 'TOKENS_IN', quantity: 9, feature: 'BOT' });
    expect([api.feature, crawl.feature, told.feature]).toEqual(['API', 'TRAINING', 'BOT']);
  });

  it('records a key once, however often it is retried, and never throws', async () => {
    const event = { tenantId: tenant.id, metric: 'DOCUMENTS_INGESTED', quantity: 1, idempotencyKey: `ingested:${suffix}` };
    const results = await Promise.all([recordMeter(event), recordMeter(event), recordMeter(event)]);

    expect(results.filter(Boolean)).toHaveLength(1);
    expect(await rowsFor(tenant.id, { idempotencyKey: `ingested:${suffix}` })).toHaveLength(1);
    // The same key in another workspace is a different event.
    expect(await recordMeter({ ...event, tenantId: plain.id })).not.toBeNull();
  });

  it('drops what is not worth a row, or not in the catalogue, without throwing', async () => {
    await expect(recordMeter({ tenantId: tenant.id, metric: 'MESSAGES', quantity: 0 })).resolves.toBeNull();
    await expect(recordMeter({ tenantId: tenant.id, metric: 'MESSAGES', quantity: -4 })).resolves.toBeNull();
    await expect(recordMeter({ tenantId: tenant.id, metric: 'BITCOIN', quantity: 1 })).resolves.toBeNull();
    await expect(recordMeter({ tenantId: 'not-a-uuid', metric: 'MESSAGES', quantity: 1 })).resolves.toBeNull();
  });

  it('never stores an id that is not a UUID', async () => {
    const row = await recordMeter({
      tenantId: tenant.id,
      metric: 'API_CALLS',
      quantity: 1,
      actorType: 'API_KEY',
      actorId: 'sk_live_secret',
      resourceId: '../etc/passwd',
    });
    expect(row.actorId).toBeNull();
    expect(row.resourceId).toBeNull();
  });
});

describe('the metering context', () => {
  it('labels model calls with the agent, feature and resource around them', async () => {
    await withMetering({ tenantId: tenant.id, agentId: agent.id, feature: 'TRAINING' }, () =>
      withMetering({ resourceType: 'data_source', resourceId: agent.id }, () =>
        meter({ kind: 'llm', model: 'm', tokensIn: 40, tokensOut: 2 }),
      ),
    );

    const rows = await rowsFor(tenant.id, { metric: { in: ['TOKENS_IN', 'TOKENS_OUT'] }, model: 'm' });
    expect(rows.map((row) => [row.metric, row.quantity, row.feature, row.agentId, row.resourceType])).toEqual(
      expect.arrayContaining([
        ['TOKENS_IN', 40, 'TRAINING', agent.id, 'data_source'],
        ['TOKENS_OUT', 2, 'TRAINING', agent.id, 'data_source'],
      ]),
    );
  });

  it('takes the actor from the request: a member by id, an end customer never by id', async () => {
    await runWithContext({ tenantId: tenant.id, actorType: 'TENANT_USER', actorId: member.id }, () =>
      meter({ kind: 'embedding', model: 'member-model', tokens: 11 }),
    );
    await runWithContext({ tenantId: tenant.id, actorType: 'END_USER', actorId: member.id }, () =>
      meter({ kind: 'embedding', model: 'visitor-model', tokens: 12 }),
    );

    const [byMember] = await rowsFor(tenant.id, { model: 'member-model' });
    const [byVisitor] = await rowsFor(tenant.id, { model: 'visitor-model' });
    expect([byMember.actorType, byMember.actorId]).toEqual(['MEMBER', member.id]);
    expect([byVisitor.actorType, byVisitor.actorId]).toEqual(['END_USER', null]);
  });

  it('keeps the context through every step of a stream', async () => {
    async function* stream() {
      yield 1;
      await new Promise((resolve) => setTimeout(resolve, 5));
      await meter({ kind: 'llm', model: 'stream-model', tokensIn: 5, tokensOut: 6 });
      yield 2;
    }

    const seen = [];
    for await (const value of meteredIterator({ tenantId: tenant.id, agentId: agent.id, feature: 'CHAT' }, stream())) {
      seen.push(value);
    }

    expect(seen).toEqual([1, 2]);
    const rows = await rowsFor(tenant.id, { model: 'stream-model' });
    expect(rows).toHaveLength(2);
    expect(rows.every((row) => row.agentId === agent.id && row.feature === 'CHAT')).toBe(true);
  });

  it('never lets one workspace’s context label another’s row', async () => {
    const row = await withMetering({ tenantId: plain.id, agentId: agent.id, feature: 'BOT' }, () =>
      recordMeter({ tenantId: tenant.id, metric: 'REPORTS_GENERATED', quantity: 1 }),
    );
    expect(row.agentId).toBeNull();
    expect(row.feature).toBe('REPORTS');
  });
});

describe('the usage month', () => {
  it('counts monthly totals over the usage month, not the calendar month', async () => {
    // 9 Sep is still the Aug-10 usage month; 10 Sep starts the next one.
    await recordMeter({ tenantId: tenant.id, metric: 'CALL_MINUTES', quantity: 4, occurredAt: new Date('2026-09-09T23:00:00Z') });
    await recordMeter({ tenantId: tenant.id, metric: 'CALL_MINUTES', quantity: 7, occurredAt: new Date('2026-09-10T01:00:00Z') });

    expect((await usageThisPeriod(tenant.id, new Date('2026-09-09T23:30:00Z'))).CALL_MINUTES).toBe(4);
    expect((await usageThisPeriod(tenant.id, new Date('2026-09-15T00:00:00Z'))).CALL_MINUTES).toBe(7);
  });

  it('is the calendar month without a subscription, and forgets a cached anchor when one starts', async () => {
    const before = await currentUsagePeriod(plain.id, new Date('2026-12-23T00:00:00Z'));
    expect(before.start.toISOString()).toBe('2026-12-01T00:00:00.000Z');

    const plan = await runAsSystem('read plan', () => prisma.plan.findFirst({ where: { key: `meter-${suffix}` }, include: { versions: true } }));
    await runAsSystem('start a subscription', () =>
      prisma.subscription.create({
        data: {
          tenantId: plain.id,
          planId: plan.id,
          planVersionId: plan.versions[0].id,
          status: 'ACTIVE',
          amountMinor: 0,
          currentPeriodStart: new Date('2026-12-05T00:00:00Z'),
          currentPeriodEnd: new Date('2027-01-05T00:00:00Z'),
        },
      }),
    );

    const after = await currentUsagePeriod(plain.id, new Date('2026-12-23T00:00:00Z'));
    expect(after.start.toISOString()).toBe('2026-12-05T00:00:00.000Z');
  });
});

describe('hourly totals', () => {
  it('equal the raw rows, by hour, agent, metric and feature', async () => {
    const hour = new Date('2026-07-01T10:00:00Z');
    const later = (minutes) => new Date(hour.getTime() + minutes * 60_000);
    await recordMeter({ tenantId: tenant.id, agentId: agent.id, metric: 'MESSAGES', quantity: 1, occurredAt: later(5) });
    await recordMeter({ tenantId: tenant.id, agentId: agent.id, metric: 'MESSAGES', quantity: 1, occurredAt: later(55) });
    await recordMeter({ tenantId: tenant.id, metric: 'MESSAGES', quantity: 1, channel: 'api', occurredAt: later(30) });
    await recordMeter({ tenantId: tenant.id, agentId: agent.id, metric: 'MESSAGES', quantity: 1, occurredAt: later(61) });

    await backdateRecorded(tenant.id);
    await rebuildHourlyRollups({ budgetMs: 60_000 });

    const rows = await hourly(tenant.id, hour);
    expect(rows).toEqual(
      expect.arrayContaining([
        { bucket: '2026-07-01T10:00:00.000Z', agentId: agent.id, metric: 'MESSAGES', feature: 'CHAT', quantity: 2n, events: 2 },
        { bucket: '2026-07-01T10:00:00.000Z', agentId: NO_AGENT, metric: 'MESSAGES', feature: 'API', quantity: 1n, events: 1 },
        { bucket: '2026-07-01T11:00:00.000Z', agentId: agent.id, metric: 'MESSAGES', feature: 'CHAT', quantity: 1n, events: 1 },
      ]),
    );
  });

  it('sums an hour again in full when a late row lands in it, and a second run changes nothing', async () => {
    const hour = new Date('2026-07-01T10:00:00Z');
    // A call that ended late: written now, belonging to an hour already summed.
    await recordMeter({ tenantId: tenant.id, agentId: agent.id, metric: 'MESSAGES', quantity: 1, occurredAt: new Date('2026-07-01T10:20:00Z') });

    const now = new Date(Date.now() + 5 * 60_000); // past the settle window
    await runHourlyRollup({ now });
    await runHourlyRollup({ now });

    const [bucket] = (await hourly(tenant.id, hour)).filter(
      (row) => row.agentId === agent.id && row.bucket === '2026-07-01T10:00:00.000Z',
    );
    expect(bucket.quantity).toBe(3n);
    expect(bucket.events).toBe(3);

    // Whole-table check for this workspace: rollups add up to the raw rows.
    const [raw] = await runAsSystem('raw total', () =>
      prisma.$queryRaw`SELECT COALESCE(SUM(quantity), 0)::bigint AS total FROM usage_records WHERE tenant_id = ${tenant.id}::uuid`,
    );
    const [rolled] = await runAsSystem('rolled total', () =>
      prisma.$queryRaw`SELECT COALESCE(SUM(quantity), 0)::bigint AS total FROM usage_rollups_hourly WHERE tenant_id = ${tenant.id}::uuid`,
    );
    expect(rolled.total).toBe(raw.total);

    // Put the shared cursor back, so later suites start from a sane place.
    await rebuildHourlyRollups({ budgetMs: 60_000 });
  });
});

describe('backfill of rows written before 48.1', () => {
  it('labels old rows from their meta, dates them, and is idempotent', async () => {
    const old = (data) => ({
      tenantId: tenant.id,
      quantity: 1,
      unit: 'x',
      occurredAt: new Date('2026-05-20T00:00:00Z'),
      periodDate: new Date('2026-05-01T00:00:00Z'),
      ...data,
    });
    await runAsSystem('old rows', () =>
      prisma.usageRecord.createMany({
        data: [
          old({ metric: 'MESSAGES', meta: { channel: 'api', apiKeyId: member.id } }),
          old({ metric: 'MESSAGES', meta: { channel: 'widget' } }),
          old({ metric: 'DOCUMENTS_INGESTED', meta: { dataSourceId: agent.id } }),
          old({ metric: 'CALL_MINUTES', quantity: 3, meta: { phoneCallId: agent.id } }),
        ],
      }),
    );

    const report = await backfillUsageDimensions({ apply: false });
    expect(report.applied).toBe(false);
    expect(report.total).toBeGreaterThanOrEqual(4);

    const applied = await backfillUsageDimensions({ apply: true });
    expect(applied.applied).toBe(true);

    const rows = await rowsFor(tenant.id, { occurredAt: new Date('2026-05-20T00:00:00Z') });
    const view = rows.map((row) => [row.metric, row.feature, row.channel, row.actorType, row.resourceType]);
    expect(view).toEqual(
      expect.arrayContaining([
        ['MESSAGES', 'API', 'api', 'API_KEY', null],
        ['MESSAGES', 'CHAT', 'widget', null, null],
        ['DOCUMENTS_INGESTED', 'TRAINING', null, null, 'data_source'],
        ['CALL_MINUTES', 'CALLING', null, null, 'phone_call'],
      ]),
    );
    // Yearly plan anchored on 10 Mar → 20 May is in the 10 May usage month.
    expect(rows.every((row) => row.periodStart?.toISOString() === '2026-05-10T00:00:00.000Z')).toBe(true);

    const again = await backfillUsageDimensions({ apply: true });
    expect(again.total).toBe(0);
  });
});

/** Rows written in this test, moved back so the rollup's settle window includes them. */
function backdateRecorded(tenantId) {
  return runAsSystem('backdate recorded_at', () =>
    prisma.$executeRaw`UPDATE usage_records SET recorded_at = recorded_at - interval '10 minutes' WHERE tenant_id = ${tenantId}::uuid`,
  );
}

async function hourly(tenantId, from) {
  const rows = await runAsSystem('read hourly', () =>
    prisma.usageRollupHourly.findMany({
      where: { tenantId, bucketStart: { gte: from, lt: new Date(from.getTime() + 2 * 3_600_000) } },
    }),
  );
  return rows.map((row) => ({
    bucket: row.bucketStart.toISOString(),
    agentId: row.agentId,
    metric: row.metric,
    feature: row.feature,
    quantity: row.quantity,
    events: row.events,
  }));
}
