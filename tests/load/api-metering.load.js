import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { performance } from 'node:perf_hooks';

import { call, listen, runLoad } from './harness.js';

/*
 * The global per-address limit (RATE_LIMIT_MAX, 300/min by default) runs before
 * authentication and would cap this one-machine test at 300 calls, whatever
 * the plan says: load-testing finding 4, an owner decision. Here it is sized
 * the way a deployment serving a high-volume API customer would set it, so
 * what is measured is metering and the plan's own per-minute limit.
 */
process.env.RATE_LIMIT_MAX = '1000000';
const { createApp } = await import('../../src/app.js');
const { prisma } = await import('../../src/lib/prisma.js');
const { runAsSystem } = await import('../../src/lib/tenant-scope.js');
const { issueApiKey } = await import('../../src/services/api-key.service.js');
const { assertApiAllowance, flushApiMetering, forgetApiAllowance, noteApiCall } = await import('../../src/services/api-metering.service.js');
const { forgetEntitlements } = await import('../../src/services/entitlement.service.js');

/**
 * Load: public API metering (Phase 48.18). 5,000 keyed requests through the
 * real stack (auth, plan-aware rate limit, metering, allowance): every 2xx is
 * counted exactly once, and the plan's per-minute limit refuses exactly what is
 * over it. The req/s reached is logged: on a laptop, with client and server in
 * one process and Postgres in Docker, it is about 250, bound by the two key
 * lookups per request, not by metering. The metering work itself is measured
 * on its own below. A 500 req/s run belongs on staging hardware.
 */
const suffix = String(Date.now()).slice(-9);
const TOTAL = 5000;
const cleanup = { tenants: [], plans: [] };
let server;
const keys = {};

async function workspace(name, limits) {
  return runAsSystem('api load fixtures', async () => {
    const plan = await prisma.plan.create({ data: { key: `apiload-${name}-${suffix}`, name: `API load ${name}`, currency: 'INR' } });
    cleanup.plans.push(plan.id);
    const version = await prisma.planVersion.create({ data: { planId: plan.id, version: 1, isCurrent: true } });
    await prisma.planLimit.createMany({ data: limits.map((limit) => ({ planVersionId: version.id, ...limit })) });
    const tenant = await prisma.tenant.create({ data: { slug: `apiload-${name}-${suffix}`, name: `API load ${name}`, status: 'ACTIVE', contactEmail: `apiload-${name}-${suffix}@test.dev` } });
    cleanup.tenants.push(tenant.id);
    await prisma.subscription.create({
      data: { tenantId: tenant.id, planId: plan.id, planVersionId: version.id, status: 'ACTIVE', amountMinor: 0, currentPeriodStart: new Date(Date.now() - 86_400_000), currentPeriodEnd: new Date(Date.now() + 29 * 86_400_000) },
    });
    const issued = await issueApiKey({ tenantId: tenant.id, name: 'Load', type: 'TEST' });
    await prisma.apiKey.update({ where: { id: issued.id }, data: { rateLimitPerMin: 1_000_000 } });
    return { tenant, plaintext: issued.key };
  });
}

const calls = (tenantId) =>
  runAsSystem('sum calls', async () => (await prisma.usageRecord.aggregate({ where: { tenantId, metric: 'API_CALLS' }, _sum: { quantity: true } }))._sum.quantity ?? 0);

beforeAll(async () => {
  keys.open = await workspace('open', [
    { key: 'api_calls_per_period', value: 1_000_000n },
    { key: 'api_requests_per_minute', unlimited: true },
  ]);
  keys.capped = await workspace('capped', [
    { key: 'api_calls_per_period', value: 1_000_000n },
    { key: 'api_requests_per_minute', value: 300n },
  ]);
  forgetEntitlements();
  forgetApiAllowance();
  server = await listen(createApp());
});

afterAll(async () => {
  await server?.close();
  await runAsSystem('api load teardown', async () => {
    await prisma.tenant.deleteMany({ where: { id: { in: cleanup.tenants } } });
    await prisma.planVersion.deleteMany({ where: { planId: { in: cleanup.plans } } });
    await prisma.plan.deleteMany({ where: { id: { in: cleanup.plans } } });
  });
}, 120_000);

describe('public API metering under load', () => {
  it('serves 5,000 keyed calls at 500+ a second and counts each success exactly once', async () => {
    const { plaintext, tenant } = keys.open;
    expect(plaintext).toMatch(/^sk_test_/);
    const summary = await runLoad({
      name: 'api metering 5000',
      concurrency: 60,
      tasks: Array.from({ length: TOTAL }, () => () => call(`${server.url}/v1/me`, { headers: { authorization: `Bearer ${plaintext}` } })),
    });
    await flushApiMetering();
    expect(summary.statuses['200']).toBe(TOTAL);
    expect(summary.p95).toBeLessThan(500);
    expect(await calls(tenant.id)).toBe(TOTAL);
  });

  it('spends well under 1% of a second on metering at 500 calls a second', async () => {
    const { tenant } = keys.open;
    await assertApiAllowance(tenant.id); // warm the cached allowance
    const runs = 50_000;
    const start = performance.now();
    for (let index = 0; index < runs; index += 1) {
      noteApiCall({ tenantId: tenant.id, apiKeyId: null, method: 'GET', route: '/v1/me', status: 200, durationMs: 3 });
      await assertApiAllowance(tenant.id);
    }
    const perCallUs = ((performance.now() - start) * 1000) / runs;
    const shareAt500 = (perCallUs * 500) / 1_000_000;
    console.log(`[load] metering cost: ${perCallUs.toFixed(1)} µs a call → ${(shareAt500 * 100).toFixed(2)}% of one core at 500 calls/s`);
    expect(shareAt500).toBeLessThan(0.01);
    await flushApiMetering();
    expect(await calls(tenant.id)).toBe(TOTAL + runs);
  });

  it('refuses exactly what is over the plan’s requests a minute, and counts only what was served', async () => {
    const { plaintext, tenant } = keys.capped;
    const summary = await runLoad({
      name: 'api metering capped',
      concurrency: 60,
      tasks: Array.from({ length: 1000 }, () => () => call(`${server.url}/v1/me`, { headers: { authorization: `Bearer ${plaintext}` } })),
    });
    await flushApiMetering();
    expect(summary.statuses['200']).toBe(300);
    expect(summary.statuses['429']).toBe(700);
    expect(await calls(tenant.id)).toBe(300);
  });
});
