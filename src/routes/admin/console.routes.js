import { Router } from 'express';

import { asyncHandler } from '../../lib/async-handler.js';
import { identify, requireAdmin } from '../../middleware/authenticate.middleware.js';
import { requireAdminRole } from '../../middleware/authorize.middleware.js';
import { noBody, validate } from '../../middleware/validate.middleware.js';
import {
  auditQuerySchema,
  inviteStaffSchema,
  staffIdParam,
  updateStaffSchema,
} from '../../schemas/admin-console.schemas.js';
import { listAuditLog, systemOverview } from '../../services/admin-console.service.js';
import { inviteStaff, listStaff, resendStaffInvite, updateStaff } from '../../services/staff.service.js';

/**
 * The admin console's own administration (Phase 36). Super Admin only.
 *
 *   GET   /v1/admin/console/staff                     staff and their roles
 *   POST  /v1/admin/console/staff                     invite a member of staff
 *   PATCH /v1/admin/console/staff/:id                 change a role; disable or re-enable
 *   POST  /v1/admin/console/staff/:id/resend-invite   a fresh invitation link
 *   GET   /v1/admin/console/audit                     the audit log, filtered, newest first
 *   GET   /v1/admin/console/system                    what is running and what is configured
 *
 * Staff changes are audited by the service with before and after, so the log
 * records what the role *was* — an `auditAction` here would only know the
 * request.
 */
const router = Router();

router.use(identify, requireAdmin, requireAdminRole());

router.get(
  '/staff',
  asyncHandler(async (req, res) => {
    res.json({ data: await listStaff() });
  }),
);

router.post(
  '/staff',
  validate({ body: inviteStaffSchema }),
  asyncHandler(async (req, res) => {
    res.status(201).json({ data: await inviteStaff(req.body) });
  }),
);

router.patch(
  '/staff/:id',
  validate({ params: staffIdParam, body: updateStaffSchema }),
  asyncHandler(async (req, res) => {
    res.json({ data: await updateStaff(req.params.id, req.body) });
  }),
);

router.post(
  '/staff/:id/resend-invite',
  validate({ params: staffIdParam, body: noBody }),
  asyncHandler(async (req, res) => {
    res.json({ data: await resendStaffInvite(req.params.id) });
  }),
);

router.get(
  '/audit',
  validate({ query: auditQuerySchema }),
  asyncHandler(async (req, res) => {
    res.json(await listAuditLog(req.query));
  }),
);

router.get(
  '/system',
  asyncHandler(async (req, res) => {
    res.json({ data: await systemOverview() });
  }),
);

export default router;
