import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { prisma } from '../../src/lib/prisma.js';
import { runAsSystem } from '../../src/lib/tenant-scope.js';
import { activityCsv, agentUsage, agentsUsage, usageActivity } from '../../src/services/usage-activity.service.js';

/** Phase 48.12 — per-agent usage and the activity log. */
const suffix = String(Date.now()).slice(-9);
let tenant;
let live;
let gone;
let member;

beforeAll(async () => {
  await runAsSystem('activity fixtures', async () => {
    tenant = await prisma.tenant.create({ data: { slug: `ac-${suffix}`, name: 'Activity', status: 'ACTIVE', contactEmail: `ac-${suffix}@test.dev` } });
    live = await prisma.agent.create({ data: { tenantId: tenant.id, name: 'Live agent', slug: `ac-l-${suffix}` } });
    gone = await prisma.agent.create({ data: { tenantId: tenant.id, name: 'Gone agent', slug: `ac-g-${suffix}`, deletedAt: new Date() } });
    member = await prisma.tenantUser.create({ data: { tenantId: tenant.id, email: `ac-${suffix}@test.dev`, firstName: 'Priya', lastName: 'Shah', role: 'EDITOR' } });
    const now = Date.now();
    const base = { tenantId: tenant.id, unit: 'messages', periodDate: new Date(), feature: 'CHAT' };
    // 120 events, a minute apart; some by the member, some by a customer.
    await prisma.usageRecord.createMany({
      data: Array.from({ length: 120 }, (_, index) => ({
        ...base,
        metric: 'MESSAGES',
        quantity: 1,
        agentId: index % 2 ? live.id : gone.id,
        occurredAt: new Date(now - index * 60_000),
        ...(index % 3 === 0 ? { actorType: 'MEMBER', actorId: member.id } : { actorType: 'END_USER', actorId: member.id }),
      })),
    });
    const hour = new Date(now);
    hour.setUTCMinutes(0, 0, 0);
    await prisma.usageRollupHourly.createMany({
      data: [
        { tenantId: tenant.id, bucketStart: hour, agentId: live.id, metric: 'MESSAGES', feature: 'CHAT', quantity: 60n, events: 60 },
        { tenantId: tenant.id, bucketStart: hour, agentId: gone.id, metric: 'MESSAGES', feature: 'API', quantity: 60n, events: 60 },
      ],
    });
  });
});

afterAll(async () => {
  await runAsSystem('activity teardown', () => prisma.tenant.deleteMany({ where: { id: tenant.id } }));
}, 60_000);

describe('agents', () => {
  it('lists each agent with this month’s usage, keeping a deleted agent whose history is real', async () => {
    const { agents } = await agentsUsage(tenant.id);
    const byName = Object.fromEntries(agents.map((agent) => [agent.name, agent]));
    expect(byName['Live agent'].usage.MESSAGES).toBe(60);
    expect(byName['Gone agent']).toMatchObject({ deleted: true, usage: { MESSAGES: 60 } });
  });

  it('gives one agent its totals, feature split and days', async () => {
    const detail = await agentUsage(tenant.id, live.id);
    expect(detail.totals.MESSAGES).toBe(60);
    expect(detail.byFeature.CHAT).toBe(60);
    expect(detail.daily.at(-1).value).toBe(60);
    await expect(agentUsage(tenant.id, tenant.id)).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });
});

describe('activity', () => {
  it('pages newest first by cursor, without repeating or skipping a row', async () => {
    const seen = [];
    let cursor;
    for (let pages = 0; pages < 5; pages += 1) {
      const page = await usageActivity(tenant.id, { cursor, limit: 50 });
      seen.push(...page.data.map((row) => row.id));
      if (!page.nextCursor) break;
      cursor = page.nextCursor;
    }
    expect(seen).toHaveLength(120);
    expect(new Set(seen).size).toBe(120);
  });

  it('names team members, never customers, and filters', async () => {
    const page = await usageActivity(tenant.id, { limit: 6 });
    const names = new Set(page.data.map((row) => row.who.name));
    expect(names).toEqual(new Set(['Priya Shah', 'A customer']));
    expect(page.data.find((row) => row.agent?.id === gone.id).agent.name).toBe('Gone agent');

    const members = await usageActivity(tenant.id, { actorType: 'MEMBER', limit: 200 });
    expect(members.data).toHaveLength(40);
    expect(members.data.every((row) => row.who.type === 'MEMBER')).toBe(true);

    await expect(usageActivity(tenant.id, { cursor: 'not-a-cursor' })).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
  });

  it('exports every row as CSV', async () => {
    const csv = await activityCsv(tenant.id, {});
    expect(csv.trim().split('\n')).toHaveLength(121);
    expect(csv).not.toContain(member.email);
  });
});
