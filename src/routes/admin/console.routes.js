import { Router } from 'express';

import { asyncHandler } from '../../lib/async-handler.js';
import { identify, requireAdmin } from '../../middleware/authenticate.middleware.js';
import { requireAdminPermission as can } from '../../middleware/authorize.middleware.js';
import { noBody, validate } from '../../middleware/validate.middleware.js';
import {
  auditQuerySchema,
  createRoleSchema,
  inviteStaffSchema,
  resetStaffPasswordSchema,
  roleIdParam,
  staffIdParam,
  staffPermissionsSchema,
  staffSessionParams,
  updateRoleSchema,
  updateStaffSchema,
} from '../../schemas/admin-console.schemas.js';
import { siteLogoSchema, updateSiteSchema } from '../../schemas/site.schemas.js';
import { adminCatalogue } from '../../services/admin-access.service.js';
import { getSiteConfig, removeSiteLogo, setSiteLogo, updateSiteConfig } from '../../services/site.service.js';
import {
  createAdminRole,
  deleteAdminRole,
  getAdminRole,
  listAdminRoles,
  updateAdminRole,
} from '../../services/admin-role.service.js';
import { listAuditLog, systemOverview } from '../../services/admin-console.service.js';
import {
  getStaffMember,
  inviteStaff,
  listStaff,
  listStaffSessions,
  resendStaffInvite,
  resetStaffPassword,
  resetStaffTwoFactor,
  revokeStaffSessions,
  setStaffPermissions,
  unlockStaff,
  updateStaff,
} from '../../services/staff.service.js';
import { ForbiddenError } from '../../lib/errors.js';
import { staffTwoFactorResetSchema } from '../../schemas/auth.schemas.js';
import { OTP_PURPOSE } from '../../services/one-time-code.service.js';
import { REALM } from '../../services/token.service.js';
import { assertStepUp } from '../../services/two-factor.service.js';

/**
 * The admin console's own administration (Phase 36). Super Admin only.
 *
 *   GET   /v1/admin/console/staff                     staff and their roles
 *   POST  /v1/admin/console/staff                     invite a member of staff
 *   PATCH /v1/admin/console/staff/:id                 change a role; disable or re-enable
 *   PUT   /v1/admin/console/staff/:id/permissions     permissions added for, or taken from, one person (40.7)
 *   POST  /v1/admin/console/staff/:id/resend-invite   a fresh invitation link
 *   GET   /v1/admin/console/staff/:id                 one person, their roles and effective access (40.4)
 *   POST  /v1/admin/console/staff/:id/reset-password  a new temporary password, shown once (40.3)
 *   POST  /v1/admin/console/staff/:id/2fa/reset       turn their two-step sign-in off (40.4)
 *   POST  /v1/admin/console/staff/:id/unlock          lift a sign-in lockout
 *   GET   /v1/admin/console/staff/:id/sessions        where they are signed in
 *   DELETE /v1/admin/console/staff/:id/sessions       sign them out everywhere
 *   DELETE /v1/admin/console/staff/:id/sessions/:sessionId   end one session
 *   GET   /v1/admin/console/audit                     the audit log, filtered, newest first
 *   GET   /v1/admin/console/system                    what is running and what is configured
 *   GET   /v1/admin/console/roles                     every role, with permissions and holders (40.2)
 *   GET   /v1/admin/console/roles/catalogue           every permission there is, by screen
 *   GET   /v1/admin/console/roles/:id                 one role and who holds it
 *   POST  /v1/admin/console/roles                     a custom role
 *   PATCH /v1/admin/console/roles/:id                 rename, describe, change its permissions
 *   DELETE /v1/admin/console/roles/:id                delete a custom role nobody holds
 *
 * Staff changes are audited by the service with before and after, so the log
 * records what the role *was* — an `auditAction` here would only know the
 * request.
 */
const router = Router();

router.use(identify, requireAdmin);

router.get(
  '/staff',
  can('staff:read'),
  asyncHandler(async (req, res) => {
    res.json({ data: await listStaff() });
  }),
);

router.post(
  '/staff',
  can('staff:create'),
  validate({ body: inviteStaffSchema }),
  asyncHandler(async (req, res) => {
    // The answer may carry a temporary password: never cache it anywhere.
    res.set('Cache-Control', 'no-store');
    res.status(201).json({ data: await inviteStaff(req.body) });
  }),
);

router.get(
  '/staff/:id',
  can('staff:read'),
  validate({ params: staffIdParam }),
  asyncHandler(async (req, res) => {
    res.json({ data: await getStaffMember(req.params.id) });
  }),
);

router.patch(
  '/staff/:id',
  can('staff:update'),
  validate({ params: staffIdParam, body: updateStaffSchema }),
  asyncHandler(async (req, res) => {
    res.json({ data: await updateStaff(req.params.id, req.body) });
  }),
);

router.put(
  '/staff/:id/permissions',
  can('staff:update'),
  validate({ params: staffIdParam, body: staffPermissionsSchema }),
  asyncHandler(async (req, res) => {
    res.json({ data: await setStaffPermissions(req.params.id, req.body) });
  }),
);

