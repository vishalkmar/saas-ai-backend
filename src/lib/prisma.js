import { PrismaClient } from '@prisma/client';

import { env, isProduction, isTest } from '../config/env.js';
import { createLogger } from './logger.js';
import { subscriptionEventsExtension } from './subscription-events.js';
import { tenantIsolationExtension } from './tenant-scope.js';

const log = createLogger('prisma');

function createClient() {
  const client = new PrismaClient({
    log: isProduction
      ? [
          { emit: 'event', level: 'warn' },
          { emit: 'event', level: 'error' },
        ]
      : [
          { emit: 'event', level: 'query' },
          { emit: 'event', level: 'warn' },
          { emit: 'event', level: 'error' },
        ],
    datasources: { db: { url: env.DATABASE_URL } },
  });

  client.$on('warn', (e) => log.warn({ target: e.target }, e.message));
  client.$on('error', (e) => log.error({ target: e.target }, e.message));
  if (!isProduction && !isTest) {
    client.$on('query', (e) => {
      // Params are intentionally omitted: they routinely contain PII.
      log.debug({ durationMs: e.duration }, e.query);
    });
  }

  return subscriptionEventsExtension(tenantIsolationExtension(client));
}

/**
 * `node --watch` and Vitest both re-import modules on change; without this the
 * dev server opens a new connection pool on every reload until Postgres runs
 * out of slots.
 */
const globalForPrisma = globalThis;

export const prisma = globalForPrisma.__prisma ?? createClient();

if (!isProduction) globalForPrisma.__prisma = prisma;

export async function connectDatabase() {
  await prisma.$connect();
  log.info('Database connected');
}

export async function disconnectDatabase() {
  await prisma.$disconnect();
  log.info('Database disconnected');
}

/** Lightweight liveness probe used by GET /v1/health. */
export async function pingDatabase() {
  const startedAt = process.hrtime.bigint();
  await prisma.$queryRaw`SELECT 1`;
  return Number(process.hrtime.bigint() - startedAt) / 1e6;
}
