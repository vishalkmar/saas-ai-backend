import { randomUUID } from 'node:crypto';

import { env } from '../config/env.js';
import { classifyUpload, uploadCatalog, uploadTypeFor } from '../config/upload-types.js';
import {
  buildUploadSignature,
  destroyResource,
  fetchResource,
  isCloudinaryConfigured,
} from '../lib/cloudinary.js';
import {
  ConflictError,
  NotFoundError,
  QuotaExceededError,
  requireId,
  ValidationError,
} from '../lib/errors.js';
import { createLogger } from '../lib/logger.js';
import { prisma } from '../lib/prisma.js';
import { contentMatchesType } from '../lib/file-signature.js';
import { storage } from '../lib/storage.js';
import { runAsSystem } from '../lib/tenant-scope.js';
import { queueIngestion } from './ingestion.service.js';
import { recordAudit } from './audit.service.js';
import { contentClassForSource, releaseSources, storageTotals, trackObject } from './storage-inventory.service.js';
import { getLimit } from './entitlement.service.js';
import { holdRoom, withLimitSlot } from './quota.service.js';

const log = createLogger('upload');

/**
 * Customer file uploads (modules 13.01–13.04, 13.11).
 *
 * ## The browser uploads; we sign and then verify
 *
 * Three steps, and the middle one does not involve this server:
 *
 *   1. `prepareUpload` — we decide the folder, the id and the limits, and sign
 *      them. Quota is checked here, against the size the client *claims*.
 *   2. the browser posts the file straight to Cloudinary.
 *   3. `completeUpload` — we read back from Cloudinary what actually landed,
 *      and the quota is checked **again**, against that.
 *
 * Step 3 is not belt-and-braces. Step 1 trusts a number the client typed, and a
 * client that wants to exceed its storage allowance simply reports a smaller
 * one. The only figure worth enforcing on is the one the storage provider
 * reports, and that figure does not exist until the file is there.
 *
 * A file that lands and then fails the real quota check is **deleted**, not
 * kept — an orphaned blob nobody has a row for is a bill nobody can explain.
 */

const MB = 1024 * 1024;

// =============================================================================
//  Quota (modules 13.04, 13.11)
// =============================================================================

/**
 * Bytes currently stored against a tenant's allowance.
 *
 * Soft-deleted sources are excluded: a customer who deleted a file expects the
 * space back, and billing them for it is indefensible. Whether the blob is
 * actually gone from Cloudinary is a separate cleanup problem — see the phase
 * log's follow-ups.
 */
export async function storageUsage(tenantId) {
  // Phase 48.2: everything the workspace stores — files, learned text, search
  // index, parsed copies, bot media, recordings, reports — from the inventory.
  const [totals, limit] = await Promise.all([storageTotals(tenantId), getLimit(tenantId, 'storage_bytes')]);

  // Phase 48.4: the effective limit (plan, override, add-ons, Free fallback).
  // 0 means no space; only `unlimited` means no limit.
  const usedBytes = totals.totalBytes;
  const { unlimited } = limit;
  const limitBytes = unlimited ? null : limit.value;

  return {
    usedBytes,
    usedMb: Math.round((usedBytes / MB) * 10) / 10,
    limitMb: unlimited ? null : Math.round((limitBytes / MB) * 10) / 10,
    limitBytes,
    remainingBytes: unlimited ? null : Math.max(0, limitBytes - usedBytes),
    unlimited,
    percentUsed: unlimited ? null : limitBytes > 0 ? Math.min(100, Math.round((usedBytes / limitBytes) * 100)) : 100,
    byCategory: totals.byCategory,
  };
}

/**
 * @throws {QuotaExceededError} when this file would not fit.
 */
async function assertFits(tenantId, sizeBytes) {
  const usage = await storageUsage(tenantId);
  if (usage.unlimited) return usage;

  if (usage.usedBytes + sizeBytes > usage.limitBytes) {
    throw new QuotaExceededError('storageMb', usage.limitMb, usage.usedMb);
  }
  return usage;
}

// =============================================================================
//  Validation (module 13.04)
// =============================================================================

