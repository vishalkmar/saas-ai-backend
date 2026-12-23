import express, { Router } from 'express';
import { z } from 'zod';

import { env } from '../config/env.js';
import { uploadCatalog } from '../config/upload-types.js';
import { asyncHandler } from '../lib/async-handler.js';
import { NotFoundError, ValidationError } from '../lib/errors.js';
import { synthesise } from '../lib/media/tts.js';
import { prisma } from '../lib/prisma.js';
import { identify, requireTenantUser } from '../middleware/authenticate.middleware.js';
import {
  blockDuringImpersonation,
  requireTenantPermission,
  tenantAccessOf,
} from '../middleware/authorize.middleware.js';
import { tenantCatalogue } from '../services/tenant-access.service.js';
import {
  createTenantRole,
  deleteTenantRole,
  getMemberAccess,
  getTenantRole,
  listTenantRoles,
  setMemberPermissions,
  updateTenantRole,
} from '../services/tenant-role.service.js';
import { chatLimiter, createLimiter } from '../middleware/rate-limit.middleware.js';
import { noBody, validate } from '../middleware/validate.middleware.js';
import { configureWidgetSchema } from '../schemas/widget.schemas.js';
import { openEventStream, sendStreamError } from '../lib/sse.js';
import {
  connectIntegrationSchema,
  emailSettingsSchema,
  integrationIdParam,
  messageIdParam as draftIdParam,
  queryLogQuerySchema,
  sendDraftSchema,
  shareTablesSchema,
  templateSendSchema,
  testSendSchema,
  tryQuestionSchema,
} from '../schemas/integration.schemas.js';
import {
  callIdParam,
  consentSchema,
  openCallSchema,
  speakSchema,
  utteranceQuerySchema,
} from '../schemas/voice.schemas.js';
import {
  chatSchema,
  conversationRatingSchema,
  messageFeedbackSchema,
  messageIdParam,
} from '../schemas/chat.schemas.js';
import {
  changeRoleSchema,
  roleIdParam,
  tenantRoleSchema,
  updateTenantRoleSchema,
  inviteMemberSchema,
  memberIdParam,
  memberPermissionsSchema,
  overviewQuerySchema,
  searchQuerySchema,
  updateBrandingSchema,
  updateProfileSchema,
} from '../schemas/tenant-workspace.schemas.js';
import {
  dataSourceIdParam,
  jobIdParam,
  listJobsQuerySchema,
  listSourcesQuerySchema,
  crawlSiteSchema,
  htmlSnippetSchema,
  prepareUploadSchema,
  agentIdParam,
  askSchema,
  conversationIdParam,
  listConversationsQuerySchema,
  refreshScheduleSchema,
  retrieveSchema,
  reviseTranscriptSchema,
} from '../schemas/upload.schemas.js';
import {
  agentIdParam as promptAgentIdParam,
  previewSchema,
  saveDraftSchema,
  versionParam,
} from '../schemas/prompt.schemas.js';
import { addHtmlSnippet, addWebsite, recrawlNow, setRefreshInterval } from '../services/crawl.service.js';
import {
  ingestionSummary,
  listIngestionJobs,
  queueIngestion,
  retryIngestion,
} from '../services/ingestion.service.js';
import { agentCapability } from '../services/agent-graph.service.js';
import {
  ask,
  askStream,
  closeConversation,
  getConversation,
  listConversations,
  rateConversation,
  rateMessage,
} from '../services/conversation.service.js';
import { indexStatus, reembedAgent } from '../services/embedding.service.js';
import { getParsedDocument, listChunks, reviseTranscript } from '../services/parsing.service.js';
import {
  discardDraft,
  draftPersona,
  getPromptWorkspace,
  listVersions,
  previewPrompt,
  promptGuidance,
  publishDraft,
  rollbackTo,
  saveDraft,
} from '../services/prompt-config.service.js';
import { retrieve } from '../services/retrieval.service.js';
import { telephonyCapability } from '../services/telephony.service.js';
import { configureWidget, disableWidget, widgetSettings } from '../services/widget.service.js';
import {
  connectIntegration,
  checkIntegration,
  findByType,
  disconnectIntegration,
  getIntegration,
  integrationCatalog,
  listIntegrations,
} from '../services/integration.service.js';
import {
  answerFromDatabase,
  databaseStatus,
  listQueryLog,
  readSchema,
  shareTables,
} from '../services/database-connector.service.js';
import {
  emailStatus,
  listDrafts,
  pollMailbox,
  sendDraft,
} from '../services/email-channel.service.js';
import {
  sendApprovedTemplate,
  sendTestMessage,
  whatsappStatus,
} from '../services/whatsapp-channel.service.js';
import {
  closeSession,
  getSession,
  handleUtterance,
  openSession,
  setRecordingConsent,
  voiceCapability,
} from '../services/voice.service.js';
import { getTenantOverview, searchWorkspace } from '../services/tenant-overview.service.js';
import { getTenantUsage } from '../services/usage-monitor.service.js';
import { entitlementsWithUsage } from '../services/entitlement.service.js';
import { usageOverview } from '../services/usage-overview.service.js';
import { apiUsage } from '../services/usage-api.service.js';
import { cancelRequest, listWorkspaceRequests, requestMore } from '../services/quota-request.service.js';
import { alarmPreview, createAlarm, deleteAlarm, listAlarms, updateAlarm } from '../services/alarm.service.js';
import { explorerCsv, exploreUsage } from '../services/usage-explorer.service.js';
import { activityCsv, agentUsage, agentsUsage, usageActivity } from '../services/usage-activity.service.js';
import { getLimit } from '../services/entitlement.service.js';
import { largestItems, recentStorageChanges, storageBreakdown, storageGrowth } from '../services/storage-query.service.js';
import {
  changeRole,
  getWorkspace,
  inviteMember,
  listTeam,
  removeMember,
  resendInvite,
  updateBranding,
  updateProfile,
} from '../services/tenant-workspace.service.js';
import {
  completeUpload,
  listDataSources,
  prepareUpload,
  receiveDirectUpload,
  removeDataSource,
  storageUsage,
} from '../services/upload.service.js';

const router = Router();

/** A filename the transcription API can infer a container from. */
function filenameFor(mimeType = '') {
  if (mimeType.includes('webm')) return 'utterance.webm';
  if (mimeType.includes('ogg')) return 'utterance.ogg';
  if (mimeType.includes('mp4') || mimeType.includes('m4a')) return 'utterance.m4a';
  if (mimeType.includes('mpeg') || mimeType.includes('mp3')) return 'utterance.mp3';
  return 'utterance.wav';
}

/** The raw mailbox row, which `pollMailbox` needs the credentials from. */
async function requireOwnMailbox(tenantId) {
  const integration = await prisma.integration.findFirst({
    where: { tenantId, type: 'EMAIL', deletedAt: null },
  });

  if (!integration) throw new NotFoundError('Mailbox');
  return integration;
}

