import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { prisma } from '../../src/lib/prisma.js';
import { runAsSystem } from '../../src/lib/tenant-scope.js';
import { deleteOrphan, listOrphans, platformCsv, platformOverview, workspaceUsageForStaff } from '../../src/services/platform-usage.service.js';

/** Phase 48.17 — the staff view of usage across workspaces. */
const suffix = String(Date.now()).slice(-9);
const NO_AGENT = '00000000-0000-0000-0000-000000000000';
const cleanup = { tenants: [], plans: [], orphans: [] };
let busy;
let quiet;

beforeAll(async () => {
  await runAsSystem('platform usage fixtures', async () => {
    const plan = await prisma.plan.create({ data: { key: `pu-${suffix}`, name: 'Platform plan', currency: 'INR' } });
    cleanup.plans.push(plan.id);
    const version = await prisma.planVersion.create({ data: { planId: plan.id, version: 1, isCurrent: true } });
    busy = await prisma.tenant.create({ data: { slug: `pu-busy-${suffix}`, name: '=Busy Co', status: 'ACTIVE', contactEmail: `pu-b-${suffix}@test.dev` } });
    quiet = await prisma.tenant.create({ data: { slug: `pu-quiet-${suffix}`, name: 'Quiet Co', status: 'ACTIVE', contactEmail: `pu-q-${suffix}@test.dev` } });
    cleanup.tenants.push(busy.id, quiet.id);
    const period = { currentPeriodStart: new Date(Date.now() - 86_400_000), currentPeriodEnd: new Date(Date.now() + 29 * 86_400_000) };
    await prisma.subscription.create({ data: { tenantId: busy.id, planId: plan.id, planVersionId: version.id, status: 'ACTIVE', amountMinor: 1_200_000, billingCycle: 'YEARLY', ...period } });

    const hour = new Date(Math.floor(Date.now() / 3_600_000) * 3_600_000 - 3_600_000);
    const daysAgo = (n) => new Date(hour.getTime() - n * 86_400_000);
    await prisma.usageRollupHourly.createMany({
      data: [
        { tenantId: busy.id, bucketStart: hour, agentId: NO_AGENT, metric: 'MESSAGES', feature: 'CHAT', quantity: 900n, events: 900 },
        { tenantId: busy.id, bucketStart: daysAgo(3), agentId: NO_AGENT, metric: 'MESSAGES', feature: 'CHAT', quantity: 70n, events: 70 },
        { tenantId: busy.id, bucketStart: hour, agentId: NO_AGENT, metric: 'API_CALLS', feature: 'API', quantity: 40n, events: 40 },
        { tenantId: quiet.id, bucketStart: daysAgo(2), agentId: NO_AGENT, metric: 'MESSAGES', feature: 'CHAT', quantity: 300n, events: 300 },
      ],
    });
    await prisma.usageRollup.create({ data: { tenantId: busy.id, periodDate: daysAgo(1), metric: 'MESSAGES', quantity: 970, costMinor: 25_000 } });
    await prisma.storageObject.create({
      data: { tenantId: quiet.id, category: 'TRAINING_FILE', contentClass: 'PDF', bytes: 5_000_000n, ownerType: 'data_source', ownerId: quiet.id },
    });
    const orphan = await prisma.storageOrphan.create({ data: { provider: 'local', key: `orphans/${suffix}/lost.pdf`, bytes: 1234n, tenantId: quiet.id } });
    const claimed = await prisma.storageOrphan.create({ data: { provider: 'local', key: `orphans/${suffix}/claimed.pdf`, bytes: 99n, tenantId: quiet.id } });
    await prisma.storageObject.create({
      data: { tenantId: quiet.id, category: 'TRAINING_FILE', contentClass: 'PDF', bytes: 99n, ownerType: 'report', ownerId: busy.id, storageKey: claimed.key },
    });
    cleanup.orphans.push(orphan.id, claimed.id);
  });
});

afterAll(async () => {
  await runAsSystem('platform usage teardown', async () => {
    await prisma.storageOrphan.deleteMany({ where: { id: { in: cleanup.orphans } } });
    await prisma.tenant.deleteMany({ where: { id: { in: cleanup.tenants } } });
    await prisma.planVersion.deleteMany({ where: { planId: { in: cleanup.plans } } });
    await prisma.plan.deleteMany({ where: { id: { in: cleanup.plans } } });
  });
}, 60_000);

describe('platform overview', () => {
  it('shows revenue, cost, margin, usage and storage per workspace, and flags sudden growth', async () => {
    const overview = await platformOverview();
    const b = overview.workspaces.find((w) => w.id === busy.id);
    const q = overview.workspaces.find((w) => w.id === quiet.id);
    expect(b).toMatchObject({ revenueMinor: 100_000, costMinor: 25_000, marginMinor: 75_000, messages: 970, apiCalls: 40, plan: { name: 'Platform plan' } });
    expect(b.anomaly).toMatchObject({ messagesToday: 900, dailyAverage: 10 });
    expect(q).toMatchObject({ revenueMinor: 0, storageBytes: 5_000_099, anomaly: null });
    expect(overview.totals.workspaces).toBeGreaterThanOrEqual(2);
    expect(overview.top.messages.some((row) => row.id === busy.id)).toBe(true);
    expect(overview.plans.find((plan) => plan.name === 'Platform plan')).toMatchObject({ subscribers: 1, mrrMinor: 100_000 });

    const csv = platformCsv({ workspaces: [b] });
    expect(csv.split('\n')[1]).toMatch(/^'=Busy Co,/);
  });

  it('opens one workspace for staff with its limits and storage', async () => {
    const view = await workspaceUsageForStaff(quiet.id);
    expect(view.limits.limits.length).toBeGreaterThan(0);
    expect(view.storage).toBeTruthy();
    expect(view.overview).toBeTruthy();
  });
});

describe('unaccounted files', () => {
  it('lists them and deletes only a file no record has claimed since', async () => {
    const list = await listOrphans({ limit: 5000 });
    expect(list.items.find((row) => row.id === cleanup.orphans[0])).toMatchObject({ tenantName: 'Quiet Co', bytes: 1234 });

    expect(await deleteOrphan(cleanup.orphans[0])).toMatchObject({ removed: true, bytes: 1234 });
    expect(await deleteOrphan(cleanup.orphans[1])).toMatchObject({ removed: false, reason: expect.stringMatching(/record/) });
    expect(await deleteOrphan(cleanup.orphans[0])).toMatchObject({ removed: false });
  });
});