/**
 * Decide whether a file may be uploaded at all, before anything is signed.
 *
 * Every rejection names the actual limit. "File too large" without the number
 * is a message that makes somebody try again with a file that is also too
 * large.
 *
 * @param {object} params
 * @param {string} params.filename
 * @param {number} params.sizeBytes
 * @param {string} [params.mimeType]
 */
export function validateUploadRequest({ filename, sizeBytes, mimeType = '' }) {
  const classified = classifyUpload(filename, mimeType);

  if (!classified.ok) {
    throw new ValidationError(
      { filename },
      classified.reason === 'no-extension'
        ? 'That file has no extension, so we cannot tell what it is. Rename it and try again.'
        : `We cannot read ${classified.extension} files. Accepted: ${acceptedSummary()}.`,
    );
  }

  const { entry, mismatch } = classified;

  if (mismatch) {
    // Not fatal on its own — browsers report the wrong MIME type routinely,
    // especially for .csv and .md. It is recorded, and the scanner is the one
    // that treats a contradiction between name and *content* as serious.
    log.debug({ filename, mimeType, expected: entry.mimeTypes }, 'Declared MIME type does not match');
  }

  if (sizeBytes <= 0) {
    throw new ValidationError({ filename }, 'That file is empty.');
  }

  const ceilingMb = Math.min(entry.maxMb, env.MAX_UPLOAD_MB);
  if (sizeBytes > ceilingMb * MB) {
    throw new ValidationError(
      { filename, sizeBytes, maxMb: ceilingMb },
      `${entry.label} files can be up to ${ceilingMb}MB. That one is ${formatMb(sizeBytes)}MB.`,
    );
  }

  return entry;
}

function acceptedSummary() {
  return [...new Set(uploadCatalog().flatMap((entry) => entry.extensions))].join(', ');
}

function formatMb(bytes) {
  return Math.round((bytes / MB) * 10) / 10;
}

// =============================================================================
//  Step 1 — sign (module 13.02)
// =============================================================================

/**
 * Everything the browser needs to upload one file, and a `DataSource` row in
 * `UPLOADED` waiting for it.
 *
 * The row is created **now**, before the file exists. That is deliberate: it
 * gives the upload an id to report back against, it means a browser that
 * crashes mid-upload leaves a visible trace rather than nothing, and it is the
 * only way `completeUpload` can tell an upload it authorised from one it did
 * not.
 *
 * The folder is derived from the tenant id here and signed. A client cannot
 * choose where its file lands, so it cannot land in another customer's folder.
 *
 * @param {string} tenantId
 * @param {object} params
 * @param {string} params.agentId
 * @param {string} params.filename
 * @param {number} params.sizeBytes
 * @param {string} [params.mimeType]
 * @param {string} [params.uploadedById]
 */
export async function prepareUpload(tenantId, { agentId, filename, sizeBytes, mimeType, uploadedById }) {
  const entry = validateUploadRequest({ filename, sizeBytes, mimeType });
  await assertFits(tenantId, sizeBytes);

  const agent = await prisma.agent.findFirst({ where: { id: agentId, tenantId, deletedAt: null } });
  if (!agent) throw new NotFoundError('Agent');

  const publicId = `tenants/${tenantId}/sources/${randomUUID()}`;

  const dataSource = await withLimitSlot(tenantId, 'data_sources', () => runAsSystem('create a pending data source', () =>
    prisma.dataSource.create({
      data: {
        tenantId,
        agentId,
        type: entry.type,
        name: filename,
        originalFilename: filename,
        mimeType: mimeType || null,
        status: 'UPLOADED',
        statusMessage: 'Waiting for the upload to finish.',
        storageProvider: isCloudinaryConfigured() ? 'cloudinary' : 'local',
        storagePublicId: publicId,
        uploadedById: uploadedById ?? null,
        // `sizeBytes` stays null until the provider tells us the real one.
        // Writing the claimed size here would put an unverified number into
        // the figure the storage quota is enforced on.
        metadata: { claimedSizeBytes: sizeBytes },
      },
    }),
  ));

  /*
   * Without Cloudinary the browser cannot upload directly, so it posts to this
   * API instead. Same three steps from the client's point of view — only the
   * destination changes — which keeps development working on a laptop with no
   * Cloudinary account.
   */
  if (!isCloudinaryConfigured()) {
    return {
      dataSourceId: dataSource.id,
      strategy: 'direct',
      uploadUrl: `${env.API_PUBLIC_URL}/v1/tenant/uploads/${dataSource.id}/content`,
      maxBytes: Math.min(entry.maxMb, env.MAX_UPLOAD_MB) * MB,
      type: entry.type,
    };
  }

  const signature = buildUploadSignature({
    folder: `${env.CLOUDINARY_FOLDER}/tenants/${tenantId}/sources`,
    publicId,
    resourceType: entry.resourceType,
  });

  return {
    dataSourceId: dataSource.id,
    strategy: 'cloudinary',
    maxBytes: Math.min(entry.maxMb, env.MAX_UPLOAD_MB) * MB,
    type: entry.type,
    ...signature,
  };
}

