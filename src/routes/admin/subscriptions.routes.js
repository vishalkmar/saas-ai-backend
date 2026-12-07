import { Router } from 'express';

import { asyncHandler } from '../../lib/async-handler.js';
import { ForbiddenError } from '../../lib/errors.js';
import { getJobHistory, listJobs, runJob } from '../../lib/scheduler.js';
import { identify, requireAdmin } from '../../middleware/authenticate.middleware.js';
import { requireAdminPermission as can } from '../../middleware/authorize.middleware.js';
import { auditAction, jobName } from '../../middleware/audit.middleware.js';
import { validate } from '../../middleware/validate.middleware.js';
import {
  adminCancelSubscriptionSchema,
  grantCreditSchema,
  jobNameParam,
  resumeSubscriptionSchema,
  runJobSchema,
  tenantIdParam,
} from '../../schemas/subscription.schemas.js';
import { getCreditBalance, grantCredit, listCreditEntries } from '../../services/credit.service.js';
import {
  cancelSubscription,
  getSubscriptionDetail,
  getSubscriptionHealth,
  resumeSubscription,
} from '../../services/subscription.service.js';

const router = Router();

/**
 * Subscription operations for admins (spec §6, "Admin — Subscriptions").
 *
 * Reading is open to any admin — Support needs to see why a customer is
 * complaining. Anything that moves money or ends service is Finance, through
 * a Finance permission (config/admin-access.js).
 */
router.use(identify, requireAdmin);

// -----------------------------------------------------------------------------
// Health (module 8.08)
// -----------------------------------------------------------------------------

router.get(
  '/health',
  can('subscriptions:read'),
  asyncHandler(async (req, res) => {
    res.json({ data: await getSubscriptionHealth({}) });
  }),
);

// -----------------------------------------------------------------------------
// The job console (module 8.01)
// -----------------------------------------------------------------------------

/*
 * Mounted **before** `/:tenantId`. Express matches in declaration order, so a
 * literal path defined after a parameterised one is unreachable — `/jobs/list`
 * would hit `/:tenantId`, fail the uuid check, and return a 422 that looks like
 * a client bug rather than a routing mistake.
 */

/**
 * What runs, when, and what happened last time.
 *
 * Worth having as an endpoint rather than only a log: when billing has not gone
 * out, the first question is whether the job ran at all, and grepping a log for
 * that in the middle of an incident is a bad time to find out the answer is
 * "the scheduler was never enabled on this instance".
 */
router.get(
  '/jobs/list',
  can('system:read'),
  asyncHandler(async (req, res) => {
    res.json({ data: { jobs: listJobs(), history: getJobHistory().slice(0, 25) } });
  }),
);

/**
 * Trigger a job by hand.
 *
 * `force: true` is deliberately **not** exposed. Bypassing the distributed lock
 * is how the same customer gets invoiced twice, and no admin screen needs that.
 * A run that reports `skipped: lock_held_elsewhere` means another instance is
 * already doing the work, which is the correct outcome rather than an error.
 */
router.post(
  '/jobs/:name/run',
  can('system:run_jobs'),
  auditAction('job.run_manually', { entityType: 'Job', entityId: jobName }),
  validate({ params: jobNameParam, body: runJobSchema }),
  asyncHandler(async (req, res) => {
    if (req.auth.role !== 'SUPER_ADMIN') {
      throw new ForbiddenError('Only a Super Admin can trigger a scheduled job.');
    }

    res.json({ data: await runJob(req.params.name, { dryRun: req.body.dryRun }) });
  }),
);

// -----------------------------------------------------------------------------
// One tenant
// -----------------------------------------------------------------------------

router.get(
  '/:tenantId',
  can('subscriptions:read'),
  validate({ params: tenantIdParam }),
  asyncHandler(async (req, res) => {
    res.json({ data: await getSubscriptionDetail(req.params.tenantId) });
  }),
);

// -----------------------------------------------------------------------------
// Overrides (modules 8.02, 8.05)
// -----------------------------------------------------------------------------

/**
 * Cancel on a customer's behalf.
 *
 * Unlike the tenant-facing route, this one accepts `immediate` — support
 * genuinely needs it for a customer who wants out today, and for accounts being
 * closed for cause. It issues a credit note for the unused period rather than
 * simply keeping the money.
 */
router.post(
  '/:tenantId/cancel',
  can('subscriptions:cancel'),
  validate({ params: tenantIdParam, body: adminCancelSubscriptionSchema }),
  asyncHandler(async (req, res) => {
    const result = await cancelSubscription(req.params.tenantId, req.body);

    res.json({
      data: {
        status: result.subscription.status,
        endsAt: result.endsAt,
        immediate: result.immediate,
        creditNote: result.creditNote ? { number: result.creditNote.number } : null,
      },
    });
  }),
);

router.post(
  '/:tenantId/resume',
  can('subscriptions:cancel'),
  validate({ params: tenantIdParam, body: resumeSubscriptionSchema }),
  asyncHandler(async (req, res) => {
    res.json({ data: await resumeSubscription(req.params.tenantId, req.body) });
  }),
);

// -----------------------------------------------------------------------------
// Credit ledger
// -----------------------------------------------------------------------------

router.get(
  '/:tenantId/credits',
  can('subscriptions:read'),
  validate({ params: tenantIdParam }),
  asyncHandler(async (req, res) => {
    const [balanceMinor, entries] = await Promise.all([
      getCreditBalance(req.params.tenantId),
      listCreditEntries(req.params.tenantId, { limit: 200 }),
    ]);
    res.json({ data: { balanceMinor, entries } });
  }),
);

router.post(
  '/:tenantId/credits',
  can('subscriptions:issue_credits'),
  validate({ params: tenantIdParam, body: grantCreditSchema }),
  asyncHandler(async (req, res) => {
    const entry = await grantCredit({
      tenantId: req.params.tenantId,
      amountMinor: req.body.amountMinor,
      reason: req.body.reason,
      createdById: req.auth.userId,
    });

    res.status(201).json({ data: entry });
  }),
);

export default router;
