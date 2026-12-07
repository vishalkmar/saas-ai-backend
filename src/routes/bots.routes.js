import { Router, raw } from 'express';
import { z } from 'zod';
import { storeBotMedia, readBotMedia, searchBotLocations } from '../services/bot-assets.service.js';

import { executeApiCall } from '../lib/bot-http.js';
import { asyncHandler } from '../lib/async-handler.js';
import { NotFoundError } from '../lib/errors.js';
import { identify, requireTenantUser } from '../middleware/authenticate.middleware.js';
import { requireTenantPermission } from '../middleware/authorize.middleware.js';
import { createLimiter } from '../middleware/rate-limit.middleware.js';
import { noBody, validate } from '../middleware/validate.middleware.js';
import {
  botIdParam,
  createBotSchema,
  listBotsQuery,
  replyTestSchema,
  saveFlowSchema,
  sessionIdParam,
  sessionsQuery,
  startTestSchema,
  testApiSchema,
  updateBotSchema,
} from '../schemas/bot.schemas.js';
import {
  botOptions,
  createBot,
  deleteBot,
  duplicateBot,
  getBot,
  listBots,
  listSessions,
  publishBot,
  saveFlow,
  unpublishBot,
  updateBot,
} from '../services/bot.service.js';
import { getTestSession, replyToTestSession, startTestSession } from '../services/bot-runtime.service.js';

/**
 * Bots (Phase 38).
 *
 *   GET    /v1/bots                     the list, with 7-day session counts
 *   GET    /v1/bots/options             channels and teammates for the pickers
 *   POST   /v1/bots                     create (empty flow, draft)
 *   POST   /v1/bots/test-api            "Test API" in the API Call step
 *   GET    /v1/bots/:id                 one bot with its draft flow
 *   PATCH  /v1/bots/:id                 settings
 *   PUT    /v1/bots/:id/flow            save the draft flow
 *   POST   /v1/bots/:id/publish         make the draft live (or republish)
 *   POST   /v1/bots/:id/unpublish
 *   POST   /v1/bots/:id/duplicate
 *   DELETE /v1/bots/:id
 *   GET    /v1/bots/:id/sessions        the Logs tab
 *   POST   /v1/bots/:id/test            start the test chat on the draft
 *   GET    /v1/bots/:id/test/:sessionId the test chat's state
 *   POST   /v1/bots/:id/test/:sessionId reply in the test chat
 *
 * Every member of the workspace may build bots: they are the workspace's own
 * conversations, and the dashboard already lets every member read them.
 */
const router = Router();

router.use(identify, requireTenantUser);

/** A request from our servers to an address the customer chose: kept modest. */
const testApiLimiter = createLimiter({ windowMs: 60_000, limit: 20, prefix: 'rl:bot-test-api:' });
const testChatLimiter = createLimiter({ windowMs: 60_000, limit: 60, prefix: 'rl:bot-test-chat:' });
const assetsLimiter = createLimiter({ windowMs: 60_000, limit: 15, prefix: 'rl:bot-assets:' });

