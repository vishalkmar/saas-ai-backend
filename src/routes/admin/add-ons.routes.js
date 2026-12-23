import { Router } from 'express';
import { z } from 'zod';

import { LIMIT_KEYS } from '../../config/limits.js';
import { asyncHandler } from '../../lib/async-handler.js';
import { identify, requireAdmin } from '../../middleware/authenticate.middleware.js';
import { requireAdminPermission as can } from '../../middleware/authorize.middleware.js';
import { validate } from '../../middleware/validate.middleware.js';
import { createAddOn, listAddOns, updateAddOn } from '../../services/add-on.service.js';

/** Phase 48.6: add-ons, managed with the plans they extend. */
const router = Router();
router.use(identify, requireAdmin);

const amount = z.coerce.number().int().min(1).max(Number.MAX_SAFE_INTEGER);
const price = z.coerce.number().int().min(0).max(100_000_000);

const createSchema = z
  .object({
    key: z.string().trim().toLowerCase().regex(/^[a-z0-9][a-z0-9-]{1,58}[a-z0-9]$/, 'Use lowercase letters, numbers and hyphens'),
    name: z.string().trim().min(1).max(80),
    limitKey: z.enum(LIMIT_KEYS),
    amount,
    priceMinor: price,
    currency: z.string().trim().toUpperCase().length(3).default('INR'),
    cycle: z.enum(['MONTHLY', 'YEARLY']).default('MONTHLY'),
    isActive: z.boolean().default(true),
  })
  .strict();

const updateSchema = z
  .object({ name: z.string().trim().min(1).max(80), amount, priceMinor: price, isActive: z.boolean() })
  .partial()
  .strict()
  .refine((body) => Object.keys(body).length > 0, { message: 'Provide at least one field to update' });

const idParam = z.object({ id: z.string().uuid() });

router.get(
  '/',
  can('plans:read'),
  asyncHandler(async (req, res) => {
    res.json({ data: await listAddOns() });
  }),
);

router.post(
  '/',
  can('plans:create'),
  validate({ body: createSchema }),
  asyncHandler(async (req, res) => {
    res.status(201).json({ data: await createAddOn(req.body) });
  }),
);

router.patch(
  '/:id',
  can('plans:update_pricing'),
  validate({ params: idParam, body: updateSchema }),
  asyncHandler(async (req, res) => {
    res.json({ data: await updateAddOn(req.params.id, req.body) });
  }),
);

export default router;