/** 404 unless this agent belongs to this workspace. */
async function requireOwnAgent(tenantId, agentId) {
  const agent = await prisma.agent.findFirst({
    where: { id: agentId, tenantId, deletedAt: null },
    select: { id: true },
  });

  if (!agent) throw new NotFoundError('Agent');
  return agent;
}

/**
 * A customer's own workspace (spec §6, "Tenant — Settings"; Phase 12).
 *
 * `req.auth.tenantId` is the only source of the workspace being acted on. No
 * route here takes a tenant id from the client — one that did would be a route
 * that lets one customer read or edit another.
 *
 * Every route names the permission it needs (Phase 40.5,
 * config/tenant-access.js); `/me` alone is open to every member, because the
 * shell — who you are, which workspace — is what the dashboard is made of.
 * The built-in roles keep what they always had: reading is open to every
 * member, while company details, branding, the team, prompts, integrations
 * and re-indexing are the Owner's.
 */
router.use(identify, requireTenantUser);


// --- the shell (module 12.01) ------------------------------------------------

/** Identity, plan, entitlements and live usage — one request for the shell. */
router.get(
  '/me',
  asyncHandler(async (req, res) => {
    res.json({ data: await getWorkspace(req.auth.tenantId) });
  }),
);

// --- overview (module 12.02) --------------------------------------------------

router.get(
  '/overview',
  requireTenantPermission('workspace:read'),
  validate({ query: overviewQuerySchema }),
  asyncHandler(async (req, res) => {
    res.json({ data: await getTenantOverview(req.auth.tenantId, { days: req.query.days }) });
  }),
);

// --- usage (module 29.06) -----------------------------------------------------

/**
 * Usage against the plan, and overage so far. Open to every member — the
 * spec's role table gives Developers read-only usage, and an Editor running a
 * campaign should be able to see the message allowance it is spending.
 */
router.get(
  '/usage',
  requireTenantPermission('workspace:read'),
  asyncHandler(async (req, res) => {
    res.json({ data: await getTenantUsage(req.auth.tenantId) });
  }),
);

/**
 * Phase 48.4: every limit of the workspace's plan — after staff overrides and
 * add-ons, or the Free limits without a subscription — with what is used
 * against it now. The "My plan" page (48.9) is built on this.
 */
/**
 * Phase 48.10: everything stored — by category, type, agent and person; how it
 * grew; the largest items; what changed lately. `agentId` narrows it to one agent.
 */
router.get(
  '/usage/storage',
  requireTenantPermission('workspace:read'),
  validate({
    query: z
      .object({ agentId: z.string().uuid().optional(), days: z.coerce.number().int().min(7).max(365).default(30) })
      .strict(),
  }),
  asyncHandler(async (req, res) => {
    const { agentId, days } = req.query;
    const tenantId = req.auth.tenantId;
    const [breakdown, growth, largest, recent, limit] = await Promise.all([
      storageBreakdown(tenantId, { agentId }),
      storageGrowth(tenantId, { days, agentId }),
      largestItems(tenantId, { agentId, limit: 25 }),
      recentStorageChanges(tenantId, { limit: 20 }),
      getLimit(tenantId, 'storage_bytes'),
    ]);
    res.set('Cache-Control', 'private, max-age=30');
    res.json({ data: { breakdown, growth, largest, recent, limit: { value: limit.value, unlimited: limit.unlimited, mode: limit.mode } } });
  }),
);

/**
 * Phase 48.11: the usage explorer — one metric, grouped and bucketed, over a
 * range, against the range before it. Inputs are checked against the meter
 * catalogue in the service; the CSV is capped and rate limited.
 */
const exploreQuery = z
  .object({
    metric: z.string().max(40),
    groupBy: z.enum(['none', 'agent', 'feature', 'channel', 'person', 'api_key']).default('none'),
    granularity: z.enum(['hour', 'day', 'month']).optional(),
    from: z.coerce.date().optional(),
    to: z.coerce.date().optional(),
  })
  .strict();
const exploreRange = (query) => {
  const to = query.to ?? new Date();
  const from = query.from ?? new Date(to.getTime() - 30 * 86_400_000);
  return { ...query, from, to };
};
const exportLimiter = createLimiter({
  windowMs: 10 * 60_000,
  limit: 10,
  prefix: 'rl:usage-export:',
  keyGenerator: (req) => `export:${req.auth?.tenantId ?? req.ip}`,
});

router.get(
  '/usage/explore',
  requireTenantPermission('workspace:read'),
  validate({ query: exploreQuery }),
  asyncHandler(async (req, res) => {
    res.set('Cache-Control', 'private, max-age=30');
    res.json({ data: await exploreUsage(req.auth.tenantId, exploreRange(req.query)) });
  }),
);

router.get(
  '/usage/explore.csv',
  requireTenantPermission('workspace:read'),
  exportLimiter,
  validate({ query: exploreQuery }),
  asyncHandler(async (req, res) => {
    const result = await exploreUsage(req.auth.tenantId, exploreRange(req.query));
    res.set('Content-Type', 'text/csv; charset=utf-8');
    res.set('Content-Disposition', `attachment; filename="usage-${result.metric.key.toLowerCase()}-${result.groupBy}.csv"`);
    res.set('Cache-Control', 'no-store');
    res.send(explorerCsv(result));
  }),
);

/** Phase 48.12: every agent's usage this month and what it stores. */
router.get(
  '/usage/agents',
  requireTenantPermission('workspace:read'),
  asyncHandler(async (req, res) => {
    res.set('Cache-Control', 'private, max-age=30');
    res.json({ data: await agentsUsage(req.auth.tenantId) });
  }),
);

router.get(
  '/usage/agents/:id',
  requireTenantPermission('workspace:read'),
  validate({ params: z.object({ id: z.string().uuid() }) }),
  asyncHandler(async (req, res) => {
    res.set('Cache-Control', 'private, max-age=30');
    res.json({ data: await agentUsage(req.auth.tenantId, req.params.id) });
  }),
);

/** Phase 48.12: who used what, where and when — the usage events, by cursor. */
const activityQuery = z
  .object({
    cursor: z.string().max(200).optional(),
    limit: z.coerce.number().int().min(1).max(200).optional(),
    metric: z.string().max(40).optional(),
    feature: z.enum(['CHAT', 'BOT', 'TRAINING', 'CALLING', 'API', 'REPORTS', 'INBOX', 'INTEGRATION', 'SYSTEM']).optional(),
    agentId: z.string().uuid().optional(),
    actorType: z.enum(['MEMBER', 'API_KEY', 'END_USER', 'SYSTEM']).optional(),
    actorId: z.string().uuid().optional(),
    from: z.coerce.date().optional(),
    to: z.coerce.date().optional(),
  })
  .strict();

router.get(
  '/usage/activity',
  requireTenantPermission('workspace:read'),
  validate({ query: activityQuery }),
  asyncHandler(async (req, res) => {
    res.set('Cache-Control', 'no-store');
    res.json(await usageActivity(req.auth.tenantId, req.query));
  }),
);

