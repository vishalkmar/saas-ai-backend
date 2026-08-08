import { Router } from 'express';

import { env } from '../config/env.js';
import { asyncHandler } from '../lib/async-handler.js';
import { pingDatabase } from '../lib/prisma.js';

const router = Router();

const startedAt = Date.now();

/**
 * Liveness — "is the process up?". Deliberately touches nothing external, so a
 * database blip never causes the platform to restart a healthy API container.
 */
router.get('/health', (req, res) => {
  res.json({
    status: 'ok',
    service: 'api',
    env: env.NODE_ENV,
    uptimeSeconds: Math.floor((Date.now() - startedAt) / 1000),
    timestamp: new Date().toISOString(),
  });
});

/**
 * Readiness — "can this instance serve traffic?". Checks every dependency the
 * API cannot work without and returns 503 if any is down, so a load balancer
 * drains this instance instead of sending it requests that will fail.
 */
router.get(
  '/health/ready',
  asyncHandler(async (req, res) => {
    /** @type {Record<string, {status: string, latencyMs?: number, error?: string}>} */
    const checks = {};

    try {
      const latencyMs = await pingDatabase();
      checks.database = { status: 'ok', latencyMs: Math.round(latencyMs * 100) / 100 };
    } catch (error) {
      checks.database = { status: 'down', error: error.message };
    }

    const ready = Object.values(checks).every((c) => c.status === 'ok');
    res.status(ready ? 200 : 503).json({
      status: ready ? 'ready' : 'degraded',
      checks,
      timestamp: new Date().toISOString(),
    });
  }),
);

export default router;
