import { Router } from 'express';
import { z } from 'zod';

import { LIMIT_KEYS } from '../../config/limits.js';
import { asyncHandler } from '../../lib/async-handler.js';
import { identify, requireAdmin } from '../../middleware/authenticate.middleware.js';
import { requireAdminPermission as can } from '../../middleware/authorize.middleware.js';
import { validate } from '../../middleware/validate.middleware.js';
import {
  approveRequest,
  listQuotaRequests,
  rejectRequest,
  removeOverride,
  setOverride,
  workspaceLimitsForStaff,
} from '../../services/quota-request.service.js';

/** Phase 48.16: the quota request queue and per-workspace limit overrides. */
const router = Router();
router.use(identify, requireAdmin);

const idParam = z.object({ id: z.string().uuid() });
const tenantParam = z.object({ tenantId: z.string().uuid() });
const limitParam = z.object({ tenantId: z.string().uuid(), key: z.enum(LIMIT_KEYS) });
const expires = z.coerce.date().nullable().optional();

router.get(
  '/',
  can('customers:read'),
  validate({ query: z.object({ status: z.enum(['PENDING', 'APPROVED', 'REJECTED', 'CANCELLED', 'ALL']).default('PENDING') }).strict() }),
  asyncHandler(async (req, res) => {
    res.json({ data: await listQuotaRequests(req.query) });
  }),
);

router.post(
  '/:id/approve',
  can('customers:manage_limits'),
  validate({
    params: idParam,
    body: z
      .object({ value: z.coerce.number().int().min(1).max(Number.MAX_SAFE_INTEGER).optional(), unlimited: z.boolean().optional(), expiresAt: expires, note: z.string().trim().max(500).optional() })
      .strict(),
  }),
  asyncHandler(async (req, res) => {
    res.json({ data: await approveRequest(req.params.id, req.body, { staffId: req.auth.userId }) });
  }),
);

router.post(
  '/:id/reject',
  can('customers:manage_limits'),
  validate({ params: idParam, body: z.object({ note: z.string().trim().min(1).max(500) }).strict() }),
  asyncHandler(async (req, res) => {
    res.json({ data: await rejectRequest(req.params.id, req.body, { staffId: req.auth.userId }) });
  }),
);

router.get(
  '/tenants/:tenantId/limits',
  can('customers:read'),
  validate({ params: tenantParam }),
  asyncHandler(async (req, res) => {
    res.json({ data: await workspaceLimitsForStaff(req.params.tenantId) });
  }),
);

router.put(
  '/tenants/:tenantId/limits/:key',
  can('customers:manage_limits'),
  validate({
    params: limitParam,
    body: z
      .object({ value: z.coerce.number().int().min(0).max(Number.MAX_SAFE_INTEGER).default(0), unlimited: z.boolean().default(false), expiresAt: expires, reason: z.string().trim().min(3).max(500) })
      .strict(),
  }),
  asyncHandler(async (req, res) => {
    res.json({ data: await setOverride(req.params.tenantId, req.params.key, req.body, { staffId: req.auth.userId }) });
  }),
);

router.delete(
  '/tenants/:tenantId/limits/:key',
  can('customers:manage_limits'),
  validate({ params: limitParam }),
  asyncHandler(async (req, res) => {
    res.json({ data: await removeOverride(req.params.tenantId, req.params.key, { staffId: req.auth.userId }) });
  }),
);

export default router;
