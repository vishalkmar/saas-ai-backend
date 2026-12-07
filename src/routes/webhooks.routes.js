import { Router } from 'express';

import { webhookEventTypes } from '../config/events.js';
import { asyncHandler } from '../lib/async-handler.js';
import { identify, requireTenantUser } from '../middleware/authenticate.middleware.js';
import { requireTenantPermission } from '../middleware/authorize.middleware.js';
import { noBody, validate } from '../middleware/validate.middleware.js';
import {
  createEndpointSchema,
  endpointIdParam,
  updateEndpointSchema,
} from '../schemas/notification.schemas.js';
import {
  createEndpoint,
  deleteEndpoint,
  listDeliveries,
  listEndpoints,
  rotateSecret,
  sendTestEvent,
  updateEndpoint,
} from '../services/webhook.service.js';

const router = Router();

/**
 * A tenant's own outbound webhooks (module 11.08).
 *
 * **Owner and Developer**, not Editor: this is integration plumbing, and the
 * signing secret it hands back is a credential. An Editor works on content.
 */
router.use(identify, requireTenantUser);

/** Which events can be subscribed to. Declared before `/:id`. */
router.get('/events', requireTenantPermission('webhooks:read'), (req, res) => {
  res.json({ data: webhookEventTypes() });
});

router.get(
  '/',
  requireTenantPermission('webhooks:read'),
  asyncHandler(async (req, res) => {
    res.json({ data: await listEndpoints(req.auth.tenantId) });
  }),
);

/**
 * The **only** response that contains the signing secret in full.
 *
 * A receiver needs it to verify, and we need it to sign — so it is shown once,
 * at creation, and every later read returns a hint instead. Somebody who loses
 * it rotates rather than reads.
 */
router.post(
  '/',
  requireTenantPermission('webhooks:manage'),
  validate({ body: createEndpointSchema }),
  asyncHandler(async (req, res) => {
    const endpoint = await createEndpoint(req.auth.tenantId, req.body);

    res.status(201).json({
      data: endpoint,
      message:
        'Store the signing secret now — it is shown once and cannot be read again. Rotate it if you lose it.',
    });
  }),
);

router.patch(
  '/:id',
  requireTenantPermission('webhooks:manage'),
  validate({ params: endpointIdParam, body: updateEndpointSchema }),
  asyncHandler(async (req, res) => {
    res.json({ data: await updateEndpoint(req.auth.tenantId, req.params.id, req.body) });
  }),
);

router.delete(
  '/:id',
  requireTenantPermission('webhooks:manage'),
  validate({ params: endpointIdParam }),
  asyncHandler(async (req, res) => {
    await deleteEndpoint(req.auth.tenantId, req.params.id);
    res.status(204).end();
  }),
);

router.post(
  '/:id/rotate-secret',
  requireTenantPermission('webhooks:manage'),
  validate({ body: noBody, params: endpointIdParam }),
  asyncHandler(async (req, res) => {
    const endpoint = await rotateSecret(req.auth.tenantId, req.params.id);
    res.json({
      data: endpoint,
      message: 'The previous secret stopped working immediately. Update your receiver now.',
    });
  }),
);

/**
 * Send a test delivery.
 *
 * Goes through the same queue and the same signing as a real event — a test
 * that took a different path would prove nothing about the real one.
 */
router.post(
  '/:id/test',
  requireTenantPermission('webhooks:manage'),
  validate({ body: noBody, params: endpointIdParam }),
  asyncHandler(async (req, res) => {
    res.json({ data: await sendTestEvent(req.auth.tenantId, req.params.id) });
  }),
);

/** Recent attempts, so a customer can debug their own receiver. */
router.get(
  '/:id/deliveries',
  requireTenantPermission('webhooks:read'),
  validate({ params: endpointIdParam }),
  asyncHandler(async (req, res) => {
    res.json({ data: await listDeliveries(req.auth.tenantId, req.params.id) });
  }),
);

export default router;
