import { Router } from 'express';

import { asyncHandler } from '../lib/async-handler.js';
import { identify, requireTenantUser } from '../middleware/authenticate.middleware.js';
import { requireTenantRole } from '../middleware/authorize.middleware.js';
import { validate } from '../middleware/validate.middleware.js';
import {
  changeRoleSchema,
  inviteMemberSchema,
  memberIdParam,
  overviewQuerySchema,
  searchQuerySchema,
  updateBrandingSchema,
  updateProfileSchema,
} from '../schemas/tenant-workspace.schemas.js';
import { getTenantOverview, searchWorkspace } from '../services/tenant-overview.service.js';
import {
  changeRole,
  getWorkspace,
  inviteMember,
  listTeam,
  removeMember,
  resendInvite,
  updateBranding,
  updateProfile,
} from '../services/tenant-workspace.service.js';

const router = Router();

/**
 * A customer's own workspace (spec §6, "Tenant — Settings"; Phase 12).
 *
 * `req.auth.tenantId` is the only source of the workspace being acted on. No
 * route here takes a tenant id from the client — one that did would be a route
 * that lets one customer read or edit another.
 *
 * **Reading is open to every member**; the shell, the overview and search are
 * what the dashboard is made of, and a Developer who cannot see the workspace
 * name has a broken product. **Writing is Owner-only**: company details appear
 * on invoices, branding appears in front of the customer's own customers, and
 * team changes decide who can do anything at all.
 */
router.use(identify, requireTenantUser);

const ownerOnly = requireTenantRole('OWNER');

// --- the shell (module 12.01) ------------------------------------------------

/** Identity, plan, entitlements and live usage — one request for the shell. */
router.get(
  '/me',
  asyncHandler(async (req, res) => {
    res.json({ data: await getWorkspace(req.auth.tenantId) });
  }),
);

// --- overview (module 12.02) --------------------------------------------------

router.get(
  '/overview',
  validate({ query: overviewQuerySchema }),
  asyncHandler(async (req, res) => {
    res.json({ data: await getTenantOverview(req.auth.tenantId, { days: req.query.days }) });
  }),
);

// --- search (module 12.08) ----------------------------------------------------

router.get(
  '/search',
  validate({ query: searchQuerySchema }),
  asyncHandler(async (req, res) => {
    res.json({
      data: await searchWorkspace(req.auth.tenantId, req.query.q, { limit: req.query.limit }),
    });
  }),
);

// --- profile and branding (module 12.03) --------------------------------------

router.patch(
  '/profile',
  ownerOnly,
  validate({ body: updateProfileSchema }),
  asyncHandler(async (req, res) => {
    res.json({ data: await updateProfile(req.auth.tenantId, req.body) });
  }),
);

/**
 * Branding is additionally gated on the `custom_branding` plan flag, inside the
 * service. The role check here answers "may this person edit"; the flag answers
 * "does this workspace have the feature" — two different questions that would
 * be wrong to collapse into one.
 */
router.patch(
  '/branding',
  ownerOnly,
  validate({ body: updateBrandingSchema }),
  asyncHandler(async (req, res) => {
    res.json({ data: await updateBranding(req.auth.tenantId, req.body) });
  }),
);

// --- team (module 12.04) ------------------------------------------------------

/** Readable by everyone: knowing who is in the workspace is not privileged. */
router.get(
  '/team',
  asyncHandler(async (req, res) => {
    res.json(await listTeam(req.auth.tenantId));
  }),
);

router.post(
  '/team',
  ownerOnly,
  validate({ body: inviteMemberSchema }),
  asyncHandler(async (req, res) => {
    res.status(201).json({ data: await inviteMember(req.auth.tenantId, req.body) });
  }),
);

router.patch(
  '/team/:id/role',
  ownerOnly,
  validate({ params: memberIdParam, body: changeRoleSchema }),
  asyncHandler(async (req, res) => {
    res.json({
      data: await changeRole(req.auth.tenantId, req.params.id, req.body.role, req.auth.userId),
    });
  }),
);

router.post(
  '/team/:id/resend-invite',
  ownerOnly,
  validate({ params: memberIdParam }),
  asyncHandler(async (req, res) => {
    res.json({ data: await resendInvite(req.auth.tenantId, req.params.id) });
  }),
);

router.delete(
  '/team/:id',
  ownerOnly,
  validate({ params: memberIdParam }),
  asyncHandler(async (req, res) => {
    await removeMember(req.auth.tenantId, req.params.id, req.auth.userId);
    res.status(204).end();
  }),
);

export default router;