router.get(
  '/usage/activity.csv',
  requireTenantPermission('workspace:read'),
  exportLimiter,
  validate({ query: activityQuery }),
  asyncHandler(async (req, res) => {
    res.set('Content-Type', 'text/csv; charset=utf-8');
    res.set('Content-Disposition', 'attachment; filename="usage-activity.csv"');
    res.set('Cache-Control', 'no-store');
    res.send(await activityCsv(req.auth.tenantId, req.query));
  }),
);

/** Phase 48.13: API calls this month, and the last 7 days of requests. */
router.get(
  '/usage/api',
  requireTenantPermission('workspace:read'),
  asyncHandler(async (req, res) => {
    res.set('Cache-Control', 'private, max-age=15');
    res.json({ data: await apiUsage(req.auth.tenantId) });
  }),
);

/** Phase 48.14: alarms and budgets. Members read them; billing managers change them. */
const alarmBody = z
  .object({
    name: z.string().trim().min(1).max(80),
    source: z.enum(['metric', 'limit', 'budget']),
    metric: z.string().max(40).optional(),
    limitKey: z.string().max(60).optional(),
    agentId: z.string().uuid().nullable().optional(),
    window: z.enum(['HOUR', 'DAY', 'PERIOD']).optional(),
    comparator: z.enum(['ABOVE', 'BELOW']).optional(),
    threshold: z.coerce.number().min(0).max(1e12),
    enabled: z.boolean().optional(),
  })
  .strict();
const alarmId = z.object({ id: z.string().uuid() });

router.get(
  '/usage/alarms',
  requireTenantPermission('workspace:read'),
  asyncHandler(async (req, res) => {
    res.set('Cache-Control', 'no-store');
    res.json({ data: await listAlarms(req.auth.tenantId) });
  }),
);

router.post(
  '/usage/alarms',
  requireTenantPermission('billing:manage'),
  validate({ body: alarmBody }),
  asyncHandler(async (req, res) => {
    res.status(201).json({ data: await createAlarm(req.auth.tenantId, req.body, { userId: req.auth.userId }) });
  }),
);

router.post(
  '/usage/alarms/preview',
  requireTenantPermission('workspace:read'),
  validate({ body: alarmBody.partial({ name: true }) }),
  asyncHandler(async (req, res) => {
    res.json({ data: await alarmPreview(req.auth.tenantId, req.body) });
  }),
);

router.patch(
  '/usage/alarms/:id',
  requireTenantPermission('billing:manage'),
  validate({ params: alarmId, body: alarmBody.partial() }),
  asyncHandler(async (req, res) => {
    res.json({ data: await updateAlarm(req.auth.tenantId, req.params.id, req.body) });
  }),
);

router.delete(
  '/usage/alarms/:id',
  requireTenantPermission('billing:manage'),
  validate({ params: alarmId }),
  asyncHandler(async (req, res) => {
    await deleteAlarm(req.auth.tenantId, req.params.id);
    res.status(204).end();
  }),
);

/** Phase 48.16: asking for a higher limit. */
router.get(
  '/usage/requests',
  requireTenantPermission('workspace:read'),
  asyncHandler(async (req, res) => {
    res.set('Cache-Control', 'no-store');
    res.json({ data: await listWorkspaceRequests(req.auth.tenantId) });
  }),
);

router.post(
  '/usage/requests',
  requireTenantPermission('billing:manage'),
  validate({
    body: z
      .object({ key: z.string().max(60), requestedValue: z.coerce.number().int().min(1).max(Number.MAX_SAFE_INTEGER), reason: z.string().trim().min(10, 'Say what you need it for').max(1000) })
      .strict(),
  }),
  asyncHandler(async (req, res) => {
    res.status(201).json({ data: await requestMore(req.auth.tenantId, req.body, { userId: req.auth.userId }) });
  }),
);

router.post(
  '/usage/requests/:id/cancel',
  requireTenantPermission('billing:manage'),
  validate({ params: z.object({ id: z.string().uuid() }), body: noBody }),
  asyncHandler(async (req, res) => {
    res.json({ data: await cancelRequest(req.auth.tenantId, req.params.id) });
  }),
);

/** Phase 48.9: the Usage & Billing overview, one request. */
router.get(
  '/usage/overview',
  requireTenantPermission('workspace:read'),
  asyncHandler(async (req, res) => {
    res.set('Cache-Control', 'private, max-age=30');
    res.json({ data: await usageOverview(req.auth.tenantId) });
  }),
);

router.get(
  '/usage/entitlements',
  requireTenantPermission('workspace:read'),
  asyncHandler(async (req, res) => {
    res.set('Cache-Control', 'no-store');
    res.json({ data: await entitlementsWithUsage(req.auth.tenantId) });
  }),
);

// --- search (module 12.08) ----------------------------------------------------

router.get(
  '/search',
  requireTenantPermission('workspace:read'),
  validate({ query: searchQuerySchema }),
  asyncHandler(async (req, res) => {
    res.json({
      data: await searchWorkspace(req.auth.tenantId, req.query.q, { limit: req.query.limit }),
    });
  }),
);

// --- profile and branding (module 12.03) --------------------------------------

router.patch(
  '/profile',
  requireTenantPermission('workspace:update'),
  validate({ body: updateProfileSchema }),
  asyncHandler(async (req, res) => {
    res.json({ data: await updateProfile(req.auth.tenantId, req.body) });
  }),
);

/**
 * Branding is additionally gated on the `custom_branding` plan flag, inside the
 * service. The role check here answers "may this person edit"; the flag answers
 * "does this workspace have the feature" — two different questions that would
 * be wrong to collapse into one.
 */
router.patch(
  '/branding',
  requireTenantPermission('workspace:update'),
  validate({ body: updateBrandingSchema }),
  asyncHandler(async (req, res) => {
    res.json({ data: await updateBranding(req.auth.tenantId, req.body) });
  }),
);

// --- team (module 12.04) ------------------------------------------------------

/** Readable by everyone: knowing who is in the workspace is not privileged. */
router.get(
  '/team',
  requireTenantPermission('team:read'),
  asyncHandler(async (req, res) => {
    res.json(await listTeam(req.auth.tenantId));
  }),
);

router.post(
  '/team',
  requireTenantPermission('team:manage'),
  blockDuringImpersonation,
  validate({ body: inviteMemberSchema }),
  asyncHandler(async (req, res) => {
    // Phase 40.8: the answer may carry a temporary password; never cache it.
    res.set('Cache-Control', 'no-store');
    res.status(201).json({ data: await inviteMember(req.auth.tenantId, req.body, await tenantAccessOf(req)) });
  }),
);

/** Permissions added for, or taken from, one member (Phase 40.8). */
router.put(
  '/team/:id/permissions',
  requireTenantPermission('team:manage'),
  blockDuringImpersonation,
  validate({ params: memberIdParam, body: memberPermissionsSchema }),
  asyncHandler(async (req, res) => {
    res.json({
      data: await setMemberPermissions(req.auth.tenantId, req.params.id, await tenantAccessOf(req), req.body),
    });
  }),
);

