#!/usr/bin/env node
/**
 * Post-deploy smoke test (Phase 32, modules 32.04 and 32.10).
 *
 *   node scripts/smoke.mjs https://api.staging.example.com
 *   EXPECT_RELEASE=<sha> SMOKE_API_KEY=sk_test_... APP_URL=https://app... node scripts/smoke.mjs <api>
 *
 * Read-only: it creates nothing and needs no credentials to run, so it is safe
 * against production. It answers one question — "is the build we just deployed
 * the one serving, and is it wired correctly?" — and exits non-zero if not,
 * which is what the deploy workflow and the rollback runbook key off.
 *
 * `EXPECT_RELEASE` matters most. Without it, a deploy that failed to start
 * leaves the *old* build answering every check, and the smoke test passes.
 */

const base = (process.argv[2] ?? process.env.API_URL ?? '').replace(/\/+$/, '');
if (!base) {
  console.error('Usage: node scripts/smoke.mjs <api base url>');
  process.exit(2);
}

const expectRelease = process.env.EXPECT_RELEASE || null;
const apiKey = process.env.SMOKE_API_KEY || null;
const appUrl = (process.env.APP_URL || '').replace(/\/+$/, '') || null;
const WARMUP_SECONDS = Number(process.env.SMOKE_WARMUP_SECONDS ?? 120);

const results = [];

async function get(path, { headers = {}, url } = {}) {
  const res = await fetch(url ?? `${base}${path}`, { headers, signal: AbortSignal.timeout(15_000) });
  const text = await res.text();
  let body = null;
  try {
    body = JSON.parse(text);
  } catch {
    body = text;
  }
  return { status: res.status, headers: res.headers, body };
}

async function check(name, fn) {
  try {
    const detail = await fn();
    results.push({ name, ok: true, detail: detail ?? '' });
  } catch (error) {
    results.push({ name, ok: false, detail: error.message });
  }
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

/** A fresh deploy takes a moment; wait for the new build, not just any build. */
async function waitForRelease() {
  const deadline = Date.now() + WARMUP_SECONDS * 1000;
  let last = 'no response';
  while (Date.now() < deadline) {
    try {
      const res = await get('/v1/health');
      if (res.status === 200 && (!expectRelease || res.body?.release === expectRelease)) return res;
      last = `status ${res.status}, release ${res.body?.release ?? 'unset'}`;
    } catch (error) {
      last = error.message;
    }
    await new Promise((resolve) => {
      setTimeout(resolve, 5_000);
    });
  }
  throw new Error(
    `not serving${expectRelease ? ` release ${expectRelease}` : ''} after ${WARMUP_SECONDS}s (${last})`,
  );
}

await check('liveness — the expected build is serving', async () => {
  const res = await waitForRelease();
  return `env ${res.body.env}, release ${res.body.release ?? 'unset'}, up ${res.body.uptimeSeconds}s`;
});

await check('readiness — database reachable', async () => {
  const res = await get('/v1/health/ready');
  assert(res.status === 200, `status ${res.status}: ${JSON.stringify(res.body?.checks ?? res.body)}`);
  assert(res.body.checks?.database?.status === 'ok', 'database check is not ok');
  const redis = res.body.checks?.redis?.status;
  // Not a failure — the API runs without Redis — but production should have it.
  return `database ${res.body.checks.database.latencyMs} ms, redis ${redis}${redis === 'ok' ? '' : ' (WARNING)'}`;
});

await check('API description is served', async () => {
  const res = await get('/v1/openapi.json');
  assert(res.status === 200, `status ${res.status}`);
  assert(typeof res.body?.openapi === 'string', 'not an OpenAPI document');
  return `OpenAPI ${res.body.openapi}, ${Object.keys(res.body.paths ?? {}).length} paths`;
});

await check('authentication is enforced', async () => {
  const res = await get('/v1/me');
  assert(res.status === 401, `expected 401, got ${res.status}`);
  assert(res.body?.error?.code === 'UNAUTHORIZED', 'error envelope missing');
});

await check('unknown routes are a 404 in the error envelope', async () => {
  const res = await get('/v1/smoke-test-no-such-route');
  assert(res.status === 404 && res.body?.error?.code === 'ROUTE_NOT_FOUND', `got ${res.status}`);
  assert(!res.body.error.stack, 'a stack trace was returned — NODE_ENV is not production');
});

await check('security headers', async () => {
  const res = await get('/v1/health');
  assert(res.headers.get('strict-transport-security')?.includes('max-age='), 'HSTS missing');
  assert(res.headers.get('x-content-type-options') === 'nosniff', 'nosniff missing');
  assert(!res.headers.get('x-powered-by'), 'x-powered-by is exposed');
});

await check('CORS does not reflect an unknown origin', async () => {
  const res = await get('/v1/health', { headers: { origin: 'https://smoke-test.invalid' } });
  assert(!res.headers.get('access-control-allow-origin'), 'unknown origin was allowed');
});

await check('metrics are not public', async () => {
  const res = await get('/v1/health/metrics');
  assert(res.status === 404, `expected 404 without a token, got ${res.status}`);
});

if (apiKey) {
  await check('an API key authenticates', async () => {
    const res = await get('/v1/me', { headers: { authorization: `Bearer ${apiKey}` } });
    assert(res.status === 200, `status ${res.status}`);
    return `key ${res.body?.data?.key?.prefix ?? res.body?.data?.prefix ?? 'ok'}`;
  });
}

if (appUrl) {
  await check('the web app is served', async () => {
    const res = await get('', { url: `${appUrl}/` });
    assert(res.status === 200, `status ${res.status}`);
    assert(typeof res.body === 'string' && res.body.includes('<div id="root"'), 'not the app shell');
  });
}

const width = Math.max(...results.map((r) => r.name.length));
for (const r of results) {
  console.log(`${r.ok ? 'PASS' : 'FAIL'}  ${r.name.padEnd(width)}  ${r.detail}`);
}

const failed = results.filter((r) => !r.ok).length;
console.log(
  failed
    ? `\n${failed} check(s) failed against ${base}`
    : `\nAll ${results.length} checks passed against ${base}`,
);
process.exit(failed ? 1 : 0);
