import { Router, raw } from 'express';

import { asyncHandler } from '../lib/async-handler.js';
import { identify, requireTenantUser } from '../middleware/authenticate.middleware.js';
import { requireTenantPermission } from '../middleware/authorize.middleware.js';
import { createLimiter } from '../middleware/rate-limit.middleware.js';
import { validate } from '../middleware/validate.middleware.js';
import {
  agentParam,
  answerParam,
  bulkTextSchema,
  createAnswerSchema,
  createLiveApiSchema,
  importQuery,
  listAnswersQuery,
  liveApiParam,
  testLiveApiSchema,
  updateLiveApiSchema,
  setStatusSchema,
  testQuestionSchema,
  updateAnswerSchema,
} from '../schemas/training.schemas.js';
import {
  createAnswer,
  deleteAnswer,
  exportCsv,
  importFile,
  importText,
  listAnswers,
  setStatus,
  testQuestion,
  updateAnswer,
} from '../services/trained-answer.service.js';
import {
  createLiveApi,
  deleteLiveApi,
  listLiveApis,
  testLiveApi,
  updateLiveApi,
} from '../services/live-api.service.js';

/**
 * Agent training (2026-11-18): `/v1/training/agents/:agentId/…`.
 *
 * Reading is open to every member of the workspace. Changing what the agent
 * says is Editor work (Owners always pass), the same line the knowledge base
 * draws.
 */

const router = Router();
router.use(identify, requireTenantUser);

const importLimiter = createLimiter({ windowMs: 60_000, limit: 10, prefix: 'rl:training-import:' });

const base = '/agents/:agentId/answers';

router.get(
  base,
  requireTenantPermission('answers:read'),
  validate({ params: agentParam, query: listAnswersQuery }),
  asyncHandler(async (req, res) => {
    res.json({ data: await listAnswers(req.auth.tenantId, req.params.agentId, req.query) });
  }),
);

router.post(
  base,
  requireTenantPermission('answers:edit'),
  validate({ params: agentParam, body: createAnswerSchema }),
  asyncHandler(async (req, res) => {
    res
      .status(201)
      .json({ data: await createAnswer(req.auth.tenantId, req.params.agentId, req.body, req.auth.userId) });
  }),
);

/** A CSV a spreadsheet opens, and that Import reads back. */
router.get(
  `${base}/export`,
  requireTenantPermission('answers:read'),
  validate({ params: agentParam }),
  asyncHandler(async (req, res) => {
    const csv = await exportCsv(req.auth.tenantId, req.params.agentId);
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="trained-answers.csv"');
    res.setHeader('Cache-Control', 'private, no-store');
    res.send(csv);
  }),
);

/** Pasted text: Q: / A: blocks, or one `question | answer` per line. Lands as drafts. */
router.post(
  `${base}/bulk`,
  requireTenantPermission('answers:edit'),
  importLimiter,
  validate({ params: agentParam, body: bulkTextSchema }),
  asyncHandler(async (req, res) => {
    res.status(201).json({
      data: await importText(req.auth.tenantId, req.params.agentId, req.body.text, req.auth.userId),
    });
  }),
);

/** A .csv or .xlsx file's bytes. Lands as drafts. */
router.post(
  `${base}/import`,
  requireTenantPermission('answers:edit'),
  importLimiter,
  validate({ params: agentParam, query: importQuery }),
  raw({ type: 'application/octet-stream', limit: '5mb' }),
  asyncHandler(async (req, res) => {
    const buffer = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
    res.status(201).json({
      data: await importFile(
        req.auth.tenantId,
        req.params.agentId,
        { buffer, filename: req.query.filename },
        req.auth.userId,
      ),
    });
  }),
);

router.post(
  `${base}/status`,
  requireTenantPermission('answers:edit'),
  validate({ params: agentParam, body: setStatusSchema }),
  asyncHandler(async (req, res) => {
    res.json({ data: await setStatus(req.auth.tenantId, req.params.agentId, req.body) });
  }),
);

/** Which pair would answer this question — drafts included. Nothing is sent or saved. */
router.post(
  `${base}/test`,
  requireTenantPermission('answers:test'),
  validate({ params: agentParam, body: testQuestionSchema }),
  asyncHandler(async (req, res) => {
    res.json({ data: await testQuestion(req.auth.tenantId, req.params.agentId, req.body.question) });
  }),
);

router.patch(
  `${base}/:id`,
  requireTenantPermission('answers:edit'),
  validate({ params: answerParam, body: updateAnswerSchema }),
  asyncHandler(async (req, res) => {
    res.json({ data: await updateAnswer(req.auth.tenantId, req.params.agentId, req.params.id, req.body) });
  }),
);

router.delete(
  `${base}/:id`,
  requireTenantPermission('answers:delete'),
  validate({ params: answerParam }),
  asyncHandler(async (req, res) => {
    res.json({ data: await deleteAnswer(req.auth.tenantId, req.params.agentId, req.params.id) });
  }),
);

// =============================================================================
//  Live APIs — read-only APIs the agent may call (2026-11-18)
// =============================================================================

/**
 * Configuring one is Developer work (Owners always pass): it holds an API key
 * and decides what the agent can fetch. Reading the list is open — header
 * values are masked.
 */
const liveTestLimiter = createLimiter({ windowMs: 60_000, limit: 20, prefix: 'rl:live-api-test:' });
const live = '/agents/:agentId/live-apis';

router.get(
  live,
  requireTenantPermission('live_apis:read'),
  validate({ params: agentParam }),
  asyncHandler(async (req, res) => {
    res.json({ data: await listLiveApis(req.auth.tenantId, req.params.agentId) });
  }),
);

router.post(
  live,
  requireTenantPermission('live_apis:manage'),
  validate({ params: agentParam, body: createLiveApiSchema }),
  asyncHandler(async (req, res) => {
    res
      .status(201)
      .json({ data: await createLiveApi(req.auth.tenantId, req.params.agentId, req.body, req.auth.userId) });
  }),
);

router.patch(
  `${live}/:id`,
  requireTenantPermission('live_apis:manage'),
  validate({ params: liveApiParam, body: updateLiveApiSchema }),
  asyncHandler(async (req, res) => {
    res.json({ data: await updateLiveApi(req.auth.tenantId, req.params.agentId, req.params.id, req.body) });
  }),
);

router.delete(
  `${live}/:id`,
  requireTenantPermission('live_apis:manage'),
  validate({ params: liveApiParam }),
  asyncHandler(async (req, res) => {
    res.json({ data: await deleteLiveApi(req.auth.tenantId, req.params.agentId, req.params.id) });
  }),
);

/** One real call with values typed on the screen — what the agent would read. */
router.post(
  `${live}/:id/test`,
  requireTenantPermission('live_apis:manage'),
  liveTestLimiter,
  validate({ params: liveApiParam, body: testLiveApiSchema }),
  asyncHandler(async (req, res) => {
    res.json({
      data: await testLiveApi(
        req.auth.tenantId,
        req.params.agentId,
        req.params.id,
        req.body.values,
        req.body.question,
      ),
    });
  }),
);

export default router;