/** What one member can do, permission by permission (Phase 40.6). */
router.get(
  '/team/:id/access',
  requireTenantPermission('team:read'),
  validate({ params: memberIdParam }),
  asyncHandler(async (req, res) => {
    res.json({ data: await getMemberAccess(req.auth.tenantId, req.params.id) });
  }),
);

router.patch(
  '/team/:id/role',
  requireTenantPermission('team:manage'),
  blockDuringImpersonation,
  validate({ params: memberIdParam, body: changeRoleSchema }),
  asyncHandler(async (req, res) => {
    res.json({
      data: await changeRole(
        req.auth.tenantId,
        req.params.id,
        req.body.role,
        req.auth.userId,
        await tenantAccessOf(req),
      ),
    });
  }),
);

router.post(
  '/team/:id/resend-invite',
  requireTenantPermission('team:manage'),
  validate({ body: noBody, params: memberIdParam }),
  asyncHandler(async (req, res) => {
    res.json({ data: await resendInvite(req.auth.tenantId, req.params.id) });
  }),
);

router.delete(
  '/team/:id',
  requireTenantPermission('team:manage'),
  blockDuringImpersonation,
  validate({ params: memberIdParam }),
  asyncHandler(async (req, res) => {
    await removeMember(req.auth.tenantId, req.params.id, req.auth.userId, await tenantAccessOf(req));
    res.status(204).end();
  }),
);

// --- roles (Phase 40.6) ---------------------------------------------------------

/**
 * The workspace's roles: the three built-in ones and its own. Readable by
 * anyone who can see the team — "what does Support Lead mean?" is a fair
 * question for the person who holds it.
 */
router.get(
  '/roles',
  requireTenantPermission('team:read'),
  asyncHandler(async (req, res) => {
    res.json({ data: await listTenantRoles(req.auth.tenantId) });
  }),
);

/** Every permission there is, by screen: what the roles editor is built from. */
router.get(
  '/roles/catalogue',
  requireTenantPermission('team:read'),
  asyncHandler(async (req, res) => {
    res.json({ data: tenantCatalogue() });
  }),
);

router.get(
  '/roles/:id',
  requireTenantPermission('team:read'),
  validate({ params: roleIdParam }),
  asyncHandler(async (req, res) => {
    res.json({ data: await getTenantRole(req.auth.tenantId, req.params.id) });
  }),
);

router.post(
  '/roles',
  requireTenantPermission('team:manage'),
  blockDuringImpersonation,
  validate({ body: tenantRoleSchema }),
  asyncHandler(async (req, res) => {
    res
      .status(201)
      .json({ data: await createTenantRole(req.auth.tenantId, await tenantAccessOf(req), req.body) });
  }),
);

router.patch(
  '/roles/:id',
  requireTenantPermission('team:manage'),
  blockDuringImpersonation,
  validate({ params: roleIdParam, body: updateTenantRoleSchema }),
  asyncHandler(async (req, res) => {
    res.json({
      data: await updateTenantRole(req.auth.tenantId, await tenantAccessOf(req), req.params.id, req.body),
    });
  }),
);

router.delete(
  '/roles/:id',
  requireTenantPermission('team:manage'),
  blockDuringImpersonation,
  validate({ params: roleIdParam }),
  asyncHandler(async (req, res) => {
    res.json({ data: await deleteTenantRole(req.auth.tenantId, req.params.id) });
  }),
);

// =============================================================================
//  Uploads and ingestion (Phase 13)
// =============================================================================

/**
 * Uploading is **not** Owner-only.
 *
 * Training the agent is the job an Editor exists to do, and a workspace where
 * only the person who pays the bill can add a document is one where nothing
 * gets trained. Deleting a source is left equally open for the same reason —
 * it is recoverable work, not a business decision, and every removal is
 * audited.
 */

/** What the file picker should accept, and how much room is left. */
router.get(
  '/uploads/config',
  requireTenantPermission('knowledge:read'),
  asyncHandler(async (req, res) => {
    res.json({
      data: {
        types: uploadCatalog(),
        maxUploadMb: env.MAX_UPLOAD_MB,
        storage: await storageUsage(req.auth.tenantId),
      },
    });
  }),
);

/** Step 1: validate, reserve a row, and hand back a signature. */
router.post(
  '/uploads',
  requireTenantPermission('knowledge:add'),
  validate({ body: prepareUploadSchema }),
  asyncHandler(async (req, res) => {
    const data = await prepareUpload(req.auth.tenantId, {
      ...req.body,
      uploadedById: req.auth.userId,
    });
    res.status(201).json({ data });
  }),
);

/**
 * Step 2, development only: the bytes themselves.
 *
 * `express.raw` rather than a multipart parser — there is exactly one file and
 * no other fields, so multipart would add a dependency to parse a boundary
 * around a body we already have. The limit is the platform ceiling; the
 * per-type limit is enforced against the actual length inside the service.
 *
 * Declared before `/uploads/:id/complete` is irrelevant here (different final
 * segment), but `/uploads/config` above must stay ahead of any `/uploads/:id`.
 */
router.post(
  '/uploads/:id/content',
  requireTenantPermission('knowledge:add'),
  validate({ params: dataSourceIdParam }),
  express.raw({ type: '*/*', limit: `${env.MAX_UPLOAD_MB}mb` }),
  asyncHandler(async (req, res) => {
    const data = await receiveDirectUpload(req.auth.tenantId, req.params.id, req.body);
    res.status(201).json({ data });
  }),
);

/** Step 3: confirm with the provider, record the real size, queue it. */
router.post(
  '/uploads/:id/complete',
  requireTenantPermission('knowledge:add'),
  validate({ body: noBody, params: dataSourceIdParam }),
  asyncHandler(async (req, res) => {
    const data = await completeUpload(req.auth.tenantId, req.params.id);
    res.json({ data });
  }),
);

// =============================================================================
//  Persona configuration (Phase 19)
// =============================================================================

/**
 * Reading a persona is open to every member; **changing one is Owner-only**.
 *
 * The persona is what the customer's own customers hear. That is closer to
 * branding and to legal exposure than it is to the training work an Editor does
 * day to day — a restricted topic is often there because saying it is a problem
 * for the business, and removing one should take the person who owns that risk.
 */

/** Writing guidance (module 19.07). Static, so no agent is needed. */
router.get(
  '/prompt/guidance',
  requireTenantPermission('prompt:read'),
  asyncHandler(async (req, res) => {
    res.json({ data: promptGuidance() });
  }),
);

/** Everything the editor opens with: live, draft, history and guidance. */
router.get(
  '/agents/:id/prompt',
  requireTenantPermission('prompt:read'),
  validate({ params: promptAgentIdParam }),
  asyncHandler(async (req, res) => {
    res.json({ data: await getPromptWorkspace(req.auth.tenantId, req.params.id) });
  }),
);

