import { Writable } from 'node:stream';

import pino from 'pino';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createApp } from '../../src/app.js';
import { resetAlerts, sendAlert } from '../../src/lib/alerts.js';
import { loggerOptions } from '../../src/lib/logger.js';
import { renderMetrics, resetMetrics } from '../../src/lib/metrics.js';
import { captureException } from '../../src/lib/observability.js';
import { runWithContext } from '../../src/lib/request-context.js';

/**
 * Phase 32 — what operations sees (modules 32.05 and 32.06).
 *
 * The properties that matter: metrics are reachable only with the token and
 * never carry an id in a label; readiness does not drain the fleet over a
 * non-critical dependency; alerts about the same problem do not flood; and
 * every log line inside a request can be found by its request id.
 */

const app = createApp();
const TOKEN = process.env.METRICS_TOKEN;

const scrape = () => request(app).get('/v1/health/metrics').set('Authorization', `Bearer ${TOKEN}`);

beforeEach(() => {
  resetMetrics();
  resetAlerts();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('GET /v1/health/metrics', () => {
  it('is a 404 without the token, and with a wrong one', async () => {
    expect((await request(app).get('/v1/health/metrics')).status).toBe(404);
    const wrong = await request(app).get('/v1/health/metrics').set('Authorization', 'Bearer nope');
    expect(wrong.status).toBe(404);
    expect(wrong.body.error.code).toBe('ROUTE_NOT_FOUND');
  });

  it('counts requests by route pattern, never by the id in the URL', async () => {
    await request(app).get('/v1/health');
    await request(app).get('/v1/tickets/3f0c3c1e-0000-4000-8000-000000000001');
    await request(app).get('/v1/no-such-thing-at-all');
    await request(app).get('/v1/me'); // 401 from inside the route

    const res = await scrape();
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toContain('text/plain');

    const body = res.text;
    expect(body).toContain('# TYPE http_requests_total counter');
    expect(body).toMatch(/http_requests_total\{method="GET",route="\/v1\/health",status="2xx"\} 1/);
    expect(body).toContain('route="unmatched"');
    // A request that fails inside a route keeps its full pattern, not the
    // router-relative one Express leaves behind after unwinding.
    expect(body).toContain('http_requests_total{method="GET",route="/v1/me",status="4xx"} 1');
    expect(body).not.toContain('3f0c3c1e');
    expect(body).toMatch(/http_request_duration_seconds_bucket\{.*le="\+Inf"\}/);
    expect(body).toContain('process_uptime_seconds');
  });
});

describe('GET /v1/health/ready', () => {
  it('reports each dependency and whether it is critical', async () => {
    const res = await request(app).get('/v1/health/ready');

    expect(res.status).toBe(200);
    expect(res.body.status).toBe('ready');
    expect(res.body.checks.database).toMatchObject({ status: 'ok', critical: true });
    // The suite runs with REDIS_URL blank; that is not an outage.
    expect(res.body.checks.redis).toEqual({ status: 'not_configured', critical: false });
  });
});

describe('alerts', () => {
  it('sends the same problem once per window, then says how many were held back', async () => {
    const t0 = Date.now();
    const first = await sendAlert({ fingerprint: 'db-down', title: 'Database unreachable' }, t0);
    const again = await sendAlert({ fingerprint: 'db-down', title: 'Database unreachable' }, t0 + 1000);
    const other = await sendAlert({ fingerprint: 'job:billing', title: 'Billing failed' }, t0 + 1000);

    // ALERT_WEBHOOK_URL is blank in tests: "disabled" is "would have sent".
    expect(first).toBe('disabled');
    expect(again).toBe('throttled');
    expect(other).toBe('disabled');

    const later = await sendAlert(
      { fingerprint: 'db-down', title: 'Database unreachable' },
      t0 + 16 * 60_000,
    );
    expect(later).toBe('disabled');
  });

  it('counts every captured error by kind, whether or not it alerts', async () => {
    await captureException(new Error('boom'), { requestId: 'r-1', path: '/v1/x' });
    await captureException(new Error('boom'), { requestId: 'r-2', path: '/v1/x' });
    await captureException(new Error('job broke'), { job: 'billing:renewals' });

    const text = renderMetrics();
    expect(text).toContain('errors_captured_total{kind="request"} 2');
    expect(text).toContain('errors_captured_total{kind="job"} 1');
  });
});

describe('log correlation', () => {
  it('stamps the request id and tenant on every line written inside a request', () => {
    const lines = [];
    const sink = new Writable({
      write(chunk, _encoding, done) {
        lines.push(JSON.parse(chunk.toString()));
        done();
      },
    });
    // The app logger's own rules — mixin and redaction — writing to a sink.
    const capture = pino({ ...loggerOptions, level: 'info' }, sink);

    runWithContext({ requestId: 'req-123', tenantId: 'tenant-9' }, () => {
      capture.info({ password: 'hunter2' }, 'inside');
    });
    capture.info('outside');

    expect(lines[0]).toMatchObject({ requestId: 'req-123', tenantId: 'tenant-9', msg: 'inside' });
    expect(lines[0].password).toBe('[redacted]');
    expect(lines[1].requestId).toBeUndefined();
  });
});
