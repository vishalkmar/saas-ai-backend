import { Router } from 'express';
import { z } from 'zod';

import { asyncHandler } from '../../lib/async-handler.js';
import { identify, requireAdmin } from '../../middleware/authenticate.middleware.js';
import { requireAdminRole } from '../../middleware/authorize.middleware.js';
import { validate } from '../../middleware/validate.middleware.js';
import { getPlatformUsage, getTenantCost } from '../../services/usage-monitor.service.js';

/**
 * Platform Usage & AI Cost Monitor (module 29.05).
 *
 *   GET /v1/admin/usage                  every tenant: revenue, cost, projected margin
 *   GET /v1/admin/usage/tenants/:id      one tenant's cost by metric and by model
 *
 * **Finance only** (and Super Admin). What a customer costs to serve is the
 * company's margin — Sales negotiating a renewal and Support answering a
 * ticket do not need it, and it is the kind of number that leaks into a
 * conversation it should not be in.
 */
const router = Router();

router.use(identify, requireAdmin, requireAdminRole('FINANCE_ADMIN'));

const daysQuery = z.object({ days: z.coerce.number().int().min(7).max(90).default(30) }).strict();

router.get(
  '/',
  validate({ query: daysQuery }),
  asyncHandler(async (req, res) => {
    res.json({ data: await getPlatformUsage({ days: req.query.days }) });
  }),
);

router.get(
  '/tenants/:id',
  validate({ params: z.object({ id: z.string().uuid() }).strict(), query: daysQuery }),
  asyncHandler(async (req, res) => {
    res.json({ data: await getTenantCost(req.params.id, { days: req.query.days }) });
  }),
);

export default router;
