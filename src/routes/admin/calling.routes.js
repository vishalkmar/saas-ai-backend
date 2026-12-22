import { Router } from 'express';

import { asyncHandler } from '../../lib/async-handler.js';
import { identify, requireAdmin } from '../../middleware/authenticate.middleware.js';
import { requireAdminPermission as can } from '../../middleware/authorize.middleware.js';
import { validate } from '../../middleware/validate.middleware.js';
import { adminControlsSchema } from '../../schemas/calling.schemas.js';
import { tenantIdParam } from '../../schemas/auth.schemas.js';
import { callingOverview, updateCallingControls } from '../../services/calling-admin.service.js';
import { dialSoon } from '../../services/calling-line.service.js';

/**
 * Calling agents across every workspace (2026-12-21), `/v1/admin/calling`:
 * usage, cost and price; who may make real calls, from which number, how many.
 */
const router = Router();
router.use(identify, requireAdmin);

router.get(
  '/',
  can('calling:read'),
  asyncHandler(async (_req, res) => {
    res.json({ data: await callingOverview() });
  }),
);

router.patch(
  '/tenants/:id',
  can('calling:manage'),
  validate({ params: tenantIdParam, body: adminControlsSchema }),
  asyncHandler(async (req, res) => {
    const data = await updateCallingControls(req.params.id, req.body);
    if (req.body.approval === 'APPROVED') dialSoon(req.params.id);
    res.json({ data });
  }),
);

export default router;
