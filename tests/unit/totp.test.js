import { describe, expect, it } from 'vitest';

import {
  base32Decode,
  base32Encode,
  currentStep,
  otpauthUrl,
  totpAt,
  verifyTotp,
} from '../../src/lib/totp.js';

/** RFC 6238 appendix B, SHA-1, cut to six digits. */
const SECRET = base32Encode(Buffer.from('12345678901234567890'));
const VECTORS = [
  [59, '287082'],
  [1111111109, '081804'],
  [1111111111, '050471'],
  [1234567890, '005924'],
  [2000000000, '279037'],
];

describe('totp', () => {
  it('round-trips base32', () => {
    expect(SECRET).toBe('GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ');
    expect(base32Decode(SECRET).toString()).toBe('12345678901234567890');
    expect(base32Decode('gezd gnbv-gy3t qojq gezd gnbv gy3t qojq').toString()).toBe('12345678901234567890');
  });

  it.each(VECTORS)('matches the RFC at %i seconds', (seconds, code) => {
    expect(totpAt(SECRET, Math.floor(seconds / 30))).toBe(code);
  });

  it('accepts one step of drift either side, and nothing further', () => {
    const now = 1111111111 * 1000;
    const step = currentStep(now);
    expect(verifyTotp(SECRET, totpAt(SECRET, step), { now })).toBe(step);
    expect(verifyTotp(SECRET, totpAt(SECRET, step - 1), { now })).toBe(step - 1);
    expect(verifyTotp(SECRET, totpAt(SECRET, step + 1), { now })).toBe(step + 1);
    expect(verifyTotp(SECRET, totpAt(SECRET, step - 2), { now })).toBeNull();
  });

  it('refuses a code from a step already used', () => {
    const now = 1111111111 * 1000;
    const step = currentStep(now);
    expect(verifyTotp(SECRET, totpAt(SECRET, step), { now, lastStep: step })).toBeNull();
    expect(verifyTotp(SECRET, totpAt(SECRET, step + 1), { now, lastStep: step })).toBe(step + 1);
  });

  it('refuses anything that is not six digits', () => {
    for (const code of ['', '12345', '1234567', 'abcdef', null]) expect(verifyTotp(SECRET, code)).toBeNull();
  });

  it('builds the URL an authenticator app scans', () => {
    const url = otpauthUrl({ issuer: 'Agent Platform', account: 'ravi.shah', secret: SECRET });
    expect(url).toMatch(/^otpauth:\/\/totp\/Agent%20Platform%3Aravi\.shah\?/);
    expect(new URL(url).searchParams.get('secret')).toBe(SECRET);
  });
});
