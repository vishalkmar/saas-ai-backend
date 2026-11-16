import { env } from '../config/env.js';
import { isCloudinaryConfigured } from '../lib/cloudinary.js';
import { describeBackend, getRedis } from '../lib/counter-store.js';
import { prisma, pingDatabase } from '../lib/prisma.js';
import { listJobs } from '../lib/scheduler.js';
import { runAsSystem } from '../lib/tenant-scope.js';
import { isCashfreeConfigured } from './cashfree.service.js';

/**
 * The admin console's view of itself (Phase 36): the audit log and the system
 * overview. Super Admin only; the routes enforce it.
 */

/** Prisma's `contains` does not escape LIKE metacharacters (memory.md, gotchas). */
const escapeLike = (value) => value.replace(/[\\%_]/g, (char) => `\\${char}`);

/**
 * The audit log, newest first, filtered and paged (the "Security & Audit Log"
 * screen).
 *
 * Paged by cursor, not offset: the log only grows, and with an offset a page
 * written to while somebody reads it would show one record twice and skip
 * another. `before` is the id of the last record on the previous page.
 */
export async function listAuditLog({ action, entityType, actor, tenantId, from, to, before, limit = 50 }) {
  const where = {
    ...(action ? { action: { startsWith: action } } : {}),
    ...(entityType ? { entityType } : {}),
    ...(actor ? { actorEmail: { contains: escapeLike(actor), mode: 'insensitive' } } : {}),
    ...(tenantId ? { tenantId } : {}),
    ...(from || to ? { createdAt: { ...(from ? { gte: from } : {}), ...(to ? { lte: to } : {}) } } : {}),
  };

  const rows = await runAsSystem('read the audit log', () =>
    prisma.auditLog.findMany({
      where,
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: limit + 1,
      ...(before ? { cursor: { id: before }, skip: 1 } : {}),
      include: { tenant: { select: { id: true, name: true } } },
    }),
  );

  const page = rows.slice(0, limit);
  return {
    data: page.map((row) => ({
      id: row.id,
      createdAt: row.createdAt,
      action: row.action,
      actorType: row.actorType,
      actorEmail: row.actorEmail,
      entityType: row.entityType,
      entityId: row.entityId,
      tenant: row.tenant,
      before: row.before,
      after: row.after,
      reason: row.reason,
      ipAddress: row.ipAddress,
      requestId: row.requestId,
    })),
    nextBefore: rows.length > limit ? page.at(-1).id : null,
  };
}

/**
 * What is running and what is configured (the "System Settings" screen).
 *
 * Every provider is reported as configured or not — never with its value.
 * The point of the screen is to answer "why are emails not going out?" in one
 * look ("Email: not configured"), not to be a second place secrets can leak.
 */
export async function systemOverview() {
  let database;
  try {
    database = { status: 'ok', latencyMs: Math.round((await pingDatabase()) * 100) / 100 };
  } catch (error) {
    database = { status: 'down', error: error.message };
  }

  const providers = [
    { key: 'email', label: 'Email (Brevo)', configured: Boolean(env.BREVO_API_KEY) },
    { key: 'payments', label: 'Payments (Cashfree)', configured: isCashfreeConfigured() },
    {
      key: 'paymentWebhooks',
      label: 'Payment webhooks',
      configured: Boolean(env.CASHFREE_WEBHOOK_SECRET),
      note: 'Payment webhooks are refused until the secret is set.',
    },
    {
      key: 'llm',
      label: 'Language models',
      configured: Boolean(env.LLM_API_KEY) && env.llmModels.length > 0,
      note:
        env.llmModels.length > 0 ? `${env.llmModels.length} in the failover chain` : 'No models configured',
    },
    { key: 'embeddings', label: 'Embeddings', configured: Boolean(env.EMBED_API_KEY) },
    {
      key: 'storage',
      label: 'File storage',
      configured: isCloudinaryConfigured(),
      note: isCloudinaryConfigured() ? 'Cloudinary' : 'Local disk — not for production',
    },
    {
      key: 'redis',
      label: 'Redis',
      configured: Boolean(getRedis()),
      note: `Rate limits: ${describeBackend()}`,
    },
    { key: 'encryption', label: 'Field encryption', configured: Boolean(env.FIELD_ENCRYPTION_KEY) },
    { key: 'alerts', label: 'Alerts', configured: Boolean(env.ALERT_WEBHOOK_URL) },
    { key: 'metrics', label: 'Metrics endpoint', configured: Boolean(env.METRICS_TOKEN) },
    { key: 'errorTracking', label: 'Error tracking', configured: Boolean(env.SENTRY_DSN) },
  ];

  const jobs = listJobs();

  const [staff, tenants] = await runAsSystem('count for the system overview', () =>
    Promise.all([
      prisma.adminStaff.count({ where: { deletedAt: null, status: 'ACTIVE' } }),
      prisma.tenant.count({ where: { deletedAt: null } }),
    ]),
  );

  return {
    release: env.RELEASE ?? null,
    environment: env.NODE_ENV,
    nodeVersion: process.version,
    uptimeSeconds: Math.floor(process.uptime()),
    database,
    scheduler: {
      enabled: env.SCHEDULER_ENABLED,
      timezone: env.SCHEDULER_TIMEZONE,
      jobs: jobs.length,
      failingJobs: jobs.filter((job) => job.lastRun?.status === 'failed').map((job) => job.name),
    },
    providers,
    counts: { activeStaff: staff, tenants },
  };
}
