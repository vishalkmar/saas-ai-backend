import { describe, expect, it, vi } from 'vitest';

/**
 * Phase 30, modules 30.02 and 30.09 — HTTPS only in production, and
 * cookie-authenticated requests only from our own origins.
 *
 * `env` is replaced so the production branch can be exercised without
 * starting the app as production.
 */

vi.mock('../../src/config/env.js', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    env: { ...actual.env, TRUST_PROXY: true, CORS_ORIGINS: ['https://app.example.com'] },
    isProduction: true,
  };
});

const { requireHttps, requireTrustedOrigin } =
  await import('../../src/middleware/transport-security.middleware.js');

const request = ({ path = '/v1/tenant/me', headers = {}, cookies = {}, secure = false } = {}) => ({
  path,
  secure,
  cookies,
  get: (name) => headers[name.toLowerCase()],
});

const run = (middleware, req) => {
  let passed;
  middleware(req, {}, (error) => {
    passed = error ?? null;
  });
  return passed;
};

describe('requireHttps', () => {
  it('refuses plain HTTP in production, rather than redirecting it', () => {
    const error = run(requireHttps, request({ headers: { 'x-forwarded-proto': 'http' } }));
    expect(error).toMatchObject({ status: 403, message: 'HTTPS is required.' });
  });

  it('lets HTTPS through, as the proxy reports it', () => {
    expect(run(requireHttps, request({ headers: { 'x-forwarded-proto': 'https' } }))).toBeNull();
  });

  it('lets the load balancer’s health probe through', () => {
    expect(run(requireHttps, request({ path: '/v1/health/ready' }))).toBeNull();
  });
});

describe('requireTrustedOrigin', () => {
  const check = requireTrustedOrigin('refresh_token');
  const withCookie = { refresh_token: 'abc' };

  it('refuses a cookie sent from another site', () => {
    const error = run(check, request({ cookies: withCookie, headers: { origin: 'https://evil.example' } }));
    expect(error).toMatchObject({ status: 403 });
  });

  it('falls back to Referer when Origin is missing', () => {
    const error = run(
      check,
      request({ cookies: withCookie, headers: { referer: 'https://evil.example/page' } }),
    );
    expect(error).toMatchObject({ status: 403 });
  });

  it('accepts our own origin', () => {
    expect(
      run(check, request({ cookies: withCookie, headers: { origin: 'https://app.example.com' } })),
    ).toBeNull();
  });

  it('accepts a non-browser client, which sends neither header', () => {
    expect(run(check, request({ cookies: withCookie }))).toBeNull();
  });

  it('does nothing when no cookie is involved — a body token cannot be forged by another site', () => {
    expect(run(check, request({ headers: { origin: 'https://evil.example' } }))).toBeNull();
  });
});
