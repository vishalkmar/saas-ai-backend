import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { env, isProduction } from '../config/env.js';
import { destroyResource, fetchResource, isCloudinaryConfigured, signParams } from './cloudinary.js';
import { NotFoundError } from './errors.js';
import { createLogger } from './logger.js';

const log = createLogger('storage');

/**
 * File storage, behind one interface.
 *
 * Cloudinary is the production target (spec §4) but the account is not
 * provisioned yet, and Phase 4 needs somewhere to put signed contract PDFs
 * *now*. Rather than blocking the phase or hardcoding Cloudinary calls that
 * cannot be run, everything goes through this seam:
 *
 *   put(key, buffer, meta) → { url, checksum, sizeBytes }
 *   get(key)               → Buffer
 *   remove(key)
 *
 * Phase 13 added `cloudinaryDriver` behind the same three functions, selected
 * by `STORAGE_DRIVER`. No caller changed.
 *
 * The local driver refuses to run in production on purpose: silently writing a
 * customer's signed contract to a container's ephemeral disk is worse than
 * failing loudly at boot.
 */

const here = path.dirname(fileURLToPath(import.meta.url));
const STORAGE_ROOT = path.resolve(here, '../../storage');

/**
 * Keys arrive from route params and database rows. A key containing `..` would
 * otherwise let a caller read or write anywhere on the filesystem, so the
 * resolved path is checked against the root rather than the string being
 * sanitised — normalisation bugs are how path traversal survives sanitising.
 */
function resolveKey(key) {
  const target = path.resolve(STORAGE_ROOT, key);
  const root = path.resolve(STORAGE_ROOT);

  if (target !== root && !target.startsWith(root + path.sep)) {
    throw new Error(`Refusing a storage key that escapes the storage root: ${key}`);
  }
  return target;
}

const localDriver = {
  name: 'local',

  async put(key, buffer, { contentType } = {}) {
    const target = resolveKey(key);
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, buffer);

    const checksum = createHash('sha256').update(buffer).digest('hex');
    log.debug({ key, sizeBytes: buffer.length, contentType }, 'Stored a file locally');

    return {
      // Served through the API rather than as a filesystem path, so the same
      // shape works when Cloudinary starts returning real URLs.
      url: `${env.API_PUBLIC_URL}/v1/files/${encodeURI(key)}`,
      key,
      checksum,
      sizeBytes: buffer.length,
    };
  },

  async get(key) {
    const target = resolveKey(key);
    if (!existsSync(target)) throw new NotFoundError('File');
    return fs.readFile(target);
  },

  async remove(key) {
    const target = resolveKey(key);
    await fs.rm(target, { force: true });
  },
};

/**
 * Cloudinary, through the same three functions.
 *
 * This is the server-side path — contract PDFs, generated reports, anything
 * this process produces itself. Customer *uploads* do not come through here:
 * the browser posts them straight to Cloudinary with a signature, because
 * routing a 200MB video through Express costs the bandwidth twice and occupies
 * a request worker for minutes. See `src/lib/cloudinary.js`.
 */
const cloudinaryDriver = {
  name: 'cloudinary',

  async put(key, buffer, { contentType } = {}) {
    const { publicId, resourceType } = keyToPublicId(key);
    const timestamp = Math.floor(Date.now() / 1000);
    const params = { public_id: publicId, timestamp, overwrite: 'true' };

    const form = new FormData();
    form.append('file', new Blob([buffer], { type: contentType || 'application/octet-stream' }));
    form.append('api_key', env.CLOUDINARY_API_KEY);
    form.append('signature', signParams(params, env.CLOUDINARY_API_SECRET));
    for (const [name, value] of Object.entries(params)) form.append(name, String(value));

    const url = `https://api.cloudinary.com/v1_1/${env.CLOUDINARY_CLOUD_NAME}/${resourceType}/upload`;
    const response = await fetch(url, { method: 'POST', body: form, signal: AbortSignal.timeout(60_000) });

    if (!response.ok) {
      const body = await response.text().catch(() => '');
      log.error({ key, status: response.status, body: body.slice(0, 500) }, 'Cloudinary upload failed');
      throw new Error(`Cloudinary rejected an upload (${response.status})`);
    }

    const body = await response.json();
    return {
      url: body.secure_url,
      key,
      // Cloudinary's etag is an MD5 of the stored bytes. The local driver
      // returns SHA-256, and callers only ever compare a checksum with itself,
      // so the difference is recorded rather than papered over.
      checksum: body.etag ?? createHash('sha256').update(buffer).digest('hex'),
      sizeBytes: body.bytes ?? buffer.length,
    };
  },

  async get(key) {
    const { publicId, resourceType } = keyToPublicId(key);
    const resource = await fetchResource(publicId, resourceType);
    if (!resource) throw new NotFoundError('File');

    const response = await fetch(resource.url, { signal: AbortSignal.timeout(60_000) });
    if (!response.ok) throw new NotFoundError('File');
    return Buffer.from(await response.arrayBuffer());
  },

  async remove(key) {
    const { publicId, resourceType } = keyToPublicId(key);
    await destroyResource(publicId, resourceType);
  },
};

/**
 * Storage keys are paths (`contracts/abc/signed.pdf`); Cloudinary public ids
 * are paths without an extension, and the extension decides the resource type.
 * PDFs are `image` to Cloudinary, which is surprising enough to be worth
 * saying out loud — filing them as `raw` loses page counts and thumbnails.
 */
function keyToPublicId(key) {
  const withoutExt = key.replace(/\.[^./]+$/, '');
  const ext = (key.match(/\.([^./]+)$/)?.[1] ?? '').toLowerCase();

  const resourceType = ['jpg', 'jpeg', 'png', 'gif', 'webp', 'svg', 'pdf'].includes(ext)
    ? 'image'
    : ['mp4', 'mov', 'webm', 'mp3', 'wav', 'm4a', 'ogg'].includes(ext)
      ? 'video'
      : 'raw';

  return { publicId: `${env.CLOUDINARY_FOLDER}/${withoutExt}`, resourceType };
}

function selectDriver() {
  const wanted = env.STORAGE_DRIVER;

  if (wanted === 'cloudinary' || (wanted === 'auto' && isCloudinaryConfigured())) {
    if (!isCloudinaryConfigured()) {
      throw new Error(
        'STORAGE_DRIVER=cloudinary but CLOUDINARY_CLOUD_NAME / API_KEY / API_SECRET are not all set.',
      );
    }
    log.info('Using Cloudinary for file storage');
    return cloudinaryDriver;
  }

  if (isProduction) {
    throw new Error(
      'No production storage driver is configured. Set CLOUDINARY_CLOUD_NAME, CLOUDINARY_API_KEY and ' +
        'CLOUDINARY_API_SECRET before deploying — the local driver writes to ephemeral container disk ' +
        'and would lose signed contracts and customer uploads.',
    );
  }
  return localDriver;
}

let driver = null;

/** @returns {typeof localDriver} */
export function storage() {
  driver ??= selectDriver();
  return driver;
}

/** Test seam. */
export function setStorageDriver(next) {
  driver = next;
}

export const storageRoot = STORAGE_ROOT;
