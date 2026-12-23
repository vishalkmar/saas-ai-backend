import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { prisma } from '../../src/lib/prisma.js';
import { runAsSystem } from '../../src/lib/tenant-scope.js';
import {
  contentClassForMime,
  contentClassForSource,
  releaseOwner,
  releaseSources,
  storageTotals,
  trackLearned,
  trackObject,
} from '../../src/services/storage-inventory.service.js';
import { storageUsage } from '../../src/services/upload.service.js';

/**
 * Phase 48.2 — the storage inventory: upsert per owner and category, measured
 * learned text and search index, space given back on delete, and the storage
 * total read from it.
 */
const suffix = String(Date.now()).slice(-9);
let tenant;
let agent;
let source;

beforeAll(async () => {
  await runAsSystem('inventory fixtures', async () => {
    tenant = await prisma.tenant.create({
      data: { slug: `inv-${suffix}`, name: 'Inventory', status: 'ACTIVE', contactEmail: `inv-${suffix}@test.dev` },
    });
    agent = await prisma.agent.create({ data: { tenantId: tenant.id, name: 'Inv agent', slug: `inv-${suffix}` } });
    source = await prisma.dataSource.create({
      data: { tenantId: tenant.id, agentId: agent.id, type: 'PDF', name: 'price-list.pdf', status: 'INDEXED' },
    });
  });
});

afterAll(async () => {
  await runAsSystem('inventory teardown', () => prisma.tenant.deleteMany({ where: { id: tenant.id } }));
}, 60_000);

const file = (bytes) => ({
  tenantId: tenant.id,
  agentId: agent.id,
  category: 'TRAINING_FILE',
  contentClass: 'PDF',
  bytes,
  ownerType: 'data_source',
  ownerId: source.id,
  name: 'price-list.pdf',
});

describe('the storage inventory', () => {
  it('maps sources and file types to content classes', () => {
    expect(['PDF', 'DOCX', 'CSV', 'WEBPAGE', 'DATABASE_TABLE', 'NEW'].map(contentClassForSource)).toEqual([
      'PDF',
      'DOCUMENT',
      'SPREADSHEET',
      'WEB_PAGE',
      'DATABASE',
      'OTHER',
    ]);
    expect(['image/png', 'audio/ogg', 'application/pdf', 'application/zip'].map(contentClassForMime)).toEqual([
      'IMAGE',
      'AUDIO',
      'PDF',
      'OTHER',
    ]);
  });

  it('replaces an owner’s size instead of adding to it', async () => {
    await trackObject(file(1000));
    await trackObject(file(2500)); // the same file, learned again

    const rows = await runAsSystem('read', () =>
      prisma.storageObject.findMany({ where: { tenantId: tenant.id, category: 'TRAINING_FILE' } }),
    );
    expect(rows).toHaveLength(1);
    expect(rows[0].bytes).toBe(2500n);
    expect(rows[0].createdByType).toBe('SYSTEM');
  });

  it('measures learned text and the search index from what is really stored', async () => {
    const text = 'Runner X2 costs ₹4,999.'; // multi-byte characters count as bytes
    await runAsSystem('chunks', async () => {
      const chunk = await prisma.knowledgeChunk.create({
        data: {
          tenantId: tenant.id,
          agentId: agent.id,
          dataSourceId: source.id,
          chunkIndex: 0,
          content: text,
          contentHash: `h-${suffix}`,
          namespace: 'test',
        },
      });
      await prisma.$executeRaw`
        INSERT INTO chunk_embeddings (chunk_id, version, model, dimensions, embedding)
        VALUES (${chunk.id}::uuid, 1, 'test', 2048, array_fill(0.5::real, ARRAY[2048])::vector)`;
    });

    const measured = await trackLearned({ ...source });
    expect(measured.text).toBe(Buffer.byteLength(text, 'utf8'));
    expect(measured.vectors).toBeGreaterThanOrEqual(2048 * 4);

    const totals = await storageTotals(tenant.id);
    expect(totals.byCategory.LEARNED_TEXT.bytes).toBe(measured.text);
    expect(totals.byCategory.VECTORS.bytes).toBe(measured.vectors);
    expect(totals.totalBytes).toBe(2500 + measured.text + measured.vectors);
  });

  it('counts everything stored toward the workspace’s storage', async () => {
    const usage = await storageUsage(tenant.id);
    const totals = await storageTotals(tenant.id);
    expect(usage.usedBytes).toBe(totals.totalBytes);
    expect(Object.keys(usage.byCategory).sort()).toEqual(['LEARNED_TEXT', 'TRAINING_FILE', 'VECTORS']);
  });

  it('gives the space back when an owner is deleted, and back again if it returns', async () => {
    expect(await releaseSources(source.id)).toBe(3);
    expect((await storageTotals(tenant.id)).totalBytes).toBe(0);
    expect(await releaseOwner('data_source', source.id)).toBe(0); // nothing left to release

    await trackObject(file(700));
    expect((await storageTotals(tenant.id)).totalBytes).toBe(700);
  });

  it('never throws into the caller', async () => {
    await expect(trackObject({ ...file(1), ownerId: 'not-a-uuid' })).resolves.toBeNull();
  });
});
