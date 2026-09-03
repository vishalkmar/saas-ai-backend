import { randomBytes } from 'node:crypto';

import { afterAll, describe, expect, it, vi } from 'vitest';

/**
 * Encrypting a customer's third-party credentials.
 *
 * A WhatsApp access token can message that customer's own customers as them. A
 * leaked database backup containing one in the clear is not an inconvenience,
 * it is the breach — so this file checks the three properties that make the
 * difference: that plaintext never survives, that tampering is detected rather
 * than silently decrypting to something else, and that a misconfigured
 * deployment refuses to store anything at all.
 */

const KEY = randomBytes(32).toString('base64');
const original = process.env.FIELD_ENCRYPTION_KEY;

process.env.FIELD_ENCRYPTION_KEY = KEY;

const {
  decryptFields,
  decryptSecret,
  encryptFields,
  encryptSecret,
  isEncrypted,
  maskSecret,
  secretsMatch,
} = await import('../../src/lib/field-crypto.js');

afterAll(() => {
  if (original === undefined) delete process.env.FIELD_ENCRYPTION_KEY;
  else process.env.FIELD_ENCRYPTION_KEY = original;
});

// =============================================================================

describe('encrypting a secret', () => {
  it('comes back as it went in', () => {
    const token = 'EAAG1234567890abcdefghijklmnop';
    expect(decryptSecret(encryptSecret(token))).toBe(token);
  });

  it('survives characters a token really contains', () => {
    const awkward = 'a/b+c=d_e-f.g|h~i "j" \n ünïcodé 🔐';
    expect(decryptSecret(encryptSecret(awkward))).toBe(awkward);
  });

  it('leaves no trace of the plaintext', () => {
    const stored = encryptSecret('EAAG-super-secret-token');

    // The obvious failure: a "cipher" that is really base64.
    expect(stored).not.toContain('secret');
    expect(stored).not.toContain('EAAG');
    expect(Buffer.from(stored.split('.').at(-1), 'base64url').toString('utf8')).not.toContain(
      'secret',
    );
  });

  it('produces a different ciphertext every time', () => {
    /*
     * A fixed IV would make identical tokens produce identical ciphertext, so
     * anyone with the database could tell which customers share a token — and
     * in GCM a reused IV under the same key leaks the authentication key
     * itself.
     */
    const first = encryptSecret('same-token');
    const second = encryptSecret('same-token');

    expect(first).not.toBe(second);
    expect(decryptSecret(first)).toBe(decryptSecret(second));
  });

  it('is versioned, so a key rotation can read what came before', () => {
    expect(encryptSecret('x').startsWith('v1.')).toBe(true);
    expect(isEncrypted(encryptSecret('x'))).toBe(true);
    expect(isEncrypted('EAAG-plain-token')).toBe(false);
  });
});

describe('tampering', () => {
  it('is refused rather than silently decrypting to something else', () => {
    /*
     * Without authentication, an attacker who can write to the database can
     * flip bits in a ciphertext and get different plaintext out — which for a
     * URL or a phone number means traffic quietly redirected. The GCM tag makes
     * that an error.
     */
    const stored = encryptSecret('https://hooks.example.com/real');
    const [version, iv, tag, ciphertext] = stored.split('.');

    const bytes = Buffer.from(ciphertext, 'base64url');
    bytes[0] ^= 0xff;

    expect(() =>
      decryptSecret([version, iv, tag, bytes.toString('base64url')].join('.')),
    ).toThrow(/could not be decrypted|altered/i);
  });

  it('rejects a swapped authentication tag', () => {
    const [version, iv, , ciphertext] = encryptSecret('one').split('.');
    const otherTag = encryptSecret('two').split('.')[2];

    expect(() => decryptSecret([version, iv, otherTag, ciphertext].join('.'))).toThrow();
  });

  it('rejects a shape it did not write', () => {
    expect(() => decryptSecret('not-encrypted-at-all')).toThrow(/format/i);
    expect(() => decryptSecret('v2.a.b.c')).toThrow(/format/i);
    expect(() => decryptSecret('')).toThrow();
  });
});

