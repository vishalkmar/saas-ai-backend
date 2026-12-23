import { createHash } from 'node:crypto';

import { env } from '../config/env.js';
import { AppError } from './errors.js';
import { createLogger } from './logger.js';

const log = createLogger('cloudinary');

/**
 * Cloudinary, without the SDK.
 *
 * The upload signature is one SHA-1 over sorted `key=value` pairs plus the API
 * secret, and the two REST calls needed here are plain multipart POSTs. Pulling
 * in the official SDK for that would add a dependency that reaches for
 * `process.env` on its own, keeps global mutable config, and would have to be
 * neutralised in tests anyway.
 *
 * ## The browser uploads directly; the file never touches this server
 *
 * A 200MB video routed through Express costs us the bandwidth twice, occupies a
 * request worker for minutes, and hits body-size limits that exist for good
 * reasons. Instead the browser asks for a signature, posts the file straight to
 * Cloudinary, and tells us what landed.
 *
 * That shape has one consequence that decides much of `upload.service.js`:
 * **the client reports the result, so the client can lie.** The signature is
 * what constrains it — `folder`, `public_id` and the resource limits are inside
 * the signed material, so a client cannot move the upload into another
 * customer's folder or quietly raise its own size cap. Everything the client
 * reports afterwards that is *not* signed (size, format) is re-read from
 * Cloudinary before it is trusted.
 */

const API_BASE = 'https://api.cloudinary.com/v1_1';

/** @returns {boolean} whether the account is provisioned. */
export function isCloudinaryConfigured() {
  return Boolean(env.CLOUDINARY_CLOUD_NAME && env.CLOUDINARY_API_KEY && env.CLOUDINARY_API_SECRET);
}

function requireConfig() {
  if (!isCloudinaryConfigured()) {
    throw new AppError({
      code: 'STORAGE_NOT_CONFIGURED',
      message: 'File storage is not configured on this deployment.',
      status: 503,
    });
  }
  return {
    cloudName: env.CLOUDINARY_CLOUD_NAME,
    apiKey: env.CLOUDINARY_API_KEY,
    apiSecret: env.CLOUDINARY_API_SECRET,
  };
}

/**
 * Cloudinary's signature: sorted `k=v` joined by `&`, secret appended, SHA-1.
 *
 * `file`, `api_key`, `resource_type` and `cloud_name` are excluded by
 * Cloudinary's own rule — signing them would produce a signature the service
 * rejects. Empty values are dropped for the same reason.
 *
 * @param {Record<string, string|number>} params
 * @param {string} apiSecret
 */
export function signParams(params, apiSecret) {
  const signable = Object.entries(params)
    .filter(([key, value]) => !EXCLUDED.has(key) && value !== undefined && value !== null && value !== '')
    .map(([key, value]) => [key, String(value)])
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([key, value]) => `${key}=${value}`)
    .join('&');

  return createHash('sha1')
    .update(signable + apiSecret)
    .digest('hex');
}

const EXCLUDED = new Set(['file', 'api_key', 'resource_type', 'cloud_name', 'signature']);

/**
 * Everything a browser needs to post one file straight to Cloudinary.
 *
 * The returned `signature` covers `folder`, `public_id`, `timestamp` and the
 * transformation/limit parameters — so those are not negotiable by the client.
 * `api_key` and `cloud_name` travel unsigned because they are public by design.
 *
 * @param {object} params
 * @param {string} params.folder     tenant-scoped, decided here and never by the client
 * @param {string} params.publicId
 * @param {'image'|'video'|'raw'} params.resourceType
 * @param {number} [params.expiresInSeconds]
 * @param {Record<string, string|number>} [params.extra]
 */
export function buildUploadSignature({
  folder,
  publicId,
  resourceType = 'raw',
  expiresInSeconds = 15 * 60,
  extra = {},
}) {
  const { cloudName, apiKey, apiSecret } = requireConfig();

  const timestamp = Math.floor(Date.now() / 1000);
  const params = {
    timestamp,
    folder,
    public_id: publicId,
    // Cloudinary overwrites by default; a second upload to the same public id
    // would silently replace a file another DataSource row still points at.
    overwrite: 'false',
    unique_filename: 'false',
    ...extra,
  };

  return {
    uploadUrl: `${API_BASE}/${cloudName}/${resourceType}/upload`,
    cloudName,
    apiKey,
    resourceType,
    /*
     * Cloudinary itself only enforces the timestamp within its own tolerance
     * (one hour). This is the window *we* consider valid, returned so the
     * client can tell a stale signature from a rejected one — and so the
     * complete-upload call can refuse a signature older than it should be.
     */
    expiresAt: new Date((timestamp + expiresInSeconds) * 1000).toISOString(),
    params: { ...params, api_key: apiKey, signature: signParams(params, apiSecret) },
  };
}

