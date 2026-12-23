import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { prisma } from '../../src/lib/prisma.js';
import { runAsSystem } from '../../src/lib/tenant-scope.js';
import { alarmValue, createAlarm, deleteAlarm, evaluateAlarms, listAlarms, updateAlarm } from '../../src/services/alarm.service.js';
import { forgetEntitlements } from '../../src/services/entitlement.service.js';

/** Phase 48.14 — alarms and budgets. */
const suffix = String(Date.now()).slice(-9);
const cleanup = { tenants: [], plans: [] };
let tenant;
const NO_AGENT = '00000000-0000-0000-0000-000000000000';

beforeAll(async () => {
  await runAsSystem('alarm fixtures', async () => {
    const plan = await prisma.plan.create({ data: { key: `al-${suffix}`, name: 'Alarm plan', currency: 'INR' } });
    cleanup.plans.push(plan.id);
    const version = await prisma.planVersion.create({ data: { planId: plan.id, version: 1, isCurrent: true, monthlyPriceMinor: 50_000 } });
    await prisma.planLimit.createMany({
      data: [
        { planVersionId: version.id, key: 'messages_per_period', value: 100n, mode: 'OVERAGE', overagePriceMinor: 1_000, overageUnit: 10n },
        { planVersionId: version.id, key: 'storage_bytes', value: 1000n },
      ],
    });
    tenant = await prisma.tenant.create({ data: { slug: `al-${suffix}`, name: 'Alarm Co', status: 'ACTIVE', contactEmail: `al-${suffix}@test.dev` } });
    cleanup.tenants.push(tenant.id);
    await prisma.subscription.create({
      data: {
        tenantId: tenant.id,
        planId: plan.id,
        planVersionId: version.id,
        status: 'ACTIVE',
        amountMinor: 50_000,
        currentPeriodStart: new Date(Date.now() - 86_400_000),
        currentPeriodEnd: new Date(Date.now() + 29 * 86_400_000),
      },
    });
  });
  forgetEntitlements();
});

afterAll(async () => {
  await runAsSystem('alarm teardown', async () => {
    await prisma.tenant.deleteMany({ where: { id: { in: cleanup.tenants } } });
    await prisma.planVersion.deleteMany({ where: { planId: { in: cleanup.plans } } });
    await prisma.plan.deleteMany({ where: { id: { in: cleanup.plans } } });
  });
}, 60_000);

const notices = () =>
  runAsSystem('alarm notices', () => prisma.notificationEvent.count({ where: { tenantId: tenant.id, type: 'usage.alarm' } }));
const addMessages = (quantity, minutesAgo = 5) => {
  const at = new Date(Date.now() - minutesAgo * 60_000);
  at.setUTCMinutes(0, 0, 0);
  return runAsSystem('messages', async () => {
    await prisma.usageRollupHourly.upsert({
      where: { tenantId_bucketStart_agentId_metric_feature: { tenantId: tenant.id, bucketStart: at, agentId: NO_AGENT, metric: 'MESSAGES', feature: 'CHAT' } },
      create: { tenantId: tenant.id, bucketStart: at, agentId: NO_AGENT, metric: 'MESSAGES', feature: 'CHAT', quantity: BigInt(quantity), events: 1 },
      update: { quantity: BigInt(quantity) },
    });
    await prisma.usageRecord.deleteMany({ where: { tenantId: tenant.id, metric: 'MESSAGES' } });
    // Already in the hourly row above, as the rollup job leaves it (written before its cursor).
    await prisma.usageRecord.create({ data: { tenantId: tenant.id, metric: 'MESSAGES', quantity, unit: 'messages', periodDate: new Date(), feature: 'CHAT', occurredAt: at, recordedAt: new Date('2000-01-01T00:00:00Z') } });
  });
};

describe('alarms', () => {
  it('start with storage and messages at 80%, once', async () => {
    const first = await listAlarms(tenant.id);
    expect(first.alarms.map((alarm) => alarm.name).sort()).toEqual(['Messages 80% used', 'Storage 80% full']);
    for (const alarm of first.alarms) await deleteAlarm(tenant.id, alarm.id);
    expect((await listAlarms(tenant.id)).alarms).toEqual([]); // deleted defaults do not come back
  });

  it('go off once when a number crosses, stay quiet while it stays, and come back to OK', async () => {
    const alarm = await createAlarm(tenant.id, { name: 'Busy day', source: 'metric', metric: 'MESSAGES', window: 'DAY', comparator: 'ABOVE', threshold: 50 });
    await addMessages(20);
    await evaluateAlarms({ tenantId: tenant.id });
    expect((await listAlarms(tenant.id)).alarms[0]).toMatchObject({ state: 'OK', lastValue: 20 });

    await addMessages(80);
    await evaluateAlarms({ tenantId: tenant.id });
    await evaluateAlarms({ tenantId: tenant.id });
    const { alarms, history } = await listAlarms(tenant.id);
    expect(alarms.find((item) => item.id === alarm.id)).toMatchObject({ state: 'ALARM', lastValue: 80 });
    expect(history.filter((event) => event.toState === 'ALARM')).toHaveLength(1);
    expect(await notices()).toBe(1);

    await addMessages(10);
    await evaluateAlarms({ tenantId: tenant.id });
    expect((await listAlarms(tenant.id)).alarms.find((item) => item.id === alarm.id).state).toBe('OK');
    expect(await notices()).toBe(1);
  });

  it('watch how full a limit is, and the month’s estimated charges', async () => {
    await addMessages(130); // 130% of 100; 30 over in blocks of 10 at ₹10 → ₹30
    const limit = await createAlarm(tenant.id, { name: 'Messages over', source: 'limit', limitKey: 'messages_per_period', threshold: 100 });
    const budget = await createAlarm(tenant.id, { name: 'Budget', source: 'budget', threshold: 52_000 });
    expect(await alarmValue({ ...limit, tenantId: tenant.id })).toBe(130);
    expect(await alarmValue({ ...budget, tenantId: tenant.id })).toBe(50_000 + 3_000);
    await evaluateAlarms({ tenantId: tenant.id });
    const states = Object.fromEntries((await listAlarms(tenant.id)).alarms.map((alarm) => [alarm.name, alarm.state]));
    expect(states).toMatchObject({ 'Messages over': 'ALARM', Budget: 'ALARM' });
  });

  it('restart from "not known" when the rule changes, and refuse nonsense', async () => {
    const { alarms } = await listAlarms(tenant.id);
    const budget = alarms.find((alarm) => alarm.name === 'Budget');
    expect((await updateAlarm(tenant.id, budget.id, { threshold: 99_000 })).state).toBe('INSUFFICIENT_DATA');
    await expect(createAlarm(tenant.id, { name: 'x', source: 'metric', metric: 'STORAGE_MB', threshold: 1 })).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
    await expect(createAlarm(tenant.id, { name: 'x', source: 'limit', limitKey: 'nope', threshold: 1 })).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
    await expect(updateAlarm(tenant.id, tenant.id, { threshold: 1 })).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });
});
