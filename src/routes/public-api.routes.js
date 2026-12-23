import { Router } from 'express';

import { env } from '../config/env.js';
import { asyncHandler } from '../lib/async-handler.js';
import { createLogger } from '../lib/logger.js';
import { buildOpenApiDocument } from '../lib/openapi.js';
import { openEventStream, sendStreamError } from '../lib/sse.js';
import { identify, requireAuth } from '../middleware/authenticate.middleware.js';
import { requireScope } from '../middleware/authorize.middleware.js';
import { apiAllowance, meterApiCall } from '../middleware/api-metering.middleware.js';
import { apiKeyLimiter } from '../middleware/rate-limit.middleware.js';
import { validate } from '../middleware/validate.middleware.js';
import {
  addDocumentSchema,
  addWebsiteSchema,
  askSchema,
  closeConversationSchema,
  idParamSchema,
  listConversationsQuerySchema,
  listDocumentsQuerySchema,
} from '../schemas/public-api.schemas.js';
import { API_SCOPES } from '../services/api-key.service.js';
import { ask, askStream } from '../services/conversation.service.js';
import {
  addPublicDocument,
  addPublicWebsite,
  closePublicConversation,
  describeKey,
  getPublicConversation,
  listPublicAgents,
  listPublicConversations,
  listPublicDocuments,
  presentAnswer,
  testModeAnswer,
  publicUsage,
  removePublicDocument,
  resolveAgent,
} from '../services/public-api.service.js';
import { recordUsage } from '../services/usage.service.js';
import { listRecordsQuerySchema, pushRecordsSchema, removeRecordsSchema } from '../schemas/data-sync.schemas.js';
import { deleteRecords, listRecords, pushSyncFor, upsertRecords } from '../services/data-sync.service.js';

const log = createLogger('public-api');

const router = Router();

/**
 * The v1 public API (modules 26.01, 26.05, 26.06).
 *
 * ## Every route here needs an API key
 *
 * Not a session. A browser session belongs to a person sitting in the
 * dashboard; this surface is for a server talking to another server, and the
 * two have different lifetimes, different revocation stories and different
 * audit trails. `requireScope` rejects a JWT outright rather than quietly
 * accepting it, so nobody builds an integration on a cookie that expires.
 *
 * ## Scopes, not roles
 *
 * A key carries scopes; a person carries a role. The mapping is deliberate and
 * narrow:
 *
 *   chat      ask questions, close threads
 *   read      list agents and read transcripts
 *   train     add and remove documents
 *   reports   read usage
 *   admin     all of the above
 *
 * A key issued for a chat widget cannot delete a customer's documents, however
 * badly the site embedding it is compromised.
 *
 * ## Rate limiting (module 26.06)
 *
 * `apiKeyLimiter` uses each key's own `rateLimitPerMin`, which provisioning
 * sets from the plan. So the limit follows the customer's plan and an upgrade
 * raises it without a deploy — and a noisy key on one plan cannot spend
 * another customer's budget, because the bucket is the key, not the IP.
 */

/**
 * Applied per route, never with `router.use`.
 *
 * This router is mounted at `/` so its paths read as `/v1/chat` rather than
 * `/v1/something/chat` — the URLs are part of the frozen contract and an SDK
 * user should not have to type a namespace that means nothing to them.
 *
 * Router-level middleware would then run on **every** request that reached
 * here, including ones matching nothing, and turn every 404 in the API into a
 * 401. Attaching it to each route instead means an unmatched path falls
 * straight through untouched.
 */
// Phase 48.13: counted, and checked against the month's API calls.
const keyed = [identify, requireAuth, apiKeyLimiter, meterApiCall, apiAllowance];

/**
 * The machine-readable description of this API (modules 27.01, 27.03).
 *
 * Unauthenticated, and deliberately: a developer reads the documentation
 * *before* they have a key, and a spec that needed one would be a spec nobody
 * could use to decide whether to sign up. It describes the shape of the API and
 * discloses nothing about any workspace.
 *
 * The server URL is built from this deployment's own public address rather than
 * hard-coded, so the "try it" console and every generated client point at the
 * host they were fetched from.
 */
let cachedSpec = null;

router.get('/openapi.json', (req, res) => {
  cachedSpec ??= buildOpenApiDocument({ serverUrl: `${env.API_PUBLIC_URL ?? ''}/v1` });

  res.set('Cache-Control', 'public, max-age=300');
  res.json(cachedSpec);
});

/**
 * What this key is (module 26.01).
 *
 * No scope required: it reports only what the caller already holds, and being
 * able to ask "is this key valid, and what can it do" without needing a
 * permission to ask is what makes it useful when something is wrong.
 */
