import { createHash, randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';

import { hash as argon2Hash, verify as argon2Verify } from '@node-rs/argon2';

import { env, isTest } from '../config/env.js';

/**
 * All password, token and key hashing for the platform.
 *
 * Three different primitives, for three different jobs:
 *
 *   passwords  → argon2id. Deliberately slow and memory-hard, because the
 *                threat is an offline attack against a stolen database.
 *   tokens/keys→ SHA-256 + a server-side pepper. These are already 32+ bytes of
 *                CSPRNG output, so there is nothing to brute-force; what matters
 *                is that a lookup stays O(1) on every single request.
 *   comparison → always constant-time. A byte-by-byte `===` on a secret leaks
 *                its prefix through timing.
 */

/**
 * argon2id parameters.
 *
 * OWASP's 2024 floor is 19 MiB / t=2 / p=1; production doubles the memory cost,
 * which roughly doubles an attacker's cost per guess while still hashing in
 * well under 100 ms on modest hardware.
 *
 * **Tests deliberately use the cheapest legal parameters.** The suite hashes
 * hundreds of passwords across parallel workers, and at 39 MiB each that is
 * gigabytes of transient allocation — enough to kill a Vitest worker outright,
 * which it did twice. Test hashes are thrown away at the end of the run and
 * defend nothing, so paying for them buys only a flaky suite.
 *
 * This is the one place the value differs by environment, and it is safe
 * because `isTest` is `NODE_ENV === 'test'`, which no deployed environment
 * ever sets.
 */
const ARGON2_OPTIONS = isTest
  ? { algorithm: 2, memoryCost: 8, timeCost: 1, parallelism: 1 }
  : { algorithm: 2, memoryCost: 39_936, timeCost: 3, parallelism: 1 };

/** @param {string} password @returns {Promise<string>} PHC-format hash */
export function hashPassword(password) {
  return argon2Hash(password, ARGON2_OPTIONS);
}

/**
 * Verify a password against any hash format the platform has ever written.
 *
 * The seed script (Phase 1) wrote scrypt hashes because argon2 had not been
 * chosen yet. Rather than invalidating those accounts, this recognises both and
 * reports whether the stored hash should be upgraded — the caller rehashes on
 * a successful login, so the old format drains away on its own.
 *
 * @param {string} storedHash
 * @param {string} password
 * @returns {Promise<{valid: boolean, needsRehash: boolean}>}
 */
export async function verifyPassword(storedHash, password) {
  if (!storedHash) return { valid: false, needsRehash: false };

  if (storedHash.startsWith('scrypt$')) {
    return { valid: verifyLegacyScrypt(storedHash, password), needsRehash: true };
  }

  try {
    const valid = await argon2Verify(storedHash, password, ARGON2_OPTIONS);
    return { valid, needsRehash: false };
  } catch {
    // A malformed hash must read as "wrong password", never as an exception
    // that a caller might treat differently from a failed login.
    return { valid: false, needsRehash: false };
  }
}

/** Legacy format written by prisma/seed.js: `scrypt$N$r$p$salt$hash`. */
function verifyLegacyScrypt(storedHash, password) {
  const parts = storedHash.split('$');
  if (parts.length !== 6) return false;

  const [, N, r, p, saltB64, expectedB64] = parts;
  try {
    const salt = Buffer.from(saltB64, 'base64');
    const expected = Buffer.from(expectedB64, 'base64');
    const actual = scryptSync(password, salt, expected.length, {
      N: Number(N),
      r: Number(r),
      p: Number(p),
    });
    return timingSafeEqual(actual, expected);
  } catch {
    return false;
  }
}

// -----------------------------------------------------------------------------
// Opaque secrets: refresh tokens, reset tokens, API keys
// -----------------------------------------------------------------------------

/**
 * @param {number} [bytes] entropy, not output length
 * @returns {string} URL-safe, no padding — survives being put in a link
 */
export function randomToken(bytes = 32) {
  return randomBytes(bytes).toString('base64url');
}

/**
 * Hash a high-entropy secret for storage.
 *
 * The pepper lives in the environment, not the database, so an attacker holding
 * a database dump still cannot verify a guessed key offline.
 *
 * @param {string} value
 */
export function hashSecret(value) {
  return createHash('sha256').update(`${env.API_KEY_PEPPER}:${value}`).digest('hex');
}

/**
 * Constant-time string comparison. Length is not secret here (all our secrets
 * are fixed-length), but the contents are.
 */
export function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}
