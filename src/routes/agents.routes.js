import { Router } from 'express';

import { asyncHandler } from '../lib/async-handler.js';
import { identify, requireTenantUser } from '../middleware/authenticate.middleware.js';
import { blockDuringImpersonation, requireTenantPermission } from '../middleware/authorize.middleware.js';
import { validate } from '../middleware/validate.middleware.js';
import {
  agentIdParam,
  agentKeySchema,
  createAgentSchema,
  updateAgentSchema,
} from '../schemas/agent.schemas.js';
import {
  createAgent,
  deleteAgent,
  issueAgentKey,
  listAgents,
  updateAgent,
} from '../services/agent.service.js';

/**
 * A workspace's AI agents (`/v1/ai-agents`).
 *
 * Not `/v1/agents`: that path belongs to the public API (an API key listing
 * the agents it may use), and a router mounted there with a session guard
 * would turn every SDK call into a 401.
 *
 * Reading is open to every member — the Training Studio needs the list. Making,
 * renaming and deleting agents and issuing their keys takes the same role as
 * issuing any other key, and is refused while support is impersonating: those
 * responses carry secrets meant for the customer alone.
 */
const router = Router();

router.use(identify, requireTenantUser);

router.get(
  '/',
  requireTenantPermission('agents:read'),
  asyncHandler(async (req, res) => {
    res.json({ data: await listAgents(req.auth.tenantId) });
  }),
);

router.post(
  '/',
  requireTenantPermission('agents:create'),
  blockDuringImpersonation,
  validate({ body: createAgentSchema }),
  asyncHandler(async (req, res) => {
    const data = await createAgent({ ...req.body, tenantId: req.auth.tenantId, userId: req.auth.userId });
    res.status(201).json({ data, message: 'Copy these keys now — they cannot be shown again.' });
  }),
);

router.patch(
  '/:id',
  requireTenantPermission('agents:update'),
  validate({ params: agentIdParam, body: updateAgentSchema }),
  asyncHandler(async (req, res) => {
    res.json({ data: await updateAgent(req.auth.tenantId, req.params.id, req.body) });
  }),
);

router.delete(
  '/:id',
  requireTenantPermission('agents:delete'),
  blockDuringImpersonation,
  validate({ params: agentIdParam }),
  asyncHandler(async (req, res) => {
    res.json({ data: await deleteAgent(req.auth.tenantId, req.params.id) });
  }),
);

router.post(
  '/:id/keys',
  requireTenantPermission('agents:manage_keys'),
  blockDuringImpersonation,
  validate({ params: agentIdParam, body: agentKeySchema }),
  asyncHandler(async (req, res) => {
    const data = await issueAgentKey({
      tenantId: req.auth.tenantId,
      userId: req.auth.userId,
      agentId: req.params.id,
      type: req.body.type,
    });
    res.status(201).json({ data, message: 'Copy this key now — it cannot be shown again.' });
  }),
);

export default router;
