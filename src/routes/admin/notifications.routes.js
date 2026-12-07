import { Router } from 'express';

import { EVENTS } from '../../config/events.js';
import { asyncHandler } from '../../lib/async-handler.js';
import { describeStream } from '../../lib/notification-stream.js';
import { prisma } from '../../lib/prisma.js';
import { runAsSystem } from '../../lib/tenant-scope.js';
import { identify, requireAdmin } from '../../middleware/authenticate.middleware.js';
import { requireAdminPermission as can } from '../../middleware/authorize.middleware.js';
import { auditAction, jobName } from '../../middleware/audit.middleware.js';
import { noBody, validate } from '../../middleware/validate.middleware.js';
import { setPreferenceSchema } from '../../schemas/notification.schemas.js';
import { runNotificationDigest } from '../../services/notification-digest.service.js';
import { getPreferenceMatrix, setPreference } from '../../services/notification.service.js';
import { disableFailingEndpoints, runWebhookDeliveries } from '../../services/webhook.service.js';

const router = Router();

/**
 * The Notification Center (module 11.05).
 *
 * The **system defaults** — which events go out on which channels for everybody
 * who has not chosen otherwise. Distinct from `/v1/notifications/preferences`,
 * which is one person's own choices.
 *
 * Reading is open to any admin: understanding why a customer did or did not get
 * told something is a support question. Changing a default is Super Admin,
 * because it changes what every person on the platform receives.
 */
router.use(identify, requireAdmin);

/** The event × channel matrix, as the system resolves it with no personal overrides. */
router.get(
  '/config',
  can('notifications:read'),
  asyncHandler(async (req, res) => {
    res.json({ data: await getPreferenceMatrix({}) });
  }),
);

router.put(
  '/config',
  auditAction('notification.config_updated', { entityType: 'NotificationConfig', after: (req) => req.body }),
  can('notifications:configure'),
  validate({ body: setPreferenceSchema }),
  asyncHandler(async (req, res) => {
    // No subject — a null subject is what makes this the system default.
    res.json({ data: await setPreference(req.body) });
  }),
);

/**
 * What the fan-out has actually been doing.
 *
 * Counts by event type, plus the state of the two delivery queues. Built for
 * the question an operator opens this screen with: *is anything not getting
 * through?*
 */
router.get(
  '/health',
  can('notifications:read'),
  asyncHandler(async (req, res) => {
    const since = new Date(Date.now() - 7 * 86_400_000);

    const [byType, unread, deliveries, deadLetters, digestQueue] = await Promise.all([
      runAsSystem('count events by type', () =>
        prisma.notificationEvent.groupBy({
          by: ['type'],
          where: { occurredAt: { gte: since } },
          _count: { _all: true },
        }),
      ),
      runAsSystem('count unread notifications', () => prisma.notification.count({ where: { readAt: null } })),
      runAsSystem('count webhook deliveries by status', () =>
        prisma.webhookDelivery.groupBy({
          by: ['status'],
          where: { createdAt: { gte: since } },
          _count: { _all: true },
        }),
      ),
      runAsSystem('count dead webhook deliveries', () =>
        prisma.webhookDelivery.count({ where: { status: 'DEAD' } }),
      ),
      runAsSystem('count notifications awaiting a digest', () =>
        prisma.notification.count({ where: { digestedAt: null, readAt: null } }),
      ),
    ]);

    res.json({
      data: {
        sinceDays: 7,
        events: Object.fromEntries(byType.map((r) => [r.type, r._count._all])),
        catalogSize: Object.keys(EVENTS).length,
        unreadNotifications: unread,
        webhooks: {
          byStatus: Object.fromEntries(deliveries.map((r) => [r.status, r._count._all])),
          dead: deadLetters,
        },
        digestQueue,
        // In-process only. Reported rather than assumed, so a second instance
        // makes the limitation visible instead of mysterious.
        stream: describeStream(),
      },
    });
  }),
);

// --- manual job triggers, dry-run by default ---------------------------------

router.post(
  '/jobs/webhook-deliveries',
  auditAction('job.run_manually', { entityType: 'Job', entityId: jobName }),
  validate({ body: noBody }),
  can('notifications:run_jobs'),
  asyncHandler(async (req, res) => {
    res.json({ data: await runWebhookDeliveries({ dryRun: req.query.dryRun !== 'false' }) });
  }),
);

router.post(
  '/jobs/digest',
  auditAction('job.run_manually', { entityType: 'Job', entityId: jobName }),
  validate({ body: noBody }),
  can('notifications:run_jobs'),
  asyncHandler(async (req, res) => {
    res.json({ data: await runNotificationDigest({ dryRun: req.query.dryRun !== 'false' }) });
  }),
);

router.post(
  '/jobs/disable-failing-endpoints',
  auditAction('job.run_manually', { entityType: 'Job', entityId: jobName }),
  validate({ body: noBody }),
  can('notifications:run_jobs'),
  asyncHandler(async (req, res) => {
    res.json({ data: await disableFailingEndpoints({ dryRun: req.query.dryRun !== 'false' }) });
  }),
);

export default router;