router.get(
  '/me',
  ...keyed,
  asyncHandler(async (req, res) => {
    if (req.auth.kind !== 'api_key') {
      // Same message the scope guard gives, so the failure reads the same
      // whichever endpoint somebody hits it on first.
      return res.status(401).json({
        error: {
          code: 'UNAUTHORIZED',
          message: 'An API key is required for this endpoint.',
          details: null,
          requestId: req.id ?? null,
        },
      });
    }

    return res.json({ data: await describeKey(req.auth.apiKey) });
  }),
);

// =============================================================================
// Chat (scope: chat)

/**
 * Ask a question (module 26.01).
 *
 * The single endpoint most integrations will ever call.
 */
router.post(
  '/chat',
  ...keyed,
  requireScope(API_SCOPES.CHAT),
  validate({ body: askSchema }),
  asyncHandler(async (req, res) => {
    const apiKey = req.auth.apiKey;
    const agentId = await resolveAgent(apiKey, req.body.agentId);

    // A test key gets a fixed reply: no model call, no usage, no transcript.
    if (apiKey.type === 'TEST') {
      res.json({ data: presentAnswer(await testModeAnswer(apiKey, agentId)) });
      return;
    }

    const result = await ask({
      tenantId: apiKey.tenantId,
      agentId,
      question: req.body.question,
      conversationId: req.body.conversationId,
      externalId: req.body.externalId,
      endUser: req.body.endUser,
      apiKeyId: apiKey.id,
      channel: 'API',
    });

    await recordUsage({
      tenantId: apiKey.tenantId,
      agentId,
      conversationId: result.conversationId,
      metric: 'MESSAGES',
      quantity: 1,
      unit: 'messages',
      channel: 'api',
      actorType: 'API_KEY',
      actorId: apiKey.id,
      resourceType: 'conversation',
      resourceId: result.conversationId,
      idempotencyKey: result.messageId ? `message:${result.messageId}` : undefined,
      meta: { channel: 'api', apiKeyId: apiKey.id, answered: result.answered },
    });

    res.json({ data: presentAnswer(result) });
  }),
);

/**
 * The same question, streamed (module 26.01).
 *
 * Server-sent events, because that is what every HTTP client can already read
 * — no websocket, no long-poll, no protocol for an SDK to reimplement three
 * times.
 *
 * The agent is resolved **before** the stream opens. Once a 200 has gone out
 * there is no status code left to send, so a bad agent id has to become a 404
 * here rather than a successful response carrying an error event.
 */
router.post(
  '/chat/stream',
  ...keyed,
  requireScope(API_SCOPES.CHAT),
  validate({ body: askSchema }),
  asyncHandler(async (req, res) => {
    const apiKey = req.auth.apiKey;
    const agentId = await resolveAgent(apiKey, req.body.agentId);

    const stream = openEventStream(req, res);
    let answered = false;
    let streamedConversationId = null;
    let savedMessageId = null;

    // Test key: the same events a live answer produces, from the fixed reply.
    if (apiKey.type === 'TEST') {
      const result = await testModeAnswer(apiKey, agentId);
      stream.send('meta', { type: 'meta', testMode: true });
      stream.send('delta', { type: 'delta', text: result.answer });
      stream.send('done', { type: 'done', result });
      stream.close();
      return;
    }

    try {
      for await (const event of askStream({
        tenantId: apiKey.tenantId,
        agentId,
        question: req.body.question,
        conversationId: req.body.conversationId,
        externalId: req.body.externalId,
        endUser: req.body.endUser,
        apiKeyId: apiKey.id,
        channel: 'API',
        // The caller hanging up stops the model, rather than paying for tokens
        // nobody will read.
        signal: stream.signal,
      })) {
        if (event.type === 'done') answered = true;
        if (event.type === 'conversation') streamedConversationId = event.conversationId;
        if (event.type === 'saved') savedMessageId = event.messageId;
        if (!stream.send(event.type, event)) break;
      }
      stream.close();
    } catch (error) {
      sendStreamError(stream, error);
    }

    /*
     * Metered after the stream, not before. A stream that died halfway
     * produced no answer, and charging for it would be charging for a failure
     * — the same rule `askStream` follows when it decides whether to record
     * the turn at all.
     */
    if (answered) {
      await recordUsage({
        tenantId: apiKey.tenantId,
        agentId,
        metric: 'MESSAGES',
        quantity: 1,
        unit: 'messages',
        channel: 'api',
        actorType: 'API_KEY',
        actorId: apiKey.id,
        resourceType: streamedConversationId ? 'conversation' : undefined,
        resourceId: streamedConversationId ?? undefined,
        conversationId: streamedConversationId ?? undefined,
        idempotencyKey: savedMessageId ? `message:${savedMessageId}` : undefined,
        meta: { channel: 'api', apiKeyId: apiKey.id, streamed: true },
      }).catch((error) => log.error({ err: error }, 'Could not meter a streamed answer'));
    }
  }),
);

// =============================================================================
// Reading (scope: read)

router.get(
  '/agents',
  ...keyed,
  requireScope(API_SCOPES.READ),
  asyncHandler(async (req, res) => {
    res.json({ data: await listPublicAgents(req.auth.apiKey) });
  }),
);

