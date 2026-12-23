import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { prisma } from '../../src/lib/prisma.js';
import { runAsSystem } from '../../src/lib/tenant-scope.js';
import {
  assertApiAllowance,
  flushApiMetering,
  forgetApiAllowance,
  noteApiCall,
  purgeApiRequestLogs,
} from '../../src/services/api-metering.service.js';
import { forgetEntitlements } from '../../src/services/entitlement.service.js';
import { apiUsage } from '../../src/services/usage-api.service.js';

/** Phase 48.13 — counting API calls, the monthly allowance, and the API page. */
const suffix = String(Date.now()).slice(-9);
const cleanup = { tenants: [], plans: [] };
let tenant;
let key;

beforeAll(async () => {
  await runAsSystem('api fixtures', async () => {
    const plan = await prisma.plan.create({ data: { key: `api-${suffix}`, name: 'API', currency: 'INR' } });
    cleanup.plans.push(plan.id);
    const version = await prisma.planVersion.create({ data: { planId: plan.id, version: 1, isCurrent: true } });
    await prisma.planLimit.create({ data: { planVersionId: version.id, key: 'api_calls_per_period', value: 5000n } });
    tenant = await prisma.tenant.create({ data: { slug: `api-${suffix}`, name: 'API Co', status: 'ACTIVE', contactEmail: `api-${suffix}@test.dev` } });
    cleanup.tenants.push(tenant.id);
    await prisma.subscription.create({
      data: {
        tenantId: tenant.id,
        planId: plan.id,
        planVersionId: version.id,
        status: 'ACTIVE',
        amountMinor: 0,
        currentPeriodStart: new Date(Date.now() - 86_400_000),
        currentPeriodEnd: new Date(Date.now() + 29 * 86_400_000),
      },
    });
    key = await prisma.apiKey.create({
      data: { tenantId: tenant.id, name: 'Website', type: 'LIVE', keyPrefix: `pk_${suffix}`, keyHash: `hash-${suffix}`, scopes: ['chat'] },
    });
  });
  forgetEntitlements();
});

afterAll(async () => {
  await runAsSystem('api teardown', async () => {
    await prisma.tenant.deleteMany({ where: { id: { in: cleanup.tenants } } });
    await prisma.planVersion.deleteMany({ where: { planId: { in: cleanup.plans } } });
    await prisma.plan.deleteMany({ where: { id: { in: cleanup.plans } } });
  });
}, 60_000);

const sumCalls = async () =>
  (await runAsSystem('sum', () => prisma.usageRecord.aggregate({ where: { tenantId: tenant.id, metric: 'API_CALLS' }, _sum: { quantity: true } })))._sum.quantity ?? 0;

describe('counting API calls', () => {
  it('counts every call exactly, in a handful of rows, and keeps the request log', async () => {
    for (let index = 0; index < 4990; index += 1) {
      noteApiCall({ tenantId: tenant.id, apiKeyId: key.id, method: 'POST', route: '/v1/chat', status: index % 50 === 0 ? 500 : 200, durationMs: 40 + (index % 100) });
    }
    // Refused by a limit: logged, not counted.
    noteApiCall({ tenantId: tenant.id, apiKeyId: key.id, method: 'POST', route: '/v1/chat', status: 429, durationMs: 1, counted: false });

    const flushed = await flushApiMetering();
    expect(flushed).toMatchObject({ calls: 4990, logs: 4991 });
    expect(await sumCalls()).toBe(4990);

    const rows = await runAsSystem('rows', () => prisma.usageRecord.findMany({ where: { tenantId: tenant.id, metric: 'API_CALLS' } }));
    expect(rows.length).toBeLessThanOrEqual(3); // one per minute and key
    expect(rows[0]).toMatchObject({ feature: 'API', channel: 'api', actorType: 'API_KEY', actorId: key.id });

    // Flushing again writes nothing more.
    await flushApiMetering();
    expect(await sumCalls()).toBe(4990);
  });

  it('stops at the month’s allowance on a plan that stops there', async () => {
    forgetApiAllowance();
    await expect(assertApiAllowance(tenant.id)).resolves.toBeUndefined(); // 10 left
    for (let index = 0; index < 10; index += 1) noteApiCall({ tenantId: tenant.id, apiKeyId: key.id, method: 'GET', route: '/v1/agents', status: 200, durationMs: 5 });
    await expect(assertApiAllowance(tenant.id)).rejects.toMatchObject({ code: 'QUOTA_EXCEEDED', details: { key: 'api_calls_per_period' } });
    await flushApiMetering();
  });

  it('describes the last week for the API page', async () => {
    const usage = await apiUsage(tenant.id);
    expect(usage.month).toMatchObject({ used: 5000, limit: { value: 5000 } });
    expect(usage.week.calls).toBe(5001);
    expect(usage.week.serverErrors).toBe(100);
    expect(usage.week.clientErrors).toBe(1);
    expect(usage.week.p95Ms).toBeGreaterThan(100);
    expect(usage.byKey[0]).toMatchObject({ name: 'Website', callsThisMonth: 5000 });
    expect(usage.byRoute[0].route).toBe('POST /v1/chat');
    expect(usage.recent).toHaveLength(50);
  });

  it('forgets request details after a week', async () => {
    const { purged } = await purgeApiRequestLogs({ now: new Date(Date.now() + 8 * 86_400_000) });
    expect(purged).toBeGreaterThanOrEqual(5001);
  });
});
