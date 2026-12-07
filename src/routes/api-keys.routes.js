import { Router } from 'express';

import { asyncHandler } from '../lib/async-handler.js';
import { identify, requireTenantUser } from '../middleware/authenticate.middleware.js';
import { blockDuringImpersonation, requireTenantPermission } from '../middleware/authorize.middleware.js';
import { validate } from '../middleware/validate.middleware.js';
import { apiKeyIdParam, createApiKeySchema } from '../schemas/auth.schemas.js';
import { issueApiKey, listApiKeys, revokeApiKey } from '../services/api-key.service.js';

const router = Router();

/**
 * Tenant-facing API key management (spec §6, "Public — API Keys").
 *
 * Owner and Developer only: per the roles matrix an Editor works on training
 * and content, and has no reason to mint credentials that bypass the UI
 * entirely. Key creation and revocation are also blocked while an admin is
 * impersonating — support diagnosing a problem must never be able to walk away
 * holding a live credential for a customer's account.
 */

router.use(identify, requireTenantUser);

router.get(
  '/',
  requireTenantPermission('api_keys:read'),
  asyncHandler(async (req, res) => {
    res.json({ data: await listApiKeys(req.auth.tenantId) });
  }),
);

router.post(
  '/',
  requireTenantPermission('api_keys:manage'),
  blockDuringImpersonation,
  validate({ body: createApiKeySchema }),
  asyncHandler(async (req, res) => {
    const key = await issueApiKey({
      ...req.body,
      tenantId: req.auth.tenantId,
      createdById: req.auth.userId,
    });

    // `key.key` is the plaintext, returned here and never again.
    res.status(201).json({
      data: key,
      message: 'Copy this key now — it cannot be shown again.',
    });
  }),
);

router.delete(
  '/:id',
  requireTenantPermission('api_keys:manage'),
  blockDuringImpersonation,
  validate({ params: apiKeyIdParam }),
  asyncHandler(async (req, res) => {
    // The tenant filter is applied by the isolation layer, so a key id from
    // another workspace resolves to nothing rather than to somebody else's key.
    await revokeApiKey(req.params.id);
    res.status(204).end();
  }),
);

export default router;
