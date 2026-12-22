import { Router } from 'express';

import { asyncHandler } from '../lib/async-handler.js';
import { identify, requireTenantUser } from '../middleware/authenticate.middleware.js';
import { requireTenantPermission } from '../middleware/authorize.middleware.js';
import { noBody, validate } from '../middleware/validate.middleware.js';
import {
  agentParam,
  createDatabaseSchema,
  databaseParam,
  rowsQuerySchema,
  testDatabaseSchema,
  updateDatabaseSchema,
} from '../schemas/knowledge-database.schemas.js';
import {
  createDatabase,
  deleteDatabase,
  getDatabase,
  listDatabases,
  syncDatabase,
  tableRows,
  testConnection,
  updateDatabase,
} from '../services/knowledge-database.service.js';

/**
 * The Training Studio's "Databases" tab (2026-12-22), `/v1/knowledge-databases`.
 *
 * Seeing the databases and their data needs `knowledge:read`; connecting,
 * changing and syncing `knowledge:add` (it adds knowledge); removing one
 * `knowledge:delete`. No response ever carries a password, key or token.
 */
const router = Router();
router.use(identify, requireTenantUser);

const tenant = (req) => req.auth.tenantId;
const reply = (fn, status = 200) =>
  asyncHandler(async (req, res) => {
    res.set('Cache-Control', 'no-store');
    res.status(status).json({ data: await fn(req) });
  });

router.get('/agents/:agentId', requireTenantPermission('knowledge:read'), validate({ params: agentParam }), reply((req) => listDatabases(tenant(req), req.params.agentId)));
router.post(
  '/agents/:agentId/test',
  requireTenantPermission('knowledge:add'),
  validate({ params: agentParam, body: testDatabaseSchema }),
  reply((req) => testConnection(tenant(req), { ...req.body, agentId: req.params.agentId })),
);
router.post(
  '/agents/:agentId',
  requireTenantPermission('knowledge:add'),
  validate({ params: agentParam, body: createDatabaseSchema }),
  reply((req) => createDatabase(tenant(req), req.params.agentId, req.body, req.auth.userId), 201),
);

router.get('/:id', requireTenantPermission('knowledge:read'), validate({ params: databaseParam }), reply((req) => getDatabase(tenant(req), req.params.id)));
router.patch('/:id', requireTenantPermission('knowledge:add'), validate({ params: databaseParam, body: updateDatabaseSchema }), reply((req) => updateDatabase(tenant(req), req.params.id, req.body)));
router.post('/:id/sync', requireTenantPermission('knowledge:add'), validate({ params: databaseParam, body: noBody }), reply((req) => syncDatabase(tenant(req), req.params.id)));
router.get('/:id/rows', requireTenantPermission('knowledge:read'), validate({ params: databaseParam, query: rowsQuerySchema }), reply((req) => tableRows(tenant(req), req.params.id, req.query.table, req.query)));
router.delete('/:id', requireTenantPermission('knowledge:delete'), validate({ params: databaseParam }), reply((req) => deleteDatabase(tenant(req), req.params.id)));

export default router;
