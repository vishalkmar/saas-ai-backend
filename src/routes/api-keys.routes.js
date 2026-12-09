import { Router } from 'express';

import { asyncHandler } from '../lib/async-handler.js';
import { identify, requireTenantUser } from '../middleware/authenticate.middleware.js';
import { blockDuringImpersonation, requireTenantPermission, tenantAccessOf } from '../middleware/authorize.middleware.js';
import { validate } from '../middleware/validate.middleware.js';
import { apiKeyIdParam, createApiKeySchema } from '../schemas/auth.schemas.js';
import { issueApiKey, listApiKeys, revokeApiKey } from '../services/api-key.service.js';
import { ForbiddenError } from '../lib/errors.js';

const router = Router();

/** What a key with each scope can do, as the workspace permissions it amounts to. */
const SCOPE_NEEDS = {
  chat: ['playground:use', 'agents:read'],
  read: ['inbox:read', 'agents:read', 'knowledge:read'],
  train: ['knowledge:add', 'knowledge:delete', 'knowledge:read'],
  reports: ['reports:read', 'reports:generate'],
  admin: [
    'playground:use',
    'agents:read',
    'inbox:read',
    'knowledge:read',
    'knowledge:add',
    'knowledge:delete',
    'reports:read',
    'reports:generate',
  ],
};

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
    /*
     * Security phase: nobody grants what they do not hold. A key's scopes are
     * permissions in another form, and a member with only `api_keys:manage`
     * could mint an `admin` key and read the inbox their role hides from them.
     */
    const access = await tenantAccessOf(req);
    const scopes = req.body.type === 'PUBLIC_WIDGET' ? ['chat'] : (req.body.scopes ?? ['chat']);
    const missing = [...new Set(scopes.flatMap((scope) => SCOPE_NEEDS[scope] ?? ['__unknown__']))].filter(
      (permission) => !access.permissions.has(permission),
    );
    if (missing.length > 0) {
      throw new ForbiddenError(`A key cannot do more than you can. It would need: ${missing.join(', ')}.`);
    }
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
