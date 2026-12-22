import { describe, expect, it } from 'vitest';

import { certificateAdvice } from '../../src/lib/db-connector.js';

/** A database's TLS certificate that cannot be verified gets advice, not a puzzle (2026-12-22). */
describe('certificateAdvice', () => {
  it('explains a self-signed certificate and what to do', () => {
    const advice = certificateAdvice(Object.assign(new Error('self-signed certificate in certificate chain'), { code: 'SELF_SIGNED_CERT_IN_CHAIN' }));
    expect(advice).toMatch(/self-signed/);
    expect(advice).toMatch(/CA certificate/);
    expect(advice).toMatch(/Encrypt, don’t verify/);
  });

  it('tells an expired certificate and a wrong name apart', () => {
    expect(certificateAdvice(Object.assign(new Error('certificate has expired'), { code: 'CERT_HAS_EXPIRED' }))).toMatch(/expired/);
    expect(
      certificateAdvice(Object.assign(new Error("Hostname/IP does not match certificate's altnames"), { code: 'ERR_TLS_CERT_ALTNAME_INVALID' })),
    ).toMatch(/different name/);
  });

  it('leaves every other error alone', () => {
    expect(certificateAdvice(new Error("Access denied for user 'x'@'y'"))).toBeNull();
    expect(certificateAdvice(Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }))).toBeNull();
  });
});