router.get(
  '/agents/:id/prompt/versions',
  requireTenantPermission('prompt:read'),
  validate({ params: promptAgentIdParam }),
  asyncHandler(async (req, res) => {
    res.json({ data: await listVersions(req.auth.tenantId, req.params.id) });
  }),
);

/** Create or update the single draft. */
router.put(
  '/agents/:id/prompt/draft',
  requireTenantPermission('prompt:edit'),
  validate({ params: promptAgentIdParam, body: saveDraftSchema }),
  asyncHandler(async (req, res) => {
    res.json({
      data: await saveDraft(req.auth.tenantId, req.params.id, req.body, req.auth.userId),
    });
  }),
);

router.delete(
  '/agents/:id/prompt/draft',
  requireTenantPermission('prompt:edit'),
  validate({ params: promptAgentIdParam }),
  asyncHandler(async (req, res) => {
    res.json({ data: await discardDraft(req.auth.tenantId, req.params.id) });
  }),
);

/** Make the draft the live persona (module 19.03). */
router.post(
  '/agents/:id/prompt/publish',
  requireTenantPermission('prompt:publish'),
  validate({ body: noBody, params: promptAgentIdParam }),
  asyncHandler(async (req, res) => {
    res.json({ data: await publishDraft(req.auth.tenantId, req.params.id, req.auth) });
  }),
);

/** Point the agent back at a version that already exists (module 19.03). */
router.post(
  '/agents/:id/prompt/versions/:version/rollback',
  requireTenantPermission('prompt:publish'),
  validate({ body: noBody, params: versionParam }),
  asyncHandler(async (req, res) => {
    res.json({
      data: await rollbackTo(req.auth.tenantId, req.params.id, req.params.version, req.auth),
    });
  }),
);

/**
 * Try a configuration against a real question (module 19.04).
 *
 * Not Owner-only, and not a write: an Editor who is training the agent should
 * be able to see how it answers. Nothing is persisted — no conversation, no
 * draft — so the worst this can do is spend one model call.
 */
router.post(
  '/agents/:id/prompt/preview',
  requireTenantPermission('prompt:test'),
  chatLimiter,
  validate({ params: promptAgentIdParam, body: previewSchema }),
  asyncHandler(async (req, res) => {
    res.json({
      data: await previewPrompt({
        tenantId: req.auth.tenantId,
        agentId: req.params.id,
        question: req.body.question,
        config: req.body.config,
        run: req.body.run,
      }),
    });
  }),
);

// =============================================================================
//  Integrations (Phase 22)
// =============================================================================

/**
 * Connecting another system is **Owner-only**.
 *
 * A WhatsApp token can message the customer's own customers as them, and
 * disconnecting one silently stops a channel their business runs on. That is a
 * commercial decision, not the training work an Editor does day to day.
 *
 * Reading the hub is open to everyone: knowing which channels are live, and
 * whether one is broken, is what the hub is *for*.
 */

/** What can be connected, and what each needs. */
router.get(
  '/integrations/catalog',
  requireTenantPermission('integrations:read'),
  asyncHandler(async (req, res) => {
    res.json({ data: integrationCatalog() });
  }),
);

router.get(
  '/integrations',
  requireTenantPermission('integrations:read'),
  asyncHandler(async (req, res) => {
    res.json({ data: await listIntegrations(req.auth.tenantId) });
  }),
);

router.get(
  '/integrations/:id',
  requireTenantPermission('integrations:read'),
  validate({ params: integrationIdParam }),
  asyncHandler(async (req, res) => {
    res.json({ data: await getIntegration(req.auth.tenantId, req.params.id) });
  }),
);

router.post(
  '/integrations',
  requireTenantPermission('integrations:manage'),
  validate({ body: connectIntegrationSchema }),
  asyncHandler(async (req, res) => {
    res.status(201).json({
      data: await connectIntegration({
        tenantId: req.auth.tenantId,
        ...req.body,
        actor: req.auth,
      }),
    });
  }),
);

/** Ask the other end whether it still works (module 22.06). */
router.post(
  '/integrations/:id/check',
  requireTenantPermission('integrations:read'),
  validate({ body: noBody, params: integrationIdParam }),
  asyncHandler(async (req, res) => {
    res.json({ data: await checkIntegration(req.auth.tenantId, req.params.id) });
  }),
);

router.delete(
  '/integrations/:id',
  requireTenantPermission('integrations:manage'),
  validate({ params: integrationIdParam }),
  asyncHandler(async (req, res) => {
    res.json({ data: await disconnectIntegration(req.auth.tenantId, req.params.id, req.auth) });
  }),
);

// --- WhatsApp (module 22.07) --------------------------------------------------

router.get(
  '/whatsapp/status',
  requireTenantPermission('integrations:read'),
  asyncHandler(async (req, res) => {
    res.json({ data: await whatsappStatus(req.auth.tenantId) });
  }),
);

/**
 * A test send, from the setup screen.
 *
 * Refused outside the 24-hour service window with an explanation rather than
 * Meta's error code — this is the moment a customer first meets that rule, and
 * "(#131047)" is not something anybody can act on.
 */
router.post(
  '/whatsapp/test',
  requireTenantPermission('integrations:manage'),
  validate({ body: testSendSchema }),
  asyncHandler(async (req, res) => {
    res.json({ data: await sendTestMessage({ tenantId: req.auth.tenantId, ...req.body }) });
  }),
);

/** Send an approved template — the only way to reach somebody outside it. */
router.post(
  '/whatsapp/template',
  requireTenantPermission('integrations:manage'),
  validate({ body: templateSendSchema }),
  asyncHandler(async (req, res) => {
    res.json({ data: await sendApprovedTemplate({ tenantId: req.auth.tenantId, ...req.body }) });
  }),
);

// --- The website widget (module 25.06) ---------------------------------------

/**
 * Reading the settings is open to every member; changing them is Owner-only.
 *
 * Changing the domain list re-issues the key, which stops the widget working on
 * every site using the old one until somebody re-pastes the snippet. That is a
 * decision about a live customer-facing surface, not a preference.
 */
router.get(
  '/widget',
  requireTenantPermission('integrations:read'),
  asyncHandler(async (req, res) => {
    res.json({ data: await widgetSettings(req.auth.tenantId) });
  }),
);

router.put(
  '/widget',
  requireTenantPermission('integrations:manage'),
  validate({ body: configureWidgetSchema }),
  asyncHandler(async (req, res) => {
    res.json({
      data: await configureWidget({
        tenantId: req.auth.tenantId,
        ...req.body,
        actor: req.auth,
      }),
    });
  }),
);

router.delete(
  '/widget',
  requireTenantPermission('integrations:manage'),
  asyncHandler(async (req, res) => {
    res.json({ data: await disableWidget(req.auth.tenantId) });
  }),
);

// --- The customer's own database (Phase 24) ----------------------------------

router.get(
  '/database/status',
  requireTenantPermission('integrations:read'),
  asyncHandler(async (req, res) => {
    res.json({ data: await databaseStatus(req.auth.tenantId) });
  }),
);

