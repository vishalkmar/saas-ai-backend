import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { prisma } from '../../src/lib/prisma.js';
import { runAsSystem } from '../../src/lib/tenant-scope.js';
import { forgetEntitlements, getLimit } from '../../src/services/entitlement.service.js';
import {
  approveRequest,
  cancelRequest,
  expireOverrides,
  listQuotaRequests,
  listWorkspaceRequests,
  rejectRequest,
  removeOverride,
  requestMore,
  setOverride,
  workspaceLimitsForStaff,
} from '../../src/services/quota-request.service.js';

/** Phase 48.16 — quota requests and overrides. */
const suffix = String(Date.now()).slice(-9);
const cleanup = { tenants: [], plans: [] };
let tenant;

beforeAll(async () => {
  await runAsSystem('quota request fixtures', async () => {
    const plan = await prisma.plan.create({ data: { key: `qr-${suffix}`, name: 'Request plan', currency: 'INR' } });
    cleanup.plans.push(plan.id);
    const version = await prisma.planVersion.create({ data: { planId: plan.id, version: 1, isCurrent: true } });
    await prisma.planLimit.createMany({
      data: [
        { planVersionId: version.id, key: 'bots', value: 5n },
        { planVersionId: version.id, key: 'messages_per_period', value: 1000n },
        { planVersionId: version.id, key: 'ai_agents', unlimited: true },
      ],
    });
    tenant = await prisma.tenant.create({ data: { slug: `qr-${suffix}`, name: 'Request Co', status: 'ACTIVE', contactEmail: `qr-${suffix}@test.dev` } });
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
  });
  forgetEntitlements();
});

afterAll(async () => {
  await runAsSystem('quota request teardown', async () => {
    await prisma.tenant.deleteMany({ where: { id: { in: cleanup.tenants } } });
    await prisma.planVersion.deleteMany({ where: { planId: { in: cleanup.plans } } });
    await prisma.plan.deleteMany({ where: { id: { in: cleanup.plans } } });
  });
}, 60_000);

describe('asking for more', () => {
  it('approving raises the limit at once, staff see usage beside it, and both sides hear', async () => {
    const asked = await requestMore(tenant.id, { key: 'bots', requestedValue: 20, reason: 'Seasonal campaign bots' });
    expect(asked).toMatchObject({ status: 'PENDING', currentValue: 5, requestedValue: 20 });

    const queue = await listQuotaRequests();
    const mine = queue.find((row) => row.id === asked.id);
    expect(mine).toMatchObject({ tenant: { name: 'Request Co' }, usage: { used: 0, value: 5 } });

    const approved = await approveRequest(asked.id, { value: 15, note: 'Fifteen for now' });
    expect(approved).toMatchObject({ status: 'APPROVED', grantedValue: 15 });
    const bots = await getLimit(tenant.id, 'bots');
    expect([bots.value, bots.source]).toEqual([15, 'override']);

    const notices = await runAsSystem('notices', () =>
      prisma.notificationEvent.findMany({ where: { tenantId: tenant.id, type: { in: ['usage.quota_requested', 'usage.quota_request_decided'] } } }),
    );
    expect(notices.map((notice) => notice.type).sort()).toEqual(['usage.quota_request_decided', 'usage.quota_requested']);
    await expect(approveRequest(asked.id, {})).rejects.toMatchObject({ code: 'CONFLICT' });
  });

  it('declining needs a reason, and the customer sees it', async () => {
    const asked = await requestMore(tenant.id, { key: 'messages_per_period', requestedValue: 5000, reason: 'Launch week traffic' });
    await expect(rejectRequest(asked.id, { note: '' })).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
    await rejectRequest(asked.id, { note: 'Upgrade to Growth for this volume.' });
    const mine = (await listWorkspaceRequests(tenant.id)).find((row) => row.id === asked.id);
    expect(mine).toMatchObject({ status: 'REJECTED', decisionNote: 'Upgrade to Growth for this volume.' });
  });

  it('refuses what cannot be raised, asking for less, and too many waiting', async () => {
    await expect(requestMore(tenant.id, { key: 'ai_agents', requestedValue: 9, reason: 'More agents please' })).rejects.toMatchObject({ code: 'CONFLICT' });
    await expect(requestMore(tenant.id, { key: 'max_file_bytes', requestedValue: 9, reason: 'Bigger files please' })).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
    await expect(requestMore(tenant.id, { key: 'messages_per_period', requestedValue: 10, reason: 'Fewer is not more' })).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });

    const open = [];
    for (let index = 0; index < 5; index += 1) open.push(await requestMore(tenant.id, { key: 'messages_per_period', requestedValue: 2000 + index, reason: 'Need a bit more' }));
    await expect(requestMore(tenant.id, { key: 'messages_per_period', requestedValue: 9000, reason: 'One more time' })).rejects.toMatchObject({ code: 'CONFLICT' });
    for (const row of open) await cancelRequest(tenant.id, row.id);
  });
});

describe('overrides', () => {
  it('can be set and removed by staff, and expire on their date', async () => {
    await setOverride(tenant.id, 'messages_per_period', { value: 50_000, reason: 'Pilot', expiresAt: new Date(Date.now() + 86_400_000) });
    expect((await getLimit(tenant.id, 'messages_per_period')).value).toBe(50_000);
    const staffView = await workspaceLimitsForStaff(tenant.id);
    expect(staffView.limits.find((limit) => limit.key === 'messages_per_period').override).toMatchObject({ value: 50_000, reason: 'Pilot', expired: false });

    await expireOverrides({ now: new Date(Date.now() + 2 * 86_400_000) });
    expect((await getLimit(tenant.id, 'messages_per_period')).value).toBe(1000);

    await removeOverride(tenant.id, 'bots');
    expect((await getLimit(tenant.id, 'bots')).value).toBe(5);
    await expect(removeOverride(tenant.id, 'bots')).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });
});