describe('encrypting only the secret fields', () => {
  const secrets = ['accessToken', 'appSecret'];

  it('leaves the readable half readable', () => {
    /*
     * An integration stores a token that must be protected next to a phone
     * number that has to be searchable and shown back to the customer.
     * Encrypting the whole blob would make the readable half unusable.
     */
    const sealed = encryptFields(
      { accessToken: 'EAAG-token', appSecret: 'sekrit', phoneNumberId: '123456789' },
      secrets,
    );

    expect(sealed.phoneNumberId).toBe('123456789');
    expect(isEncrypted(sealed.accessToken)).toBe(true);
    expect(isEncrypted(sealed.appSecret)).toBe(true);
  });

  it('does not double-wrap a record that was already encrypted', () => {
    // Re-saving a loaded record must not produce something nothing can read.
    const once = encryptFields({ accessToken: 'EAAG-token' }, secrets);
    const twice = encryptFields(once, secrets);

    expect(twice.accessToken).toBe(once.accessToken);
    expect(decryptFields(twice, secrets).accessToken).toBe('EAAG-token');
  });

  it('round-trips', () => {
    const value = { accessToken: 'EAAG-token', appSecret: 'sekrit', phoneNumberId: '123' };
    expect(decryptFields(encryptFields(value, secrets), secrets)).toEqual(value);
  });

  it('skips fields that are absent or empty', () => {
    const sealed = encryptFields({ accessToken: '', phoneNumberId: '1' }, secrets);
    expect(sealed.accessToken).toBe('');
    expect(sealed.appSecret).toBeUndefined();
  });

  it('drops a field it cannot decrypt rather than failing the whole record', () => {
    /*
     * One damaged secret must not make a whole integration unreadable — the
     * caller sees the field is missing and can ask the customer to reconnect.
     */
    const sealed = encryptFields({ accessToken: 'EAAG-token', phoneNumberId: '1' }, secrets);
    const damaged = { ...sealed, accessToken: `${sealed.accessToken.slice(0, -4)}AAAA` };

    const read = decryptFields(damaged, secrets);

    expect(read.accessToken).toBeUndefined();
    expect(read.phoneNumberId).toBe('1');
  });
});

describe('showing a secret without showing it', () => {
  it('keeps the ends and hides the middle', () => {
    expect(maskSecret('EAAG1234567890token')).toBe('EAAG••••oken');
  });

  it('shows nothing at all of a short one', () => {
    // Four characters of an eight-character secret is half of it.
    expect(maskSecret('short')).toBe('••••');
    expect(maskSecret('')).toBe('••••');
  });
});

describe('comparing secrets', () => {
  it('matches equal values and nothing else', () => {
    expect(secretsMatch('verify-token', 'verify-token')).toBe(true);
    expect(secretsMatch('verify-token', 'verify-toke')).toBe(false);
    expect(secretsMatch('verify-token', 'Verify-Token')).toBe(false);
    expect(secretsMatch(null, undefined)).toBe(true);
  });
});

/**
 * Load the module against a given key.
 *
 * `env` is parsed once at load, which is right for the application and means a
 * misconfigured deployment cannot be simulated by editing `process.env` after
 * the fact. The config is replaced and the module re-imported instead.
 */
async function withKey(key) {
  vi.resetModules();
  // Spread rather than replaced: the logger and everything else this module
  // pulls in read other fields off the same object.
  vi.doMock('../../src/config/env.js', async (importOriginal) => {
    const actual = await importOriginal();
    return { ...actual, env: { ...actual.env, FIELD_ENCRYPTION_KEY: key } };
  });

  const module = await import('../../src/lib/field-crypto.js');
  const capability = module.encryptionCapability();

  vi.doUnmock('../../src/config/env.js');
  vi.resetModules();

  return { module, capability };
}

describe('a deployment with no key', () => {
  it('says what to set', async () => {
    const { capability } = await withKey(undefined);

    expect(capability.available).toBe(false);
    expect(capability.reason).toMatch(/FIELD_ENCRYPTION_KEY/);
    // The message carries the command, because "generate 32 random bytes" is a
    // sentence and `openssl rand -base64 32` is an action.
    expect(capability.reason).toMatch(/openssl rand/);
  });

  it('refuses to store anything rather than storing it in the clear', async () => {
    /*
     * The property that matters. A deployment that fell back to plaintext when
     * misconfigured would be one where the breach is silent.
     */
    const { module } = await withKey(undefined);
    expect(() => module.encryptSecret('EAAG-token')).toThrow(/FIELD_ENCRYPTION_KEY/);
  });
});

describe('a key of the wrong size', () => {
  it('is refused with the size it actually was', async () => {
    const { capability } = await withKey(randomBytes(16).toString('base64'));

    expect(capability.available).toBe(false);
    expect(capability.reason).toMatch(/32 bytes|got 16/);
  });
});
