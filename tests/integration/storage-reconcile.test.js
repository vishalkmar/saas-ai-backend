import { mkdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { prisma } from '../../src/lib/prisma.js';
import { storageRoot } from '../../src/lib/storage.js';
import { runAsSystem } from '../../src/lib/tenant-scope.js';
import { releaseOwner, trackObject } from '../../src/services/storage-inventory.service.js';
import {
  backfillStorageSnapshots,
  findStorageOrphans,
  reconcileStorage,
  writeStorageSnapshot,
} from '../../src/services/storage-reconcile.service.js';
import {
  largestItems,
  recentStorageChanges,
  storageBreakdown,
  storageGrowth,
} from '../../src/services/storage-query.service.js';

/**
 * Phase 48.3 — the nightly reconcile, daily snapshots, the storage queries and
 * the search for files no record accounts for.
 */
const suffix = String(Date.now()).slice(-9);
let tenant;
let agent;
let member;
let source;
const files = [];

beforeAll(async () => {
  await runAsSystem('reconcile fixtures', async () => {
    tenant = await prisma.tenant.create({
      data: { slug: `rec-${suffix}`, name: 'Reconcile', status: 'ACTIVE', contactEmail: `rec-${suffix}@test.dev` },
    });
    agent = await prisma.agent.create({ data: { tenantId: tenant.id, name: 'Sales agent', slug: `rec-${suffix}` } });
    member = await prisma.tenantUser.create({
      data: { tenantId: tenant.id, email: `rec-${suffix}@test.dev`, firstName: 'Priya', lastName: 'Shah', role: 'EDITOR' },
    });
    source = await prisma.dataSource.create({
      data: {
        tenantId: tenant.id,
        agentId: agent.id,
        type: 'PDF',
        name: 'catalogue.pdf',
        status: 'INDEXED',
        sizeBytes: 3_000_000,
        storagePublicId: `tenants/${tenant.id}/sources/${suffix}`,
        uploadedById: member.id,
      },
    });
    await prisma.knowledgeChunk.create({
      data: {
        tenantId: tenant.id,
        agentId: agent.id,
        dataSourceId: source.id,
        chunkIndex: 0,
        content: 'x'.repeat(1000),
        contentHash: `rh-${suffix}`,
        namespace: 'test',
      },
    });
    const conversation = await prisma.conversation.create({
      data: { tenantId: tenant.id, agentId: agent.id, channel: 'WEB_WIDGET' },
    });
    await prisma.message.create({
      data: { tenantId: tenant.id, conversationId: conversation.id, role: 'USER', content: 'y'.repeat(500) },
    });
  });
});

afterAll(async () => {
  for (const file of files) await rm(file, { force: true });
  await runAsSystem('reconcile teardown', async () => {
    await prisma.storageOrphan.deleteMany({ where: { tenantId: tenant.id } });
    await prisma.tenant.deleteMany({ where: { id: tenant.id } });
  });
}, 60_000);

const objects = () =>
  runAsSystem('read objects', () =>
    prisma.storageObject.findMany({ where: { tenantId: tenant.id }, orderBy: { category: 'asc' } }),
  );

describe('the nightly reconcile', () => {
  it('measures what nothing recorded, corrects what was wrong, and reports the drift', async () => {
    // A writer that forgot its hook would leave nothing; one that recorded a wrong size leaves this.
    await trackObject({
      tenantId: tenant.id,
      agentId: agent.id,
      category: 'TRAINING_FILE',
      contentClass: 'PDF',
      bytes: 10,
      ownerType: 'data_source',
      ownerId: source.id,
    });

    const result = await reconcileStorage({ tenantId: tenant.id });

    const live = Object.fromEntries((await objects()).filter((o) => !o.deletedAt).map((o) => [o.category, Number(o.bytes)]));
    expect(live).toEqual({ TRAINING_FILE: 3_000_000, LEARNED_TEXT: 1000, CONVERSATIONS: 500 });
    expect(result.drifts).toEqual([{ tenantId: tenant.id, before: 10, after: 3_001_000 }]);

    const [file] = (await objects()).filter((o) => o.category === 'TRAINING_FILE');
    expect([file.createdByType, file.createdById]).toEqual(['SYSTEM', null]); // first writer kept

    // Run again: nothing moves.
    expect((await reconcileStorage({ tenantId: tenant.id })).drifts).toEqual([]);
  });

  it('gives back the space of an owner that is gone', async () => {
    await runAsSystem('delete source', () =>
      prisma.dataSource.update({ where: { id: source.id }, data: { deletedAt: new Date() } }),
    );
    const result = await reconcileStorage({ tenantId: tenant.id });
    expect(result.steps.releasedSources).toBe(2); // the file and its learned text

    const live = (await objects()).filter((o) => !o.deletedAt).map((o) => o.category);
    expect(live).toEqual(['CONVERSATIONS']);

    await runAsSystem('restore source', () =>
      prisma.dataSource.update({ where: { id: source.id }, data: { deletedAt: null } }),
    );
    await reconcileStorage({ tenantId: tenant.id });
  });
});

describe('snapshots and the storage queries', () => {
  it('writes today’s snapshot, rebuilds earlier days as approximate, and charts them', async () => {
    expect(await writeStorageSnapshot({ tenantId: tenant.id })).toBe(3);
    expect(await writeStorageSnapshot({ tenantId: tenant.id })).toBe(3); // rewritten, not doubled

    await runAsSystem('age the objects', () =>
      prisma.storageObject.updateMany({ where: { tenantId: tenant.id }, data: { createdAt: new Date(Date.now() - 3 * 86_400_000) } }),
    );
    await backfillStorageSnapshots({ days: 5, tenantId: tenant.id });

    const growth = await storageGrowth(tenant.id, { days: 7 });
    expect(growth.length).toBeGreaterThanOrEqual(3);
    const today = growth.at(-1);
    expect(today.approximate).toBe(false);
    expect(today.totalBytes).toBe(3_001_500);
    expect(today.byCategory).toEqual({ TRAINING_FILE: 3_000_000, LEARNED_TEXT: 1000, CONVERSATIONS: 500 });
    expect(growth[0].approximate).toBe(true);
  });

  it('breaks storage down by category, type, agent and person, with names', async () => {
    const breakdown = await storageBreakdown(tenant.id);
    expect(breakdown.totalBytes).toBe(3_001_500);
    expect(breakdown.byCategory.map((row) => row.category)).toEqual(['TRAINING_FILE', 'LEARNED_TEXT', 'CONVERSATIONS']);
    expect(breakdown.byAgent).toEqual([expect.objectContaining({ name: 'Sales agent', deleted: false, bytes: 3_001_500 })]);
    expect(breakdown.byPerson.map((row) => row.name)).toEqual(
      expect.arrayContaining(['Automatic (training, syncs)', 'Your customers']),
    );

    const [largest] = await largestItems(tenant.id, { limit: 1 });
    expect([largest.category, largest.bytes]).toEqual(['TRAINING_FILE', 3_000_000]);

    // A report generated and then deleted shows on the timeline twice.
    const reportId = '7a1f0c2e-1111-4b2b-8c3c-00000' + suffix.slice(-7);
    await trackObject({ tenantId: tenant.id, category: 'REPORT', contentClass: 'PDF', bytes: 50, ownerType: 'report', ownerId: reportId });
    await releaseOwner('report', reportId);

    const changes = await recentStorageChanges(tenant.id, { limit: 50 });
    expect(changes.some((change) => change.change === 'removed')).toBe(true);
    expect(changes.some((change) => change.change === 'added')).toBe(true);
  });
});

describe('files no record accounts for', () => {
  it('adopts old bot media, lists true orphans, and deletes nothing', async () => {
    const mediaId = '0d3c3c1e-5b2a-4e8e-9f00-0000000' + suffix.slice(-5);
    const media = path.join(storageRoot, 'bot-media', tenant.id, `${mediaId}.jpg`);
    const stray = path.join(storageRoot, 'tenants', tenant.id, 'sources', `stray-${suffix}`);
    for (const [file, bytes] of [[media, 1234], [stray, 4321]]) {
      await mkdir(path.dirname(file), { recursive: true });
      await writeFile(file, Buffer.alloc(bytes, 1));
      files.push(file);
    }

    const result = await findStorageOrphans({});
    expect(result.adopted).toBeGreaterThanOrEqual(1);

    const adopted = (await objects()).find((o) => o.category === 'BOT_MEDIA');
    expect([adopted.ownerId, Number(adopted.bytes), adopted.contentClass]).toEqual([mediaId, 1234, 'IMAGE']);

    const orphans = await runAsSystem('read orphans', () =>
      prisma.storageOrphan.findMany({ where: { tenantId: tenant.id, removedAt: null } }),
    );
    expect(orphans.map((o) => [o.key, Number(o.bytes)])).toEqual([[`tenants/${tenant.id}/sources/stray-${suffix}`, 4321]]);
  });
});
