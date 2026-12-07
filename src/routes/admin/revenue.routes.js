import { Router } from 'express';

import { asyncHandler } from '../../lib/async-handler.js';
import { identify, requireAdmin } from '../../middleware/authenticate.middleware.js';
import { requireAdminPermission as can } from '../../middleware/authorize.middleware.js';
import { validate } from '../../middleware/validate.middleware.js';
import { revenueQuerySchema } from '../../schemas/revenue.schemas.js';
import {
  getChurn,
  getCohorts,
  getCollections,
  getMargin,
  getPlanMix,
  getRecurringRevenue,
  getRevenueDashboard,
  getRevenueTrend,
} from '../../services/revenue.service.js';

const router = Router();

/**
 * The Revenue Dashboard's data (spec §6, "Admin — Revenue").
 *
 * Read-only throughout — nothing here changes anything, so there is no
 * finance-only write guard. Reading is open to Finance, Sales and Support:
 * Sales needs to know what the plan mix looks like, and Support fields "why is
 * my bill this" calls. The one thing kept narrower is nothing, deliberately —
 * a company where only Finance may look at revenue is a company where nobody
 * else can answer a customer.
 */
router.use(identify, requireAdmin);

/**
 * Everything the dashboard needs in one request.
 *
 * The screen is useless with a partial answer, so six endpoints would mean six
 * spinners and six ways to be half-loaded. The individual endpoints below still
 * exist for anything that wants one number.
 */
router.get(
  '/',
  can('revenue:read'),
  validate({ query: revenueQuerySchema }),
  asyncHandler(async (req, res) => {
    res.json({
      data: await getRevenueDashboard({
        months: req.query.months,
        churnDays: req.query.churnDays,
      }),
    });
  }),
);

router.get(
  '/mrr',
  can('revenue:read'),
  asyncHandler(async (req, res) => {
    res.json({ data: await getRecurringRevenue({}) });
  }),
);

router.get(
  '/trend',
  can('revenue:read'),
  validate({ query: revenueQuerySchema }),
  asyncHandler(async (req, res) => {
    res.json({ data: await getRevenueTrend({ months: req.query.months }) });
  }),
);

router.get(
  '/churn',
  can('revenue:read'),
  validate({ query: revenueQuerySchema }),
  asyncHandler(async (req, res) => {
    res.json({ data: await getChurn({ days: req.query.churnDays }) });
  }),
);

router.get(
  '/plan-mix',
  can('revenue:read'),
  asyncHandler(async (req, res) => {
    res.json({ data: await getPlanMix() });
  }),
);

router.get(
  '/cohorts',
  can('revenue:read'),
  validate({ query: revenueQuerySchema }),
  asyncHandler(async (req, res) => {
    res.json({ data: await getCohorts({ months: req.query.months }) });
  }),
);

router.get(
  '/margin',
  can('revenue:read'),
  validate({ query: revenueQuerySchema }),
  asyncHandler(async (req, res) => {
    res.json({ data: await getMargin({ months: Math.min(req.query.months, 12) }) });
  }),
);

router.get(
  '/collections',
  can('revenue:read'),
  asyncHandler(async (req, res) => {
    res.json({ data: await getCollections({}) });
  }),
);

export default router;