/**
 * Everything the connected account can see (module 24.02).
 *
 * Reading the schema is open to every member: knowing which tables exist is how
 * somebody decides what to share, and it exposes structure rather than data.
 */
router.get(
  '/database/schema',
  requireTenantPermission('integrations:read'),
  asyncHandler(async (req, res) => {
    res.json({ data: await readSchema(req.auth.tenantId) });
  }),
);

/**
 * Choose what the agent may read (module 24.03).
 *
 * Owner-only. This is the control that decides what a language model can reach
 * inside somebody's production database, and it is not a preference.
 */
router.put(
  '/database/tables',
  requireTenantPermission('integrations:manage'),
  validate({ body: shareTablesSchema }),
  asyncHandler(async (req, res) => {
    res.json({ data: await shareTables(req.auth.tenantId, req.body.allowedTables) });
  }),
);

/** What the agent has read, and what was refused (module 24.06). */
router.get(
  '/database/queries',
  requireTenantPermission('integrations:read'),
  validate({ query: queryLogQuerySchema }),
  asyncHandler(async (req, res) => {
    res.json({ data: await listQueryLog(req.auth.tenantId, req.query) });
  }),
);

/**
 * Try a question and see the SQL it produces.
 *
 * The setup screen's equivalent of the persona preview: run the whole thing —
 * generation, the guard, the read-only transaction — and show what happened,
 * including the query. That is the only way a customer can satisfy themselves
 * about what the agent will actually do to their database.
 */
router.post(
  '/database/try',
  requireTenantPermission('integrations:manage'),
  chatLimiter,
  validate({ body: tryQuestionSchema }),
  asyncHandler(async (req, res) => {
    const result = await answerFromDatabase({
      tenantId: req.auth.tenantId,
      question: req.body.question,
    });

    res.json({
      data: result
        ? { ran: true, sql: result.sql, tables: result.tables, rowCount: result.rowCount, rows: result.rows, tookMs: result.tookMs }
        : { ran: false, reason: 'Nothing was run — see the query log for why.' },
    });
  }),
);

// --- Email (module 23.06) -----------------------------------------------------

router.get(
  '/email/status',
  requireTenantPermission('integrations:read'),
  asyncHandler(async (req, res) => {
    res.json({ data: await emailStatus(req.auth.tenantId) });
  }),
);

/**
 * Auto-send, and the rate limits.
 *
 * Owner-only and separate from the credentials: turning `autoSend` on is what
 * lets the agent answer a company's support mail in their name, unsupervised.
 * That should not ride along with a password change.
 */
router.patch(
  '/email/settings',
  requireTenantPermission('integrations:manage'),
  validate({ body: emailSettingsSchema }),
  asyncHandler(async (req, res) => {
    const integration = await findByType(req.auth.tenantId, 'EMAIL');
    if (!integration) throw new NotFoundError('Mailbox');

    res.json({
      data: await connectIntegration({
        tenantId: req.auth.tenantId,
        type: 'EMAIL',
        agentId: integration.agent?.id,
        credentials: {},
        config: req.body,
        actor: req.auth,
      }),
    });
  }),
);

/** Replies waiting for a person to look at them (module 23.03). */
router.get(
  '/email/drafts',
  requireTenantPermission('inbox:read'),
  asyncHandler(async (req, res) => {
    res.json({ data: await listDrafts(req.auth.tenantId) });
  }),
);

/**
 * Approve a draft, optionally after editing it.
 *
 * Not Owner-only: reviewing and sending support replies is exactly the work an
 * Editor exists to do, and each one is a deliberate act on a single message.
 */
router.post(
  '/email/drafts/:id/send',
  requireTenantPermission('inbox:reply'),
  validate({ params: draftIdParam, body: sendDraftSchema }),
  asyncHandler(async (req, res) => {
    res.json({
      data: await sendDraft(req.auth.tenantId, req.params.id, {
        text: req.body.text,
        actor: req.auth,
      }),
    });
  }),
);

/** Read the mailbox now, rather than waiting for the next scheduled poll. */
router.post(
  '/email/poll',
  requireTenantPermission('integrations:manage'),
  validate({ body: noBody }),
  asyncHandler(async (req, res) => {
    const integration = await requireOwnMailbox(req.auth.tenantId);
    res.json({ data: await pollMailbox(integration, { limit: 25 }) });
  }),
);

// =============================================================================
//  Voice (Phase 21)
// =============================================================================

/**
 * Whether this deployment can take calls, and how.
 *
 * Answered before a call is attempted so the UI can say "spoken replies are off
 * on this deployment" rather than presenting a microphone that produces
 * silence.
 */
router.get(
  '/voice/capability',
  requireTenantPermission('playground:use'),
  asyncHandler(async (req, res) => {
    res.json({ data: { ...voiceCapability(), telephony: telephonyCapability() } });
  }),
);

/** Open a call (module 21.01). */
router.post(
  '/voice/calls',
  requireTenantPermission('playground:use'),
  validate({ body: openCallSchema }),
  asyncHandler(async (req, res) => {
    const { agentId, useDraft, record } = req.body;

    res.status(201).json({
      data: await openSession({
        tenantId: req.auth.tenantId,
        agentId,
        channel: 'VOICE',
        config: useDraft ? await draftPersona(req.auth.tenantId, agentId) : undefined,
        record,
      }),
    });
  }),
);

/**
 * One spoken turn (modules 21.02–21.04).
 *
 * The audio is the raw request body. Base64 inside a JSON envelope would
 * inflate every utterance by a third and buffer it twice for nothing.
 *
 * The reply comes back as JSON with the audio base64-encoded *once*, because it
 * arrives alongside the transcript, the citations and the transfer decision —
 * and a client that had to make a second request for the sound would play it
 * after it had already shown the words.
 */
router.post(
  '/voice/calls/:id/utterance',
  requireTenantPermission('playground:use'),
  chatLimiter,
  validate({ params: callIdParam, query: utteranceQuerySchema }),
  express.raw({
    type: '*/*',
    // Generous for two minutes of compressed speech, and far below the upload
    // ceiling — this is one sentence, not a document.
    limit: '10mb',
  }),
  asyncHandler(async (req, res) => {
    if (!req.body?.length) {
      throw new ValidationError([{ field: 'audio', message: 'No audio was sent.' }]);
    }

    const turn = await handleUtterance({
      sessionId: req.params.id,
      tenantId: req.auth.tenantId,
      audio: req.body,
      mimeType: req.query.mimeType,
      filename: filenameFor(req.query.mimeType),
      interim: req.query.interim,
      speak: req.query.speak,
    });

    res.json({
      data: {
        ...turn,
        speech: turn.speech
          ? {
              mimeType: turn.speech.mimeType,
              ttsMs: turn.speech.ttsMs,
              audio: turn.speech.audio.toString('base64'),
            }
          : null,
      },
    });
  }),
);