router.post(
  '/staff/:id/resend-invite',
  can('staff:create'),
  validate({ params: staffIdParam, body: noBody }),
  asyncHandler(async (req, res) => {
    res.json({ data: await resendStaffInvite(req.params.id) });
  }),
);

router.post(
  '/staff/:id/reset-password',
  can('staff:reset_password'),
  validate({ params: staffIdParam, body: resetStaffPasswordSchema }),
  asyncHandler(async (req, res) => {
    res.set('Cache-Control', 'no-store');
    res.json({ data: await resetStaffPassword(req.params.id, req.body) });
  }),
);

/*
 * Security phase: turning somebody else's two-step sign-in off needs a code
 * emailed to the *acting* admin's own address (POST /v1/auth/2fa/email-code,
 * purpose `staff.mfa_reset`). A hijacked console session alone cannot strip a
 * colleague's protection.
 */
router.post(
  '/staff/:id/2fa/reset',
  can('staff:reset_password'),
  validate({ params: staffIdParam, body: staffTwoFactorResetSchema }),
  asyncHandler(async (req, res) => {
    if (req.auth.impersonator) throw new ForbiddenError('Not while viewing as someone else.');
    await assertStepUp(REALM.ADMIN, req.auth.userId, OTP_PURPOSE.STAFF_MFA_RESET, req.body.emailCode, req.auth.sessionId);
    res.json({ data: await resetStaffTwoFactor(req.params.id) });
  }),
);

router.post(
  '/staff/:id/unlock',
  can('staff:reset_password'),
  validate({ params: staffIdParam, body: noBody }),
  asyncHandler(async (req, res) => {
    res.json({ data: await unlockStaff(req.params.id) });
  }),
);

router.get(
  '/staff/:id/sessions',
  can('staff:sessions'),
  validate({ params: staffIdParam }),
  asyncHandler(async (req, res) => {
    res.json({ data: await listStaffSessions(req.params.id) });
  }),
);

router.delete(
  '/staff/:id/sessions',
  can('staff:sessions'),
  validate({ params: staffIdParam }),
  asyncHandler(async (req, res) => {
    res.json({ data: await revokeStaffSessions(req.params.id) });
  }),
);

router.delete(
  '/staff/:id/sessions/:sessionId',
  can('staff:sessions'),
  validate({ params: staffSessionParams }),
  asyncHandler(async (req, res) => {
    res.json({ data: await revokeStaffSessions(req.params.id, req.params.sessionId) });
  }),
);

// --- the public website (Phase 41) ------------------------------------------

router.get(
  '/site',
  can('site:manage'),
  asyncHandler(async (req, res) => {
    res.json({ data: await getSiteConfig() });
  }),
);

router.patch(
  '/site',
  can('site:manage'),
  validate({ body: updateSiteSchema }),
  asyncHandler(async (req, res) => {
    res.json({ data: await updateSiteConfig(req.body) });
  }),
);

router.put(
  '/site/logo',
  can('site:manage'),
  validate({ body: siteLogoSchema }),
  asyncHandler(async (req, res) => {
    res.json({ data: await setSiteLogo(req.body.dataUrl) });
  }),
);

router.delete(
  '/site/logo',
  can('site:manage'),
  asyncHandler(async (req, res) => {
    res.json({ data: await removeSiteLogo() });
  }),
);

router.get(
  '/audit',
  can('audit:read'),
  validate({ query: auditQuerySchema }),
  asyncHandler(async (req, res) => {
    res.json(await listAuditLog(req.query));
  }),
);

router.get(
  '/system',
  can('system:read'),
  asyncHandler(async (req, res) => {
    res.json({ data: await systemOverview() });
  }),
);

// --- roles (Phase 40.2) --------------------------------------------------------

router.get(
  '/roles',
  can('roles:read'),
  asyncHandler(async (req, res) => {
    res.json({ data: await listAdminRoles() });
  }),
);

router.get(
  '/roles/catalogue',
  can('roles:read'),
  asyncHandler(async (req, res) => {
    res.json({ data: adminCatalogue() });
  }),
);

router.get(
  '/roles/:id',
  can('roles:read'),
  validate({ params: roleIdParam }),
  asyncHandler(async (req, res) => {
    res.json({ data: await getAdminRole(req.params.id) });
  }),
);

router.post(
  '/roles',
  can('roles:manage'),
  validate({ body: createRoleSchema }),
  asyncHandler(async (req, res) => {
    res.status(201).json({ data: await createAdminRole({ ...req.body, actorId: req.auth.userId }) });
  }),
);

router.patch(
  '/roles/:id',
  can('roles:manage'),
  validate({ params: roleIdParam, body: updateRoleSchema }),
  asyncHandler(async (req, res) => {
    res.json({ data: await updateAdminRole({ ...req.body, id: req.params.id, actorId: req.auth.userId }) });
  }),
);

router.delete(
  '/roles/:id',
  can('roles:manage'),
  validate({ params: roleIdParam }),
  asyncHandler(async (req, res) => {
    res.json({ data: await deleteAdminRole(req.params.id) });
  }),
);

export default router;
