import { Router } from 'express';
import { z } from 'zod';

import { asyncHandler } from '../../lib/async-handler.js';
import { identify, requireAdmin } from '../../middleware/authenticate.middleware.js';
import { requireAdminPermission as can } from '../../middleware/authorize.middleware.js';
import { validate } from '../../middleware/validate.middleware.js';
import { recordAudit } from '../../services/audit.service.js';
import { deleteOrphan, listOrphans, platformCsv, platformOverview, workspaceUsageForStaff } from '../../services/platform-usage.service.js';

/** Phase 48.17: usage across the platform, one workspace in detail, unaccounted files. */
const router = Router();
router.use(identify, requireAdmin);

router.get(
  '/',
  can('usage:read'),
  asyncHandler(async (req, res) => {
    res.set('Cache-Control', 'private, max-age=60');
    res.json({ data: await platformOverview() });
  }),
);

router.get(
  '/export.csv',
  can('usage:read'),
  asyncHandler(async (req, res) => {
    res.set('Content-Type', 'text/csv; charset=utf-8');
    res.set('Content-Disposition', `attachment; filename="platform-usage-${new Date().toISOString().slice(0, 10)}.csv"`);
    res.set('Cache-Control', 'no-store');
    res.send(platformCsv(await platformOverview()));
  }),
);

router.get(
  '/tenants/:tenantId',
  can('usage:read'),
  validate({ params: z.object({ tenantId: z.string().uuid() }) }),
  asyncHandler(async (req, res) => {
    res.json({ data: await workspaceUsageForStaff(req.params.tenantId) });
  }),
);

router.get(
  '/orphans',
  can('usage:read'),
  asyncHandler(async (req, res) => {
    res.json({ data: await listOrphans() });
  }),
);

router.delete(
  '/orphans/:id',
  can('customers:manage_limits'),
  validate({ params: z.object({ id: z.string().uuid() }) }),
  asyncHandler(async (req, res) => {
    const result = await deleteOrphan(req.params.id);
    await recordAudit({ action: 'storage_orphan.deleted', entityType: 'StorageOrphan', entityId: req.params.id, after: result });
    res.json({ data: result });
  }),
);

export default router;
