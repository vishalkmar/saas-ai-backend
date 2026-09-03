import { createCipheriv, createDecipheriv, randomBytes, timingSafeEqual } from 'node:crypto';

import { env } from '../config/env.js';
import { createLogger } from './logger.js';

const log = createLogger('field-crypto');

/**
 * Encrypting a secret we have to be able to read back.
 *
 * ## Why this is not hashing
 *
 * Passwords and API keys we *issue* are hashed — they are only ever compared,
 * never recovered. A third party's access token is different: the WhatsApp
 * connector has to present the customer's real token to Meta on every send, so
 * it must come back out. That means encryption, and encryption means a key that
 * lives somewhere other than the database.
 *
 * ## AES-256-GCM, and why the tag matters
 *
 * GCM authenticates as well as encrypts. Without that, an attacker who can
 * write to the database can flip bits in a ciphertext and the decryption
 * happily returns different plaintext — which for a URL or a phone number means
 * traffic quietly redirected somewhere else. The tag makes tampering an error
 * rather than a surprise.
 *
 * ## Refusing to run without a key
 *
 * `encryptSecret` throws when `FIELD_ENCRYPTION_KEY` is unset, rather than
 * storing plaintext and warning. A customer connecting WhatsApp is handing over
 * a token that can message their customers as them; storing that in the clear
 * because a deployment was misconfigured is not a degraded mode, it is the
 * breach. Failing at the moment of the decision is what makes it fixable.
 *
 * ## The stored shape
 *
 * `v1.<iv>.<tag>.<ciphertext>`, all base64url. Versioned from the first day so a
 * key rotation or an algorithm change can read old values while writing new
 * ones — retrofitting a version prefix onto unprefixed data is a migration
 * nobody enjoys.
 */

const VERSION = 'v1';
const ALGORITHM = 'aes-256-gcm';
const IV_BYTES = 12;
const KEY_BYTES = 32;

/** @returns {{ available: boolean, reason?: string }} */
export function encryptionCapability() {
  if (!env.FIELD_ENCRYPTION_KEY) {
    return {
      available: false,
      reason:
        'Storing third-party credentials needs FIELD_ENCRYPTION_KEY — 32 random bytes, ' +
        'base64-encoded. Generate one with: openssl rand -base64 32',
    };
  }

  try {
    readKey();
    return { available: true };
  } catch (error) {
    return { available: false, reason: error.message };
  }
}

function readKey() {
  const raw = env.FIELD_ENCRYPTION_KEY;
  if (!raw) throw new Error(encryptionCapability().reason);

  const key = Buffer.from(raw, 'base64');

  if (key.length !== KEY_BYTES) {
    /*
     * A short key is not "weaker encryption" — `createCipheriv` throws, so the
     * first customer to connect an integration discovers it. Better to say what
     * is wrong than to let that be the error they see.
     */
    throw new Error(
      `FIELD_ENCRYPTION_KEY must decode to exactly ${KEY_BYTES} bytes; got ${key.length}. ` +
        'Generate one with: openssl rand -base64 32',
    );
  }

  return key;
}

/**
 * Encrypt a string.
 *
 * @param {string} plaintext
 * @returns {string} `v1.<iv>.<tag>.<ciphertext>`
 */
export function encryptSecret(plaintext) {
  const key = readKey();
  // Random per message, never reused: a repeated IV under the same key in GCM
  // leaks the plaintext difference and, worse, the authentication key itself.
  const iv = randomBytes(IV_BYTES);

  const cipher = createCipheriv(ALGORITHM, key, iv);
  const ciphertext = Buffer.concat([cipher.update(String(plaintext), 'utf8'), cipher.final()]);

  return [
    VERSION,
    iv.toString('base64url'),
    cipher.getAuthTag().toString('base64url'),
    ciphertext.toString('base64url'),
  ].join('.');
}

/**
 * Decrypt a value produced by `encryptSecret`.
 *
 * @param {string} stored
 * @returns {string}
 */
export function decryptSecret(stored) {
  const parts = String(stored ?? '').split('.');

  if (parts.length !== 4 || parts[0] !== VERSION) {
    throw new Error('That stored value is not in a format this build can decrypt.');
  }

  const [, iv, tag, ciphertext] = parts;
  const decipher = createDecipheriv(ALGORITHM, readKey(), Buffer.from(iv, 'base64url'));
  decipher.setAuthTag(Buffer.from(tag, 'base64url'));

  try {
    return Buffer.concat([
      decipher.update(Buffer.from(ciphertext, 'base64url')),
      decipher.final(),
    ]).toString('utf8');
  } catch {
    /*
     * `final()` throws when the tag does not match: the data was changed, or the
     * key is not the one it was written with. Both are worth shouting about —
     * silently returning nothing would look like "the customer never connected".
     */
    log.error('A stored secret failed its authentication check');
    throw new Error('That stored value could not be decrypted. It may have been altered.');
  }
}

/** Whether a value looks like something this module wrote. */
export function isEncrypted(value) {
  return typeof value === 'string' && value.startsWith(`${VERSION}.`);
}

/**
 * Encrypt the named fields of an object, leaving the rest alone.
 *
 * Integrations store a mixture — a token that must be protected next to a phone
 * number that has to be searchable and shown back to the customer. Encrypting
 * the whole blob would make the readable half unusable.
 *
 * @param {object} value
 * @param {string[]} secretFields
 */
export function encryptFields(value, secretFields) {
  const out = { ...value };

  for (const field of secretFields) {
    const current = out[field];
    if (typeof current !== 'string' || current === '') continue;
    // Idempotent, so re-saving a record that was loaded encrypted does not
    // double-wrap it into something nothing can read.
    out[field] = isEncrypted(current) ? current : encryptSecret(current);
  }

  return out;
}

/**
 * The reverse. Fields that cannot be decrypted are omitted rather than thrown
 * over, so one damaged secret does not make a whole integration unreadable —
 * the caller sees the field is missing and can ask the customer to reconnect.
 *
 * @param {object} value
 * @param {string[]} secretFields
 */
export function decryptFields(value, secretFields) {
  const out = { ...value };

  for (const field of secretFields) {
    if (!isEncrypted(out[field])) continue;

    try {
      out[field] = decryptSecret(out[field]);
    } catch (error) {
      log.error({ field, err: error }, 'Could not decrypt a stored field');
      delete out[field];
    }
  }

  return out;
}

/**
 * Show a secret without showing it.
 *
 * Enough for somebody to recognise which token is stored — "is that the one I
 * pasted?" — and useless to anybody who reads it over a shoulder or out of a
 * screenshot.
 *
 * @param {string} secret
 */
export function maskSecret(secret) {
  const value = String(secret ?? '');
  if (value.length <= 8) return '••••';
  return `${value.slice(0, 4)}••••${value.slice(-4)}`;
}

/** Constant-time comparison, for verify tokens we hold both sides of. */
export function secretsMatch(a, b) {
  const left = Buffer.from(String(a ?? ''), 'utf8');
  const right = Buffer.from(String(b ?? ''), 'utf8');

  // Length is not secret here, and `timingSafeEqual` throws on a mismatch.
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}