/**
 * Read back what Cloudinary actually stored.
 *
 * Called after the client says an upload finished, because the client's report
 * of size and format is not evidence. This is the evidence.
 *
 * @param {string} publicId
 * @param {'image'|'video'|'raw'} resourceType
 */
export async function fetchResource(publicId, resourceType = 'raw') {
  const { cloudName, apiKey, apiSecret } = requireConfig();

  const url = `${API_BASE}/${cloudName}/resources/${resourceType}/upload/${encodeURIComponent(publicId)}`;
  const auth = Buffer.from(`${apiKey}:${apiSecret}`).toString('base64');

  const response = await fetch(url, {
    headers: { authorization: `Basic ${auth}` },
    signal: AbortSignal.timeout(15_000),
  });

  if (response.status === 404) return null;
  if (!response.ok) {
    const body = await response.text().catch(() => '');
    log.error({ publicId, status: response.status, body: body.slice(0, 500) }, 'Cloudinary read failed');
    throw new AppError({
      code: 'STORAGE_UNAVAILABLE',
      message: 'Could not confirm the upload with the storage provider.',
      status: 502,
    });
  }

  const body = await response.json();
  return {
    publicId: body.public_id,
    url: body.secure_url,
    sizeBytes: body.bytes,
    format: body.format,
    resourceType: body.resource_type,
    checksum: body.etag ?? null,
    pageCount: body.pages ?? null,
    durationSeconds: body.duration ? Math.round(body.duration) : null,
    createdAt: body.created_at,
  };
}

/**
 * Delete a stored file. Used when a record is discarded before it is ever
 * ingested — an orphaned blob nobody has a row for is a bill nobody can explain.
 *
 * @param {string} publicId
 * @param {'image'|'video'|'raw'} resourceType
 */
export async function destroyResource(publicId, resourceType = 'raw') {
  const { cloudName, apiKey, apiSecret } = requireConfig();

  const timestamp = Math.floor(Date.now() / 1000);
  const signature = signParams({ public_id: publicId, timestamp }, apiSecret);

  const form = new URLSearchParams({
    public_id: publicId,
    timestamp: String(timestamp),
    api_key: apiKey,
    signature,
  });

  const response = await fetch(`${API_BASE}/${cloudName}/${resourceType}/destroy`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: form,
    signal: AbortSignal.timeout(15_000),
  });

  if (!response.ok) {
    // Logged, not thrown: the caller is usually already cleaning up after a
    // failure, and turning a failed cleanup into a second failure helps nobody.
    log.warn({ publicId, status: response.status }, 'Could not delete a stored file');
    return false;
  }
  return true;
}

/**
 * Every stored file under a folder, page by page (Phase 48.3: finding files no
 * record accounts for). Yields `{ publicId, bytes, resourceType }`.
 *
 * @param {string} prefix  e.g. `tenants/`
 * @param {{ maxItems?: number }} [options]
 */
export async function* listResources(prefix, { maxItems = 100_000 } = {}) {
  const { cloudName, apiKey, apiSecret } = requireConfig();
  const auth = Buffer.from(`${apiKey}:${apiSecret}`).toString('base64');
  let seen = 0;

  for (const resourceType of ['raw', 'image', 'video']) {
    let cursor = null;
    do {
      const query = new URLSearchParams({ type: 'upload', prefix, max_results: '500' });
      if (cursor) query.set('next_cursor', cursor);
      const response = await fetch(`${API_BASE}/${cloudName}/resources/${resourceType}?${query}`, {
        headers: { authorization: `Basic ${auth}` },
        signal: AbortSignal.timeout(30_000),
      });
      if (!response.ok) {
        log.error({ status: response.status, resourceType }, 'Cloudinary listing failed');
        throw new AppError({ code: 'STORAGE_UNAVAILABLE', message: 'Could not list stored files.', status: 502 });
      }
      const body = await response.json();
      for (const resource of body.resources ?? []) {
        yield { publicId: resource.public_id, bytes: resource.bytes ?? 0, resourceType };
        seen += 1;
        if (seen >= maxItems) return;
      }
      cursor = body.next_cursor ?? null;
    } while (cursor);
  }
}
