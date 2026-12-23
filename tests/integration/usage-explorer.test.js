import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { prisma } from '../../src/lib/prisma.js';
import { runAsSystem } from '../../src/lib/tenant-scope.js';
import { explorerCsv, exploreUsage } from '../../src/services/usage-explorer.service.js';

/** Phase 48.11 — the usage explorer. */
const suffix = String(Date.now()).slice(-9);
let tenant;
let agents;
const NO_AGENT = '00000000-0000-0000-0000-000000000000';
const DAY = 86_400_000;
const to = new Date(Date.UTC(2026, 11, 20));
const from = new Date(to.getTime() - 10 * DAY);

beforeAll(async () => {
  await runAsSystem('explorer fixtures', async () => {
    tenant = await prisma.tenant.create({ data: { slug: `ex-${suffix}`, name: 'Explorer', status: 'ACTIVE', contactEmail: `ex-${suffix}@test.dev` } });
    agents = [];
    for (let index = 0; index < 8; index += 1) {
      agents.push(await prisma.agent.create({ data: { tenantId: tenant.id, name: `Agent ${index}`, slug: `ex-${index}-${suffix}` } }));
    }
    const hourly = [];
    // Agent i sends (i + 1) × 10 messages on day 2 of the range; feature CHAT, and API for agent 0.
    agents.forEach((agent, index) => {
      hourly.push({ tenantId: tenant.id, bucketStart: new Date(from.getTime() + 2 * DAY), agentId: agent.id, metric: 'MESSAGES', feature: index === 0 ? 'API' : 'CHAT', quantity: BigInt((index + 1) * 10), events: 1 });
    });
    // The range before: 40 messages.
    hourly.push({ tenantId: tenant.id, bucketStart: new Date(from.getTime() - 3 * DAY), agentId: NO_AGENT, metric: 'MESSAGES', feature: 'CHAT', quantity: 40n, events: 1 });
    await prisma.usageRollupHourly.createMany({ data: hourly });
    await prisma.usageRecord.createMany({
      data: [
        { tenantId: tenant.id, metric: 'MESSAGES', quantity: 5, unit: 'messages', occurredAt: new Date(from.getTime() + DAY), periodDate: from, channel: 'whatsapp', feature: 'CHAT', actorType: 'END_USER' },
        { tenantId: tenant.id, metric: 'MESSAGES', quantity: 7, unit: 'messages', occurredAt: new Date(from.getTime() + DAY), periodDate: from, channel: '=cmd|calc', feature: 'CHAT' },
      ],
    });
  });
});

afterAll(async () => {
  await runAsSystem('explorer teardown', () => prisma.tenant.deleteMany({ where: { id: tenant.id } }));
}, 60_000);

describe('the usage explorer', () => {
  it('groups by agent, keeps six and folds the rest into Other, and compares with the range before', async () => {
    const result = await exploreUsage(tenant.id, { metric: 'MESSAGES', groupBy: 'agent', from, to });
    // The monthly allowance this metric counts against, never the platform's model cost.
    expect(result.charges).toMatchObject({ limitKey: 'messages_per_period', overageMinor: expect.any(Number) });
    expect(result.charges).not.toHaveProperty('costMinor');
    expect(result.granularity).toBe('day');
    expect(result.total).toBe(360);
    expect(result.previousTotal).toBe(40);
    expect(result.groups).toHaveLength(7);
    expect(result.groups[0]).toMatchObject({ label: 'Agent 7', quantity: 80 });
    expect(result.groups.find((group) => group.key === 'other')).toMatchObject({ label: 'Other', quantity: 30 });
    expect(result.points).toHaveLength(10);
    const day2 = result.points[2];
    expect(Object.values(day2.values).reduce((sum, value) => sum + value, 0)).toBe(360);
    expect(result.meters.some((meter) => meter.key === 'STORAGE_MB')).toBe(false);
  });

  it('groups by feature from the totals, and by channel from the ledger', async () => {
    const features = await exploreUsage(tenant.id, { metric: 'MESSAGES', groupBy: 'feature', from, to });
    expect(Object.fromEntries(features.groups.map((group) => [group.label, group.quantity]))).toEqual({ Chat: 350, API: 10 });

    const channels = await exploreUsage(tenant.id, { metric: 'MESSAGES', groupBy: 'channel', from, to });
    expect(channels.groups.map((group) => group.label).sort()).toEqual(['=cmd|calc', 'Whatsapp']);
  });

  it('refuses what it cannot answer', async () => {
    await expect(exploreUsage(tenant.id, { metric: 'DROP TABLE', groupBy: 'agent', from, to })).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
    await expect(exploreUsage(tenant.id, { metric: 'STORAGE_MB', from, to })).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
    await expect(exploreUsage(tenant.id, { metric: 'MESSAGES', groupBy: 'channel', from: new Date(to.getTime() - 200 * DAY), to })).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
    await expect(exploreUsage(tenant.id, { metric: 'MESSAGES', granularity: 'hour', from, to })).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
  });

  it('writes a CSV a spreadsheet will not run as a formula', async () => {
    const result = await exploreUsage(tenant.id, { metric: 'MESSAGES', groupBy: 'channel', from, to });
    const csv = explorerCsv(result);
    expect(csv.split('\n')[0]).toContain("'=cmd|calc");
    expect(csv).not.toMatch(/(^|,)=cmd/m);
  });
});
