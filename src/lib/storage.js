import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { env, isProduction } from '../config/env.js';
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
 * Phase 13 adds a `cloudinaryDriver` implementing the same three functions and
 * switches on `STORAGE_DRIVER`. No caller changes.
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

function selectDriver() {
  if (isProduction) {
    throw new Error(
      'No production storage driver is configured. Set up Cloudinary (Phase 13) before deploying — ' +
        'the local driver writes to ephemeral container disk and would lose signed contracts.',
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