/** Speak a specific line — the greeting, or the consent announcement. */
router.post(
  '/voice/speak',
  requireTenantPermission('playground:use'),
  chatLimiter,
  validate({ body: speakSchema }),
  asyncHandler(async (req, res) => {
    const capability = voiceCapability();
    if (!capability.speech.available) {
      return res.json({ data: { audio: null, reason: capability.speech.reason } });
    }

    const speech = await synthesise(req.body.text, { voice: req.body.voice });

    return res.json({
      data: {
        audio: speech.audio.toString('base64'),
        mimeType: speech.mimeType,
        voice: speech.voice,
      },
    });
  }),
);

/** The caller's answer to the recording announcement (module 21.05). */
router.post(
  '/voice/calls/:id/consent',
  requireTenantPermission('playground:use'),
  validate({ params: callIdParam, body: consentSchema }),
  asyncHandler(async (req, res) => {
    res.json({ data: setRecordingConsent(req.params.id, req.body.consented, req.auth.tenantId) });
  }),
);

router.get(
  '/voice/calls/:id',
  requireTenantPermission('playground:use'),
  validate({ params: callIdParam }),
  asyncHandler(async (req, res) => {
    res.json({ data: getSession(req.params.id, req.auth.tenantId) });
  }),
);

/** Hang up: store the recording, bill the minutes, close the conversation. */
router.post(
  '/voice/calls/:id/hangup',
  requireTenantPermission('playground:use'),
  validate({ body: noBody, params: callIdParam }),
  asyncHandler(async (req, res) => {
    res.json({ data: await closeSession(req.params.id, { reason: 'hangup', tenantId: req.auth.tenantId }) });
  }),
);

// =============================================================================
//  Chat (Phase 20)
// =============================================================================

/**
 * One turn, streamed (modules 20.01–20.04).
 *
 * A POST rather than the `EventSource` GET the SSE examples all use: the body
 * carries a question of up to 4000 characters and a bearer token, and neither
 * belongs in a URL that will be written to every access log between here and
 * the browser.
 *
 * The response starts before the answer is known, so a failure after the first
 * byte cannot be a 4xx or 5xx — it goes down the stream as an `error` event.
 * That is the only channel left once a 200 has been sent.
 */
router.post(
  '/chat/stream',
  requireTenantPermission('playground:use'),
  chatLimiter,
  validate({ body: chatSchema }),
  asyncHandler(async (req, res) => {
    const { agentId, question, conversationId, useDraft, persist } = req.body;

    /*
     * Both resolved before the stream opens. Once a 200 has gone out there is
     * no status code left to send, so anything that should be a 404 has to be
     * discovered first — otherwise a client asking about an agent that is not
     * theirs gets a successful response carrying an error event.
     */
    await requireOwnAgent(req.auth.tenantId, agentId);
    const config = useDraft ? await draftPersona(req.auth.tenantId, agentId) : undefined;

    const stream = openEventStream(req, res);

    try {
      for await (const event of askStream({
        tenantId: req.auth.tenantId,
        agentId,
        question,
        conversationId,
        config,
        persist,
        channel: 'PLAYGROUND',
        // The client's own disconnection: closing the tab stops the model.
        signal: stream.signal,
      })) {
        // Stop pulling from the generator the moment nobody is listening.
        if (!stream.send(event.type, event)) break;
      }
      stream.close();
    } catch (error) {
      sendStreamError(stream, error);
    }
  }),
);

/** The same turn, without streaming — for callers that just want the answer. */
router.post(
  '/chat',
  requireTenantPermission('playground:use'),
  chatLimiter,
  validate({ body: chatSchema }),
  asyncHandler(async (req, res) => {
    const { agentId, question, conversationId, useDraft, persist } = req.body;

    res.json({
      data: await ask({
        tenantId: req.auth.tenantId,
        agentId,
        question,
        conversationId,
        config: useDraft ? await draftPersona(req.auth.tenantId, agentId) : undefined,
        persist,
        channel: 'PLAYGROUND',
      }),
    });
  }),
);

/** How a reader rates one answer (module 20.07). */
router.post(
  '/messages/:id/feedback',
  requireTenantPermission('playground:use'),
  validate({ params: messageIdParam, body: messageFeedbackSchema }),
  asyncHandler(async (req, res) => {
    res.json({
      data: await rateMessage(req.auth.tenantId, req.params.id, req.body.feedback, req.body.comment),
    });
  }),
);

/** How a reader rates the whole visit (module 20.07). */
router.post(
  '/conversations/:id/rating',
  requireTenantPermission('inbox:update'),
  validate({ params: conversationIdParam, body: conversationRatingSchema }),
  asyncHandler(async (req, res) => {
    res.json({ data: await rateConversation(req.auth.tenantId, req.params.id, req.body) });
  }),
);

/** End a conversation, so its duration is a fact rather than "still open". */
router.post(
  '/conversations/:id/close',
  requireTenantPermission('inbox:update'),
  validate({ body: noBody, params: conversationIdParam }),
  asyncHandler(async (req, res) => {
    res.json({ data: await closeConversation(req.auth.tenantId, req.params.id) });
  }),
);

// --- asking the agent (Phase 18) ----------------------------------------------

/**
 * Ask an agent a question.
 *
 * The playground calls this, and every channel from Phase 20 onwards funnels
 * into the same service — so what a customer tries here is what their end users
 * will get, rather than a demo that behaves differently from the product.
 */
router.post(
  '/ask',
  requireTenantPermission('playground:use'),
  chatLimiter,
  validate({ body: askSchema }),
  asyncHandler(async (req, res) => {
    const { agentId, question, conversationId, persist } = req.body;

    res.json({
      data: await ask({
        tenantId: req.auth.tenantId,
        agentId,
        question,
        conversationId,
        persist,
        channel: 'PLAYGROUND',
        /*
         * No cancellation signal is passed: Express 4 does not expose one
         * (`req.signal` is Express 5). The service applies its own
         * `LLM_REQUEST_BUDGET_MS` deadline, so a closed tab costs at most that
         * — passing an always-undefined signal would only make the wiring look
         * present when it is not.
         */
      }),
    });
  }),
);

/** Whether this deployment can answer at all, and with which models. */
router.get(
  '/ask/status',
  requireTenantPermission('playground:use'),
  asyncHandler(async (req, res) => {
    res.json({ data: agentCapability() });
  }),
);

router.get(
  '/conversations',
  requireTenantPermission('inbox:read'),
  validate({ query: listConversationsQuerySchema }),
  asyncHandler(async (req, res) => {
    res.json({ data: await listConversations(req.auth.tenantId, req.query) });
  }),
);

router.get(
  '/conversations/:id',
  requireTenantPermission('inbox:read'),
  validate({ params: conversationIdParam }),
  asyncHandler(async (req, res) => {
    res.json({ data: await getConversation(req.auth.tenantId, req.params.id) });
  }),
);

// --- retrieval (Phase 17) -----------------------------------------------------

