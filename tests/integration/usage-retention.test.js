import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { prisma } from '../../src/lib/prisma.js';
import { runAsSystem } from '../../src/lib/tenant-scope.js';
import { applyRetention } from '../../src/services/usage-retention.service.js';

/** Phase 48.18 — retention never drops what the hourly totals have not counted. */
const suffix = String(Date.now()).slice(-9);
const NO_AGENT = '00000000-0000-0000-0000-000000000000';
const DAY = 86_400_000;
let tenant;
let savedCursor;
const now = new Date();
const old = new Date(now.getTime() - 420 * DAY);
const recent = new Date(now.getTime() - 10 * DAY);

beforeAll(async () => {
  await runAsSystem('retention fixtures', async () => {
    savedCursor = await prisma.jobCursor.findUnique({ where: { name: 'usage-rollups-hourly' } });
    tenant = await prisma.tenant.create({ data: { slug: `ret-${suffix}`, name: 'Retention Co', status: 'ACTIVE', contactEmail: `ret-${suffix}@test.dev` } });
    const record = (at) => ({ tenantId: tenant.id, metric: 'MESSAGES', quantity: 1, unit: 'messages', occurredAt: at, recordedAt: at, periodDate: at, periodStart: at });
    await prisma.usageRecord.createMany({ data: [record(old), record(recent)] });
    await prisma.usageRollupHourly.createMany({
      data: [old, recent].map((at) => ({ tenantId: tenant.id, bucketStart: at, agentId: NO_AGENT, metric: 'MESSAGES', feature: 'CHAT', quantity: 1n, events: 1 })),
    });
    const alarm = await prisma.alarm.findFirst({ where: { tenantId: tenant.id } });
    expect(alarm).toBeNull();
  });
});

afterAll(async () => {
  await runAsSystem('retention teardown', async () => {
    await prisma.tenant.deleteMany({ where: { id: tenant.id } });
    if (savedCursor) await prisma.jobCursor.upsert({ where: { name: savedCursor.name }, create: { name: savedCursor.name, position: savedCursor.position }, update: { position: savedCursor.position } });
    else await prisma.jobCursor.deleteMany({ where: { name: 'usage-rollups-hourly' } });
  });
}, 60_000);

const counts = () =>
  runAsSystem('count', () =>
    Promise.all([prisma.usageRecord.count({ where: { tenantId: tenant.id } }), prisma.usageRollupHourly.count({ where: { tenantId: tenant.id } })]),
  );

describe('retention', () => {
  it('keeps raw usage the hourly totals have not counted, then removes only what is past 13 months', async () => {
    await runAsSystem('cursor behind', () =>
      prisma.jobCursor.upsert({ where: { name: 'usage-rollups-hourly' }, create: { name: 'usage-rollups-hourly', position: new Date(old.getTime() - DAY) }, update: { position: new Date(old.getTime() - DAY) } }),
    );
    await applyRetention({ now });
    expect(await counts()).toEqual([2, 1]);

    await runAsSystem('cursor current', () => prisma.jobCursor.update({ where: { name: 'usage-rollups-hourly' }, data: { position: now } }));
    await applyRetention({ now });
    expect(await counts()).toEqual([1, 1]);
  });
});
