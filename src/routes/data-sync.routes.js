import { Router } from 'express';

import { env } from '../config/env.js';
import { asyncHandler } from '../lib/async-handler.js';
import { identify, requireTenantUser } from '../middleware/authenticate.middleware.js';
import { requireTenantPermission } from '../middleware/authorize.middleware.js';
import { noBody, validate } from '../middleware/validate.middleware.js';
import {
  agentParam,
  createSyncSchema,
  listRecordsQuerySchema,
  previewSyncSchema,
  syncParam,
  updateSyncSchema,
} from '../schemas/data-sync.schemas.js';
import { currentSyncKey, issueSyncKey } from '../services/agent.service.js';
import {
  LIMITS,
  createSync,
  deleteSync,
  listRecords,
  listSyncs,
  previewDatabase,
  previewUrl,
  pushSyncFor,
  requireAgent,
  runSync,
  updateSync,
} from '../services/data-sync.service.js';

/**
 * The Training Studio's "Data Sync" tab (2026-12-11): how one agent stays in
 * step with the customer's own platform. `/v1/data-sync`.
 *
 * Reading needs `knowledge:read`; adding or running a sync `knowledge:add`
 * (it adds knowledge); removing one `knowledge:delete`; the sync key
 * `agents:manage_keys`, like every other key of an agent.
 */
const router = Router();
router.use(identify, requireTenantUser);

/** Everything the tab shows for one agent. */
router.get(
  '/agents/:agentId',
  requireTenantPermission('knowledge:read'),
  validate({ params: agentParam }),
  asyncHandler(async (req, res) => {
    const { tenantId } = req.auth;
    const { agentId } = req.params;
    await pushSyncFor(tenantId, agentId);
    const [syncs, key] = await Promise.all([listSyncs(tenantId, agentId), currentSyncKey(tenantId, agentId)]);
    res.json({
      data: {
        push: {
          endpoint: `${env.API_PUBLIC_URL}/v1/knowledge/records`,
          key,
          limits: { recordsPerCall: LIMITS.recordsPerPush, recordsPerAgent: LIMITS.recordsPerAgent },
        },
        syncs,
      },
    });
  }),
);

/** A new sync key for this agent; the old one stops working. Shown once. */
router.post(
  '/agents/:agentId/key',
  requireTenantPermission('agents:manage_keys'),
  validate({ params: agentParam, body: noBody }),
  asyncHandler(async (req, res) => {
    res.set('Cache-Control', 'no-store');
    const data = await issueSyncKey({ tenantId: req.auth.tenantId, userId: req.auth.userId, agentId: req.params.agentId });
    res.status(201).json({ data, message: 'Copy this key now — it cannot be shown again.' });
  }),
);

router.post(
  '/agents/:agentId/syncs',
  requireTenantPermission('knowledge:add'),
  validate({ params: agentParam, body: createSyncSchema }),
  asyncHandler(async (req, res) => {
    res.status(201).json({ data: await createSync(req.auth.tenantId, req.params.agentId, req.body, req.auth.userId) });
  }),
);

/** What a URL or database sync would bring in, without keeping anything. */
router.post(
  '/agents/:agentId/preview',
  requireTenantPermission('knowledge:add'),
  validate({ params: agentParam, body: previewSyncSchema }),
  asyncHandler(async (req, res) => {
    // The agent must be this workspace's, like every other route here.
    await requireAgent(req.auth.tenantId, req.params.agentId);
    const data =
      req.body.kind === 'URL' ? await previewUrl(req.body) : await previewDatabase(req.auth.tenantId, req.body);
    res.json({ data });
  }),
);

router.get(
  '/agents/:agentId/records',
  requireTenantPermission('knowledge:read'),
  validate({ params: agentParam, query: listRecordsQuerySchema }),
  asyncHandler(async (req, res) => {
    const { syncId, q, limit } = req.query;
    res.json({ data: await listRecords(req.auth.tenantId, req.params.agentId, { syncId, query: q, take: limit }) });
  }),
);

router.patch(
  '/syncs/:id',
  requireTenantPermission('knowledge:add'),
  validate({ params: syncParam, body: updateSyncSchema }),
  asyncHandler(async (req, res) => {
    res.json({ data: await updateSync(req.auth.tenantId, req.params.id, req.body) });
  }),
);

router.post(
  '/syncs/:id/run',
  requireTenantPermission('knowledge:add'),
  validate({ params: syncParam, body: noBody }),
  asyncHandler(async (req, res) => {
    res.json({ data: await runSync(req.auth.tenantId, req.params.id) });
  }),
);

router.delete(
  '/syncs/:id',
  requireTenantPermission('knowledge:delete'),
  validate({ params: syncParam }),
  asyncHandler(async (req, res) => {
    res.json({ data: await deleteSync(req.auth.tenantId, req.params.id) });
  }),
);

export default router;