/**
 * Ask the knowledge base a question.
 *
 * This is what Phase 18 will call to build a prompt, and what the playground
 * calls to show a customer what their agent can actually find. Exposing it
 * directly matters: "the agent gave a bad answer" is unanswerable without
 * seeing which passages it was given, and this is that view.
 */
router.post(
  '/retrieve',
  requireTenantPermission('playground:use'),
  chatLimiter,
  validate({ body: retrieveSchema }),
  asyncHandler(async (req, res) => {
    res.json({ data: await retrieve({ tenantId: req.auth.tenantId, ...req.body }) });
  }),
);

/** Which version is live, how much is searchable, and what is still waiting. */
router.get(
  '/agents/:id/index',
  requireTenantPermission('knowledge:read'),
  validate({ params: agentIdParam }),
  asyncHandler(async (req, res) => {
    res.json({ data: await indexStatus(req.auth.tenantId, req.params.id) });
  }),
);

/**
 * Re-embed everything and make the new version live (module 17.04).
 *
 * Owner-only, and rightly so: it costs money per passage, takes as long as the
 * agent is large, and changes what every future answer is grounded in.
 */
router.post(
  '/agents/:id/reindex',
  requireTenantPermission('knowledge:reindex'),
  validate({ body: noBody, params: agentIdParam }),
  asyncHandler(async (req, res) => {
    res.json({ data: await reembedAgent(req.auth.tenantId, req.params.id) });
  }),
);

// --- websites and pasted HTML (Phase 16) --------------------------------------

/**
 * Add a website as a source.
 *
 * Returns as soon as the row exists. A forty-page crawl takes minutes, and a
 * request that waits for it is a request that times out — so it goes through
 * the same queue as an upload, and the customer watches it on the same screen.
 */
router.post(
  '/websites',
  requireTenantPermission('knowledge:add'),
  validate({ body: crawlSiteSchema }),
  asyncHandler(async (req, res) => {
    const dataSource = await addWebsite(req.auth.tenantId, {
      ...req.body,
      uploadedById: req.auth.userId,
    });

    const job = await queueIngestion({
      tenantId: req.auth.tenantId,
      agentId: dataSource.agentId,
      dataSourceId: dataSource.id,
    });

    res.status(201).json({ data: { dataSource, jobId: job.id } });
  }),
);

/** Paste the markup of a page the crawler cannot reach. */
router.post(
  '/html',
  requireTenantPermission('knowledge:add'),
  validate({ body: htmlSnippetSchema }),
  asyncHandler(async (req, res) => {
    const dataSource = await addHtmlSnippet(req.auth.tenantId, {
      ...req.body,
      uploadedById: req.auth.userId,
    });

    const job = await queueIngestion({
      tenantId: req.auth.tenantId,
      agentId: dataSource.agentId,
      dataSourceId: dataSource.id,
    });

    res.status(201).json({ data: { dataSource, jobId: job.id } });
  }),
);

/** Re-crawl now, or change how often it happens on its own. */
router.post(
  '/data-sources/:id/recrawl',
  requireTenantPermission('knowledge:add'),
  validate({ body: noBody, params: dataSourceIdParam }),
  asyncHandler(async (req, res) => {
    res.json({ data: await recrawlNow(req.auth.tenantId, req.params.id) });
  }),
);

router.patch(
  '/data-sources/:id/refresh',
  requireTenantPermission('knowledge:add'),
  validate({ params: dataSourceIdParam, body: refreshScheduleSchema }),
  asyncHandler(async (req, res) => {
    res.json({
      data: await setRefreshInterval(req.auth.tenantId, req.params.id, req.body.refreshInterval),
    });
  }),
);

router.get(
  '/data-sources',
  requireTenantPermission('knowledge:read'),
  validate({ query: listSourcesQuerySchema }),
  asyncHandler(async (req, res) => {
    res.json({
      data: await listDataSources(req.auth.tenantId, req.query),
      storage: await storageUsage(req.auth.tenantId),
    });
  }),
);

/**
 * What the agent actually learned from one document.
 *
 * The only honest answer to "why did it not know that?" is to show the customer
 * the passages their file became. A document that parsed to three lines because
 * it was a scan, or whose table lost its header, is obvious here and invisible
 * everywhere else.
 */
router.get(
  '/data-sources/:id/content',
  requireTenantPermission('knowledge:read'),
  validate({ params: dataSourceIdParam }),
  asyncHandler(async (req, res) => {
    /*
     * 404 for a source that is not this workspace's, like every other route.
     * Both reads below are tenant-filtered, so nothing leaked — but answering
     * 200 with an empty document told a caller nothing, where a 404 is the
     * honest answer (found by the Phase 30 isolation sweep).
     */
    const source = await prisma.dataSource.findFirst({
      where: { id: req.params.id, tenantId: req.auth.tenantId, deletedAt: null },
      select: { id: true },
    });
    if (!source) throw new NotFoundError('Data source');

    const [parsed, chunks] = await Promise.all([
      getParsedDocument(req.auth.tenantId, req.params.id),
      listChunks(req.auth.tenantId, req.params.id),
    ]);

    res.json({
      data: {
        // The blocks are not returned — a large document is megabytes of them,
        // and the chunks below are what retrieval will actually use.
        parsed: parsed ? { title: parsed.title, meta: parsed.meta, warnings: parsed.warnings } : null,
        chunks,
      },
    });
  }),
);

/**
 * Correct a machine-generated transcript (module 15.06).
 *
 * A speech model mishears product names and turns jargon into the nearest
 * common word, and those errors become the passages the agent answers from.
 * The customer is the only person who knows what was actually said.
 *
 * Open to every member for the same reason uploading is: correcting a
 * transcript is the work, not a business decision. Every edit is audited.
 */
router.patch(
  '/data-sources/:id/transcript',
  requireTenantPermission('knowledge:add'),
  validate({ params: dataSourceIdParam, body: reviseTranscriptSchema }),
  asyncHandler(async (req, res) => {
    const data = await reviseTranscript(req.auth.tenantId, req.params.id, req.body.text, req.auth.userId);
    res.json({ data });
  }),
);

router.delete(
  '/data-sources/:id',
  requireTenantPermission('knowledge:delete'),
  validate({ params: dataSourceIdParam }),
  asyncHandler(async (req, res) => {
    await removeDataSource(req.auth.tenantId, req.params.id);
    res.status(204).end();
  }),
);

router.get(
  '/ingestion-jobs',
  requireTenantPermission('knowledge:read'),
  validate({ query: listJobsQuerySchema }),
  asyncHandler(async (req, res) => {
    res.json({
      data: await listIngestionJobs(req.auth.tenantId, req.query),
      summary: await ingestionSummary(req.auth.tenantId),
    });
  }),
);

router.post(
  '/ingestion-jobs/:id/retry',
  requireTenantPermission('knowledge:add'),
  validate({ body: noBody, params: jobIdParam }),
  asyncHandler(async (req, res) => {
    res.json({ data: await retryIngestion(req.auth.tenantId, req.params.id) });
  }),
);

export default router;