// =============================================================================
//  Step 3 — confirm what landed (module 13.03)
// =============================================================================

/**
 * The client says the upload finished. Verify it, record the real numbers, and
 * queue the file for ingestion.
 *
 * Nothing the client reports about the file itself is used. The only thing it
 * contributes is *which* pending row this was, and that row is scoped to the
 * caller's tenant, so it cannot nominate somebody else's.
 *
 * @param {string} tenantId
 * @param {string} dataSourceId
 */
export async function completeUpload(tenantId, dataSourceId) {
  requireId(dataSourceId, 'Upload');
  const dataSource = await prisma.dataSource.findFirst({
    where: { id: dataSourceId, tenantId, deletedAt: null },
  });
  if (!dataSource) throw new NotFoundError('Upload');

  if (dataSource.status !== 'UPLOADED' || dataSource.sizeBytes != null) {
    // Already confirmed. Returning the existing state rather than erroring:
    // a retried request from a flaky connection should be a no-op, not a
    // failure the customer has to interpret.
    return { dataSource: shapeSource(dataSource), alreadyComplete: true };
  }

  const entry = uploadTypeFor(dataSource.type);
  const resource = isCloudinaryConfigured()
    ? await fetchResource(dataSource.storagePublicId, entry?.resourceType ?? 'raw')
    : await localResource(dataSource);

  if (!resource) {
    throw new ConflictError('That upload has not arrived at the storage provider.');
  }

  // The real size, from the provider, checked against the real allowance and
  // held (Phase 48.5) until the file is in the inventory, so two uploads
  // finishing at once cannot both squeeze into the last of the space.
  let releaseStorage = async () => {};
  try {
    releaseStorage = await holdRoom(tenantId, 'storage_bytes', resource.sizeBytes);
  } catch (error) {
    await discard(dataSource, entry?.resourceType, 'It would have exceeded your storage allowance.');
    throw error;
  }

  const ceilingMb = Math.min(entry?.maxMb ?? env.MAX_UPLOAD_MB, env.MAX_UPLOAD_MB);
  if (resource.sizeBytes > ceilingMb * MB) {
    await releaseStorage();
    await discard(dataSource, entry?.resourceType, `It is larger than the ${ceilingMb}MB limit.`);
    throw new ValidationError(
      { maxMb: ceilingMb, sizeBytes: resource.sizeBytes },
      `That file is ${formatMb(resource.sizeBytes)}MB. ${entry?.label ?? 'These'} files can be up to ${ceilingMb}MB.`,
    );
  }

  const updated = await runAsSystem('confirm an upload', () =>
    prisma.dataSource.update({
      where: { id: dataSource.id },
      data: {
        sizeBytes: resource.sizeBytes,
        checksum: resource.checksum,
        storageUrl: resource.url,
        pageCount: resource.pageCount ?? null,
        durationSeconds: resource.durationSeconds ?? null,
        status: 'UPLOADED',
        statusMessage: 'Queued for processing.',
        metadata: {
          ...(dataSource.metadata ?? {}),
          format: resource.format ?? null,
          confirmedAt: new Date().toISOString(),
        },
      },
    }),
  );

  // Phase 48.2: the uploaded file, in the storage inventory.
  await trackObject({
    tenantId,
    agentId: dataSource.agentId,
    category: 'TRAINING_FILE',
    contentClass: contentClassForSource(dataSource.type),
    bytes: resource.sizeBytes,
    ownerType: 'data_source',
    ownerId: dataSource.id,
    name: dataSource.originalFilename ?? dataSource.name,
    storageKey: dataSource.storagePublicId,
    provider: dataSource.storageProvider,
    ...(dataSource.uploadedById ? { createdByType: 'MEMBER', createdById: dataSource.uploadedById } : {}),
  });

  await releaseStorage();

  const job = await queueIngestion({
    tenantId,
    agentId: dataSource.agentId,
    dataSourceId: dataSource.id,
  });

  await recordAudit({
    action: 'data_source.uploaded',
    entityType: 'DataSource',
    entityId: dataSource.id,
    tenantId,
    after: { name: updated.name, type: updated.type, sizeBytes: updated.sizeBytes },
  });

  return { dataSource: shapeSource(updated), jobId: job.id, alreadyComplete: false };
}

