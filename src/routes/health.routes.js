import { timingSafeEqual } from 'node:crypto';

import { Router } from 'express';

import { env } from '../config/env.js';
import { asyncHandler } from '../lib/async-handler.js';
import { getRedis } from '../lib/counter-store.js';
import { renderMetrics, setGauge } from '../lib/metrics.js';
import { pingDatabase } from '../lib/prisma.js';

const router = Router();

const startedAt = Date.now();
const REDIS_PING_TIMEOUT_MS = 1_000;

/**
 * Liveness — "is the process up?". Deliberately touches nothing external, so a
 * database blip never causes the platform to restart a healthy API container.
 */
router.get('/health', (req, res) => {
  res.json({
    status: 'ok',
    service: 'api',
    env: env.NODE_ENV,
    release: env.RELEASE ?? null,
    uptimeSeconds: Math.floor((Date.now() - startedAt) / 1000),
    timestamp: new Date().toISOString(),
  });
});

async function checkRedis() {
  const redis = getRedis();
  if (!redis) return { status: 'not_configured', critical: false };

  const started = performance.now();
  try {
    await Promise.race([
      redis.ping(),
      new Promise((_, reject) => {
        setTimeout(() => reject(new Error('ping timed out')), REDIS_PING_TIMEOUT_MS).unref();
      }),
    ]);
    return {
      status: 'ok',
      critical: false,
      latencyMs: Math.round((performance.now() - started) * 100) / 100,
    };
  } catch (error) {
    return { status: 'down', critical: false, error: error.message };
  }
}

/**
 * Readiness — "can this instance serve traffic?". Returns 503 only when a
 * **critical** dependency is down, so a load balancer drains this instance
 * instead of sending it requests that will fail.
 *
 * Redis is reported but not critical (Phase 32): every Redis caller falls back
 * to memory (Phase 30), so the API keeps working through a Redis outage. Were
 * it critical, a Redis blip would drain every instance at once and turn a
 * degraded service into no service. Monitoring alerts on `redis.status`
 * instead (docs/operations.md).
 */
router.get(
  '/health/ready',
  asyncHandler(async (req, res) => {
    /** @type {Record<string, {status: string, critical: boolean, latencyMs?: number, error?: string}>} */
    const checks = {};

    try {
      const latencyMs = await pingDatabase();
      checks.database = { status: 'ok', critical: true, latencyMs: Math.round(latencyMs * 100) / 100 };
    } catch (error) {
      checks.database = { status: 'down', critical: true, error: error.message };
    }

    checks.redis = await checkRedis();

    const ready = Object.values(checks).every((c) => !c.critical || c.status === 'ok');
    const degraded = Object.values(checks).some((c) => c.status === 'down');
    res.status(ready ? 200 : 503).json({
      status: ready ? (degraded ? 'degraded' : 'ready') : 'unavailable',
      checks,
      timestamp: new Date().toISOString(),
    });
  }),
);

function bearerMatches(header) {
  const presented = Buffer.from(String(header ?? '').replace(/^Bearer\s+/i, ''));
  const expected = Buffer.from(env.METRICS_TOKEN);
  return presented.length === expected.length && timingSafeEqual(presented, expected);
}

/**
 * Prometheus scrape target (Phase 32, module 32.05).
 *
 * A 404 when `METRICS_TOKEN` is unset, and a 404 for a wrong token too: route
 * names and error rates describe the system to whoever reads them, and an
 * endpoint that answers 401 confirms it exists.
 */
router.get('/health/metrics', (req, res) => {
  if (!env.METRICS_TOKEN || !bearerMatches(req.get('authorization'))) {
    res.status(404).json({
      error: {
        code: 'ROUTE_NOT_FOUND',
        message: `No route matches ${req.method} ${req.originalUrl}.`,
        details: null,
        requestId: req.id ?? null,
      },
    });
    return;
  }

  const memory = process.memoryUsage();
  setGauge(
    'process_uptime_seconds',
    'Seconds since this API process started.',
    {},
    Math.floor((Date.now() - startedAt) / 1000),
  );
  setGauge('process_resident_memory_bytes', 'Resident set size of this process.', {}, memory.rss);
  setGauge('nodejs_heap_used_bytes', 'V8 heap in use.', {}, memory.heapUsed);

  res.type('text/plain; version=0.0.4').send(renderMetrics());
});

export default router;
