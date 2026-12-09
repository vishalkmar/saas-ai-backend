import { Router } from 'express';

import { asyncHandler } from '../../lib/async-handler.js';
import { identify, requireAdmin } from '../../middleware/authenticate.middleware.js';
import { requireAdminPermission as can } from '../../middleware/authorize.middleware.js';
import { auditAction, jobName } from '../../middleware/audit.middleware.js';
import { noBody, validate } from '../../middleware/validate.middleware.js';
import { impersonateSchema } from '../../schemas/auth.schemas.js';
import {
  activateTenantSchema,
  changePlanSchema,
  listTenantsQuerySchema,
  offboardTenantSchema,
  reactivateTenantSchema,
  suspendTenantSchema,
  tenantIdParam,
} from '../../schemas/tenant.schemas.js';
import { endImpersonation, startImpersonation } from '../../services/impersonation.service.js';
import {
  activateTenant,
  changePlan,
  exportTenantData,
  offboardTenant,
  reactivateTenant,
  runRetentionSweep,
  suspendTenant,
} from '../../services/tenant-provisioning.service.js';
import { getTenantAuditLog, getTenantDetail, listTenants } from '../../services/tenant.service.js';

const router = Router();

/**
 * Customer directory and provisioning (spec §6, "Admin — Tenants").
 *
 * Read is wide — Support and Finance both need to look a customer up. Write is
 * narrow: activating, suspending, re-pricing and closing an account are all
 * things that change what somebody pays or whether they can work, so they are
 * Super Admin only. Impersonation lives here too, since it is scoped to a
 * tenant; the role check for it is its own (Support may view, Finance may not).
 */
router.use(identify, requireAdmin);

// --- jobs, before /:id so they are not parsed as a tenant id -----------------

router.post(
  '/jobs/retention-sweep',
  auditAction('job.run_manually', { entityType: 'Job', entityId: jobName }),
  validate({ body: noBody }),
  can('customers:run_jobs'),
  asyncHandler(async (req, res) => {
    // `dryRun` first is the point: the destructive version should be something
    // you opt into after seeing the list.
    res.json(await runRetentionSweep({ dryRun: req.query.dryRun !== 'false' }));
  }),
);

// --- directory ---------------------------------------------------------------

router.get(
  '/',
  can('customers:read'),
  validate({ query: listTenantsQuerySchema }),
  asyncHandler(async (req, res) => {
    res.json(await listTenants(req.query));
  }),
);

router.get(
  '/:id',
  can('customers:read'),
  validate({ params: tenantIdParam }),
  asyncHandler(async (req, res) => {
    res.json({ data: await getTenantDetail(req.params.id) });
  }),
);

router.get(
  '/:id/audit',
  can('customers:read'),
  validate({ params: tenantIdParam }),
  asyncHandler(async (req, res) => {
    res.json({ data: await getTenantAuditLog(req.params.id) });
  }),
);

router.get(
  '/:id/export',
  can('customers:export_data'),
  validate({ params: tenantIdParam }),
  asyncHandler(async (req, res) => {
    const data = await exportTenantData(req.params.id);

    res.setHeader('Content-Type', 'application/json');
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="${data.tenant.slug}-export-${new Date().toISOString().slice(0, 10)}.json"`,
    );
    res.send(JSON.stringify(data, null, 2));
  }),
);

// --- provisioning ------------------------------------------------------------

router.post(
  '/:id/activate',
  can('customers:activate'),
  validate({ params: tenantIdParam, body: activateTenantSchema }),
  asyncHandler(async (req, res) => {
    const result = await activateTenant(req.params.id, req.body);

    // The API keys in this response are plaintext and are never retrievable
    // again — the response body says so, so nobody discards it by accident.
    res.status(201).json({
      data: result,
      message: 'Workspace activated. Copy the API keys now — they cannot be shown again.',
    });
  }),
);

router.post(
  '/:id/suspend',
  can('customers:suspend'),
  validate({ params: tenantIdParam, body: suspendTenantSchema }),
  asyncHandler(async (req, res) => {
    res.json({ data: await suspendTenant(req.params.id, req.body.reason) });
  }),
);

router.post(
  '/:id/reactivate',
  can('customers:suspend'),
  validate({ params: tenantIdParam, body: reactivateTenantSchema }),
  asyncHandler(async (req, res) => {
    res.json({ data: await reactivateTenant(req.params.id, req.body.reason) });
  }),
);

router.post(
  '/:id/change-plan',
  can('customers:change_plan'),
  validate({ params: tenantIdParam, body: changePlanSchema }),
  asyncHandler(async (req, res) => {
    res.json({ data: await changePlan(req.params.id, req.body) });
  }),
);

router.post(
  '/:id/offboard',
  can('customers:offboard'),
  validate({ params: tenantIdParam, body: offboardTenantSchema }),
  asyncHandler(async (req, res) => {
    res.json({ data: await offboardTenant(req.params.id, req.body) });
  }),
);

// --- impersonation (module 2.10, scoped to a tenant) -------------------------

router.post(
  '/:id/impersonate',
  can('customers:impersonate'),
  validate({ params: tenantIdParam, body: impersonateSchema }),
  asyncHandler(async (req, res) => {
    res.json(
      await startImpersonation({
        tenantId: req.params.id,
        admin: { id: req.auth.userId, email: req.auth.email ?? null, role: req.auth.role },
        reason: req.body.reason,
      }),
    );
  }),
);

router.post(
  '/:id/impersonate/end',
  can('customers:impersonate'),
  validate({ body: noBody, params: tenantIdParam }),
  asyncHandler(async (req, res) => {
    res.json(
      await endImpersonation({
        tenantId: req.params.id,
        admin: { id: req.auth.userId, email: req.auth.email ?? null },
      }),
    );
  }),
);

export default router;