/**
 * Accept the bytes directly. Only used when Cloudinary is not configured — the
 * development and self-hosted path.
 *
 * @param {string} tenantId
 * @param {string} dataSourceId
 * @param {Buffer} buffer
 */
export async function receiveDirectUpload(tenantId, dataSourceId, buffer) {
  requireId(dataSourceId, 'Upload');
  const dataSource = await prisma.dataSource.findFirst({
    where: { id: dataSourceId, tenantId, deletedAt: null, status: 'UPLOADED', sizeBytes: null },
  });
  if (!dataSource) throw new NotFoundError('Upload');

  const entry = uploadTypeFor(dataSource.type);
  const ceilingMb = Math.min(entry?.maxMb ?? env.MAX_UPLOAD_MB, env.MAX_UPLOAD_MB);

  if (buffer.length > ceilingMb * MB) {
    throw new ValidationError(
      { maxMb: ceilingMb },
      `That file is ${formatMb(buffer.length)}MB. ${entry?.label ?? 'These'} files can be up to ${ceilingMb}MB.`,
    );
  }

  // Security phase: the bytes must be what the name claims (magic numbers).
  if (!contentMatchesType(dataSource.type, buffer)) {
    throw new ValidationError(
      { type: dataSource.type },
      `That file's contents do not match its type (${entry?.label ?? dataSource.type}). Upload the original file.`,
    );
  }

  await storage().put(dataSource.storagePublicId, buffer, {
    contentType: dataSource.mimeType ?? 'application/octet-stream',
  });

  return completeUpload(tenantId, dataSourceId);
}

/** The local driver's answer to `fetchResource`. */
async function localResource(dataSource) {
  try {
    const buffer = await storage().get(dataSource.storagePublicId);
    const { createHash } = await import('node:crypto');

    return {
      publicId: dataSource.storagePublicId,
      url: `${env.API_PUBLIC_URL}/v1/files/${encodeURI(dataSource.storagePublicId)}`,
      sizeBytes: buffer.length,
      format: null,
      checksum: createHash('sha256').update(buffer).digest('hex'),
      pageCount: null,
      durationSeconds: null,
    };
  } catch {
    return null;
  }
}

/**
 * Remove a file that arrived but may not stay, and say why on the row.
 *
 * The row is kept, soft-deleted, rather than erased: a customer who watched an
 * upload fail deserves to see it in the list with a reason, not to find that
 * nothing ever happened.
 */
async function discard(dataSource, resourceType, reason) {
  if (isCloudinaryConfigured()) {
    await destroyResource(dataSource.storagePublicId, resourceType ?? 'raw').catch(() => {});
  } else {
    await storage()
      .remove(dataSource.storagePublicId)
      .catch(() => {});
  }

  await runAsSystem('discard a rejected upload', () =>
    prisma.dataSource.update({
      where: { id: dataSource.id },
      data: { status: 'FAILED', statusMessage: `This file was not kept. ${reason}`, deletedAt: new Date() },
    }),
  );
  await releaseSources(dataSource.id);

  log.info({ dataSourceId: dataSource.id, reason }, 'Discarded an upload');
}

