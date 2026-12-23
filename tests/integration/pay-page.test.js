import request from 'supertest';
import { describe, expect, it } from 'vitest';

import { createApp } from '../../src/app.js';

/** Phase 48.18 — the hand-over page to Cashfree's checkout. */
const app = createApp();
const session = 'session_abcDEF123-_xyz0123456789';

describe('/pay', () => {
  it('loads Cashfree’s SDK with the session, under a CSP that allows only that', async () => {
    const res = await request(app).get('/pay').query({ session, mode: 'sandbox' }).expect(200);
    expect(res.headers['content-type']).toMatch(/text\/html/);
    const csp = res.headers['content-security-policy'];
    expect(csp).toMatch(/default-src 'none'/);
    expect(csp).toMatch(/script-src 'nonce-[^']+' https:\/\/sdk\.cashfree\.com/);
    expect(csp).not.toMatch(/unsafe-inline|unsafe-eval/);
    expect(res.text).toContain(JSON.stringify(session));
    expect(res.text).toContain('{ mode: "sandbox" }');
    expect(res.headers['cache-control']).toBe('no-store');
  });

  it('refuses anything but a well-formed session and a known mode', async () => {
    for (const query of [{ session: '"><script>alert(1)</script>', mode: 'sandbox' }, { session, mode: 'evil' }, {}]) {
      const res = await request(app).get('/pay').query(query).expect(400);
      expect(res.text).not.toContain('<script');
    }
  });
});
