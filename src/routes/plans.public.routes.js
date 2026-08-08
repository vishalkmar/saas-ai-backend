import { Router } from 'express';

import { asyncHandler } from '../lib/async-handler.js';
import { getComparisonTable } from '../services/plan.service.js';

const router = Router();

/**
 * The public pricing table (module 5.06).
 *
 * The marketing Pricing page and the Admin config read the **same** source, so
 * the site cannot advertise a feature the plan does not actually grant. Only
 * public, active plans appear, and only their current version — a prospect must
 * never be shown a superseded price.
 *
 * Unauthenticated, and deliberately cacheable: it is the same answer for
 * everyone and it is on the path of every marketing page view.
 */
router.get(
  '/',
  asyncHandler(async (req, res) => {
    res.setHeader('Cache-Control', 'public, max-age=60, stale-while-revalidate=300');
    res.json(await getComparisonTable());
  }),
);

export default router;