router.get(
  '/media',
  requireTenantPermission('bots:read'),
  validate({ query: z.object({ key: z.string().min(1).max(200) }).strict() }),
  asyncHandler(async (req, res) => {
    const { bytes, mimeType } = await readBotMedia(req.auth.tenantId, req.query.key);
    res.setHeader('Content-Type', mimeType);
    res.setHeader('Content-Disposition', `inline; filename="${req.query.key.split('/').at(-1)}"`);
    res.setHeader('Cache-Control', 'private, no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.send(bytes);
  }),
);

router.post(
  '/media',
  requireTenantPermission('bots:edit'),
  assetsLimiter,
  validate({ query: z.object({ mime: z.string().max(100), filename: z.string().min(1).max(150) }).strict() }),
  raw({ type: 'application/octet-stream', limit: '16mb' }),
  asyncHandler(async (req, res) => {
    res
      .status(201)
      .json({ data: await storeBotMedia(req.auth.tenantId, req.body, req.query.mime, req.query.filename) });
  }),
);
router.get(
  '/locations',
  requireTenantPermission('bots:edit'),
  assetsLimiter,
  validate({ query: z.object({ q: z.string().trim().min(3).max(200) }).strict() }),
  asyncHandler(async (req, res) => {
    res.json({ data: await searchBotLocations(req.query.q) });
  }),
);

router.get(
  '/',
  requireTenantPermission('bots:read'),
  validate({ query: listBotsQuery }),
  asyncHandler(async (req, res) => {
    res.json({ data: await listBots(req.auth.tenantId, req.query) });
  }),
);

router.get(
  '/options',
  requireTenantPermission('bots:read'),
  asyncHandler(async (req, res) => {
    res.json({ data: await botOptions(req.auth.tenantId) });
  }),
);

router.post(
  '/',
  requireTenantPermission('bots:edit'),
  validate({ body: createBotSchema }),
  asyncHandler(async (req, res) => {
    const bot = await createBot({ tenantId: req.auth.tenantId, userId: req.auth.userId, ...req.body });
    res.status(201).json({ data: bot });
  }),
);

router.post(
  '/test-api',
  requireTenantPermission('bots:edit'),
  testApiLimiter,
  validate({ body: testApiSchema }),
  asyncHandler(async (req, res) => {
    const { variables, ...step } = req.body;
    res.json({ data: await executeApiCall(step, variables) });
  }),
);

router.get(
  '/:id',
  requireTenantPermission('bots:read'),
  validate({ params: botIdParam }),
  asyncHandler(async (req, res) => {
    res.json({ data: await getBot(req.auth.tenantId, req.params.id) });
  }),
);

router.patch(
  '/:id',
  requireTenantPermission('bots:edit'),
  validate({ params: botIdParam, body: updateBotSchema }),
  asyncHandler(async (req, res) => {
    res.json({ data: await updateBot(req.auth.tenantId, req.params.id, req.body) });
  }),
);

router.put(
  '/:id/flow',
  requireTenantPermission('bots:edit'),
  validate({ params: botIdParam, body: saveFlowSchema }),
  asyncHandler(async (req, res) => {
    res.json({ data: await saveFlow(req.auth.tenantId, req.params.id, req.body.flow) });
  }),
);

router.post(
  '/:id/publish',
  requireTenantPermission('bots:publish'),
  validate({ params: botIdParam, body: noBody }),
  asyncHandler(async (req, res) => {
    res.json({ data: await publishBot(req.auth.tenantId, req.params.id) });
  }),
);

router.post(
  '/:id/unpublish',
  requireTenantPermission('bots:publish'),
  validate({ params: botIdParam, body: noBody }),
  asyncHandler(async (req, res) => {
    res.json({ data: await unpublishBot(req.auth.tenantId, req.params.id) });
  }),
);

router.post(
  '/:id/duplicate',
  requireTenantPermission('bots:edit'),
  validate({ params: botIdParam, body: noBody }),
  asyncHandler(async (req, res) => {
    const copy = await duplicateBot({
      tenantId: req.auth.tenantId,
      userId: req.auth.userId,
      botId: req.params.id,
    });
    res.status(201).json({ data: copy });
  }),
);

router.delete(
  '/:id',
  requireTenantPermission('bots:delete'),
  validate({ params: botIdParam }),
  asyncHandler(async (req, res) => {
    await deleteBot(req.auth.tenantId, req.params.id);
    res.status(204).end();
  }),
);

router.get(
  '/:id/sessions',
  requireTenantPermission('bots:read'),
  validate({ params: botIdParam, query: sessionsQuery }),
  asyncHandler(async (req, res) => {
    const data = await listSessions(req.auth.tenantId, req.params.id, {
      limit: req.query.limit,
      includeTests: req.query.tests,
    });
    res.json({ data });
  }),
);

router.post(
  '/:id/test',
  requireTenantPermission('bots:edit'),
  testChatLimiter,
  validate({ params: botIdParam, body: startTestSchema }),
  asyncHandler(async (req, res) => {
    const session = await startTestSession({
      tenantId: req.auth.tenantId,
      botId: req.params.id,
      userId: req.auth.userId,
      text: req.body.text,
    });
    if (!session) throw new NotFoundError('Bot');
    res.status(201).json({ data: await getTestSession(req.auth.tenantId, req.params.id, session.id) });
  }),
);

router.get(
  '/:id/test/:sessionId',
  requireTenantPermission('bots:edit'),
  validate({ params: sessionIdParam }),
  asyncHandler(async (req, res) => {
    const session = await getTestSession(req.auth.tenantId, req.params.id, req.params.sessionId);
    if (!session) throw new NotFoundError('Test session');
    res.json({ data: session });
  }),
);

router.post(
  '/:id/test/:sessionId',
  requireTenantPermission('bots:edit'),
  testChatLimiter,
  validate({ params: sessionIdParam, body: replyTestSchema }),
  asyncHandler(async (req, res) => {
    const session = await replyToTestSession({
      tenantId: req.auth.tenantId,
      botId: req.params.id,
      sessionId: req.params.sessionId,
      message: req.body,
    });
    if (!session) throw new NotFoundError('Test session');
    res.json({ data: session });
  }),
);

export default router;
