import { Router } from 'express';

import { FEATURE_FLAGS, PLAN_QUOTAS } from '../../config/feature-flags.js';
import { LIMITS } from '../../config/limits.js';
import { asyncHandler } from '../../lib/async-handler.js';
import { identify, requireAdmin } from '../../middleware/authenticate.middleware.js';
import { requireAdminPermission as can } from '../../middleware/authorize.middleware.js';
import { validate } from '../../middleware/validate.middleware.js';
import {
  archivePlanSchema,
  createPlanSchema,
  listPlansQuerySchema,
  planIdParam,
  updatePlanSchema,
  updatePricingSchema,
} from '../../schemas/plan.schemas.js';
import { checkCashfreeConnection } from '../../services/cashfree.service.js';
import {
  archivePlan,
  createPlan,
  getPlan,
  listPlans,
  updatePlan,
  updatePlanPricing,
} from '../../services/plan.service.js';

const router = Router();

/**
 * Plans & pricing configuration (spec §6, "Admin — Plans").
 *
 * Writing here changes what every customer is charged and entitled to, so it is
 * Super Admin only. Finance and Sales read it — Sales needs list prices to
 * quote from, Finance needs them to reconcile invoices — but neither should be
 * able to move a price on their own.
 */
router.use(identify, requireAdmin);

/**
 * The registry that drives the Admin toggle grid.
 *
 * Served from the API rather than duplicated in the frontend so that adding a
 * flag to `src/config/feature-flags.js` makes it appear in the UI with no
 * frontend change — and so the two can never disagree about which flags exist.
 */
router.get(
  '/registry',
  can('plans:read'),
  asyncHandler(async (req, res) => {
    // Phase 48.6: the limit catalogue drives the plan builder's Limits step.
    res.json({ features: FEATURE_FLAGS, quotas: PLAN_QUOTAS, limits: LIMITS.map(({ fromColumn, ...limit }) => limit) });
  }),
);

router.get(
  '/cashfree-status',
  can('plans:read'),
  asyncHandler(async (req, res) => {
    res.json(await checkCashfreeConnection());
  }),
);

router.get(
  '/',
  can('plans:read'),
  validate({ query: listPlansQuerySchema }),
  asyncHandler(async (req, res) => {
    res.json({ data: await listPlans(req.query) });
  }),
);

router.post(
  '/',
  can('plans:create'),
  validate({ body: createPlanSchema }),
  asyncHandler(async (req, res) => {
    res.status(201).json({ data: await createPlan(req.body) });
  }),
);

router.get(
  '/:id',
  can('plans:read'),
  validate({ params: planIdParam }),
  asyncHandler(async (req, res) => {
    res.json({ data: await getPlan(req.params.id) });
  }),
);

/** Identity only: name, description, visibility, ordering. */
router.patch(
  '/:id',
  can('plans:update'),
  validate({ params: planIdParam, body: updatePlanSchema }),
  asyncHandler(async (req, res) => {
    res.json({ data: await updatePlan(req.params.id, req.body) });
  }),
);

/**
 * Pricing, quotas and features. May create a new plan version — see
 * `plan.service.js#updatePlanPricing` for when and why.
 */
router.patch(
  '/:id/pricing',
  can('plans:update_pricing'),
  validate({ params: planIdParam, body: updatePricingSchema }),
  asyncHandler(async (req, res) => {
    res.json({ data: await updatePlanPricing(req.params.id, req.body) });
  }),
);

router.delete(
  '/:id',
  can('plans:delete'),
  validate({ params: planIdParam, body: archivePlanSchema }),
  asyncHandler(async (req, res) => {
    res.json(await archivePlan(req.params.id, req.body.reason));
  }),
);

export default router;
