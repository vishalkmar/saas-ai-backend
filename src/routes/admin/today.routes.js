import { Router } from 'express';

import { asyncHandler } from '../../lib/async-handler.js';
import { identify, requireAdmin } from '../../middleware/authenticate.middleware.js';
import { adminAccessOf, requireAdminPermission as can } from '../../middleware/authorize.middleware.js';
import { adminToday } from '../../services/admin-today.service.js';

/**
 * GET /v1/admin/today — the console home's counts for the signed-in member of
 * staff (Phase 36). Every admin role may ask; what comes back depends on the
 * role, decided in the service.
 */
const router = Router();

router.get(
  '/',
  identify,
  requireAdmin,
  can('dashboard:read'),
  asyncHandler(async (req, res) => {
    const { permissions } = await adminAccessOf(req);
    res.json({ data: await adminToday({ permissions, role: req.auth.role, staffId: req.auth.userId }) });
  }),
);

export default router;