function shapeSource(source) {
  return {
    id: source.id,
    agentId: source.agentId,
    name: source.name,
    type: source.type,
    status: source.status,
    statusMessage: source.statusMessage,
    sizeBytes: source.sizeBytes,
    mimeType: source.mimeType,
    pageCount: source.pageCount,
    durationSeconds: source.durationSeconds,
    // How many passages the file became. The list uses it to decide whether
    // there is anything to show, and it is the honest answer to "did this
    // actually get read?" — a 90-page PDF that produced two passages did not.
    chunkCount: source.chunkCount,

    /*
     * Crawl details, and only for a crawl.
     *
     * `metadata` is deliberately not returned whole: a pasted HTML source
     * keeps its entire markup there, so a list of twenty of them would be
     * megabytes of duplicated page source in a response nobody wanted.
     */
    ...(source.type === 'WEBPAGE'
      ? {
          sourceUrl: source.sourceUrl,
          crawlDepth: source.crawlDepth,
          refreshInterval: source.refreshInterval,
          nextRefreshAt: source.nextRefreshAt,
          crawl: {
            pageCount: source.metadata?.parsed?.pageCount ?? null,
            pages: source.metadata?.parsed?.pages ?? [],
            warnings: source.metadata?.parsed?.warnings ?? [],
            skippedCount: source.metadata?.parsed?.skippedCount ?? 0,
          },
        }
      : {}),
    createdAt: source.createdAt,
    updatedAt: source.updatedAt,
  };
}

// =============================================================================
//  Listing and removal
// =============================================================================

/**
 * @param {string} tenantId
 * @param {object} [filters]
 */
export async function listDataSources(tenantId, { agentId, status, limit = 100 } = {}) {
  const sources = await prisma.dataSource.findMany({
    where: {
      tenantId,
      deletedAt: null,
      // Synced records (2026-12-11) are listed on the Data Sync tab, not here.
      type: { notIn: ['RECORD', 'DATABASE_TABLE'] },
      ...(agentId ? { agentId } : {}),
      ...(status ? { status } : {}),
    },
    orderBy: { createdAt: 'desc' },
    take: limit,
  });

  return sources.map(shapeSource);
}

/**
 * Soft delete, and free the storage allowance.
 *
 * The stored blob is removed too. Keeping it would mean a customer who deleted
 * a document still has it sitting in our account, which is the wrong answer to
 * both "did you delete my data" and "why is the storage bill this high".
 */
export async function removeDataSource(tenantId, dataSourceId) {
  const dataSource = await prisma.dataSource.findFirst({
    where: { id: dataSourceId, tenantId, deletedAt: null },
  });
  if (!dataSource) throw new NotFoundError('Data source');

  const entry = uploadTypeFor(dataSource.type);

  if (dataSource.storagePublicId) {
    if (isCloudinaryConfigured()) {
      await destroyResource(dataSource.storagePublicId, entry?.resourceType ?? 'raw').catch(() => {});
    } else {
      await storage()
        .remove(dataSource.storagePublicId)
        .catch(() => {});
    }
  }

  await runAsSystem('delete a data source', async () => {
    // Cancel anything still queued for it, or a worker will claim a job for a
    // file that no longer exists and record a failure nobody caused.
    await prisma.ingestionJob.updateMany({
      where: { dataSourceId, status: { in: ['QUEUED', 'FAILED'] } },
      data: { status: 'CANCELLED', finishedAt: new Date(), nextRunAt: null },
    });

    /*
     * The passages go for real, not soft.
     *
     * The row is soft-deleted so the customer keeps a record that the document
     * existed. The chunks are what retrieval searches, and a soft-deleted
     * document whose passages still come back is a document that was not
     * deleted — the agent carries on answering from a file the customer
     * believes they removed. Phase 17 deletes the vectors alongside these.
     */
    await prisma.knowledgeChunk.deleteMany({ where: { dataSourceId } });

    await prisma.dataSource.update({
      where: { id: dataSourceId },
      data: { deletedAt: new Date(), status: 'ARCHIVED' },
    });
  });
  await releaseSources(dataSourceId);

  await recordAudit({
    action: 'data_source.deleted',
    entityType: 'DataSource',
    entityId: dataSourceId,
    tenantId,
    before: { name: dataSource.name, sizeBytes: dataSource.sizeBytes },
  });

  return { id: dataSourceId, deleted: true };
}