router.get(
  '/conversations',
  ...keyed,
  requireScope(API_SCOPES.READ),
  validate({ query: listConversationsQuerySchema }),
  asyncHandler(async (req, res) => {
    res.json({ data: await listPublicConversations(req.auth.apiKey, req.query) });
  }),
);

router.get(
  '/conversations/:id',
  ...keyed,
  requireScope(API_SCOPES.READ),
  validate({ params: idParamSchema }),
  asyncHandler(async (req, res) => {
    res.json({ data: await getPublicConversation(req.auth.apiKey, req.params.id) });
  }),
);

/**
 * Close a thread (scope: `chat`, not `read`).
 *
 * It writes, so it takes the scope that writes. A reporting key that could end
 * a customer's live conversation would be a surprising kind of read-only.
 */
router.post(
  '/conversations/:id/close',
  ...keyed,
  requireScope(API_SCOPES.CHAT),
  validate({ params: idParamSchema, body: closeConversationSchema }),
  asyncHandler(async (req, res) => {
    res.json({ data: await closePublicConversation(req.auth.apiKey, req.params.id) });
  }),
);

// =============================================================================
// Training (scope: train)

router.get(
  '/documents',
  ...keyed,
  requireScope(API_SCOPES.TRAIN),
  validate({ query: listDocumentsQuerySchema }),
  asyncHandler(async (req, res) => {
    res.json({ data: await listPublicDocuments(req.auth.apiKey, req.query) });
  }),
);

/**
 * Add a document from text.
 *
 * 202, not 201: the row exists but the answer does not yet contain it —
 * parsing, chunking and embedding happen in the pipeline. A 201 would tell a
 * caller their content was ready to be asked about, and the next question
 * would prove it wrong.
 */
router.post(
  '/documents',
  ...keyed,
  requireScope(API_SCOPES.TRAIN),
  validate({ body: addDocumentSchema }),
  asyncHandler(async (req, res) => {
    const data = await addPublicDocument(req.auth.apiKey, req.body);
    res.status(202).json({ data });
  }),
);

/** Add a website. Crawls in the background, so also 202. */
router.post(
  '/documents/website',
  ...keyed,
  requireScope(API_SCOPES.TRAIN),
  validate({ body: addWebsiteSchema }),
  asyncHandler(async (req, res) => {
    const data = await addPublicWebsite(req.auth.apiKey, req.body);
    res.status(202).json({ data });
  }),
);

router.delete(
  '/documents/:id',
  ...keyed,
  requireScope(API_SCOPES.TRAIN),
  validate({ params: idParamSchema }),
  asyncHandler(async (req, res) => {
    res.json({ data: await removePublicDocument(req.auth.apiKey, req.params.id) });
  }),
);

// =============================================================================
// Records: keeping an agent in step with your platform (scope: train, 2026-12-11)
// =============================================================================

/**
 * Add or update records — products, articles, listings, anything — by your own
 * id. Send what changed, whenever it changes. Unchanged content is not
 * re-learned. 202: learning happens in the background, within seconds.
 */
router.put(
  '/knowledge/records',
  ...keyed,
  requireScope(API_SCOPES.TRAIN),
  validate({ body: pushRecordsSchema }),
  asyncHandler(async (req, res) => {
    const agentId = await resolveAgent(req.auth.apiKey, req.body.agentId);
    const sync = await pushSyncFor(req.auth.apiKey.tenantId, agentId);
    const counts = await upsertRecords({ tenantId: req.auth.apiKey.tenantId, agentId, sync, records: req.body.records });
    res.status(202).json({ data: { agentId, ...counts } });
  }),
);

/** Forget records by your id. Their answers stop at once. */
router.delete(
  '/knowledge/records',
  ...keyed,
  requireScope(API_SCOPES.TRAIN),
  validate({ body: removeRecordsSchema }),
  asyncHandler(async (req, res) => {
    const agentId = await resolveAgent(req.auth.apiKey, req.body.agentId);
    const sync = await pushSyncFor(req.auth.apiKey.tenantId, agentId);
    res.json({ data: { agentId, removed: await deleteRecords({ sync, ids: req.body.ids }) } });
  }),
);

router.get(
  '/knowledge/records',
  ...keyed,
  requireScope(API_SCOPES.TRAIN),
  validate({ query: listRecordsQuerySchema }),
  asyncHandler(async (req, res) => {
    const agentId = await resolveAgent(req.auth.apiKey, req.query.agentId);
    res.json({ data: await listRecords(req.auth.apiKey.tenantId, agentId, { query: req.query.q, take: req.query.limit }) });
  }),
);

// =============================================================================
// Reporting (scope: reports)

router.get(
  '/usage',
  ...keyed,
  requireScope(API_SCOPES.REPORTS),
  asyncHandler(async (req, res) => {
    res.json({ data: await publicUsage(req.auth.apiKey) });
  }),
);

export default router;
