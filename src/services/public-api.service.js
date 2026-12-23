import { ForbiddenError, NotFoundError, requireId, ValidationError } from '../lib/errors.js';
import { createLogger } from '../lib/logger.js';
import { prisma } from '../lib/prisma.js';
import { API_SCOPES } from './api-key.service.js';
import { resolvePlanForTenant } from './plan.service.js';
import {
  closeConversation,
  getConversation,
  listConversations,
} from './conversation.service.js';
import { addWebsite } from './crawl.service.js';
import { prepareUpload, receiveDirectUpload, removeDataSource } from './upload.service.js';
import { currentUsagePeriod } from './usage-period.service.js';
import { usageThisPeriod } from './usage.service.js';
import { getLimit } from './entitlement.service.js';

const log = createLogger('public-api');

/**
 * The v1 public API (modules 26.01, 26.05).
 *
 * ## This is a contract, not a router
 *
 * The dashboard's endpoints under `/v1/tenant` change whenever a screen
 * changes. This surface cannot: somebody's production integration depends on
 * it, and an SDK pinned to `1.x` has to keep working. So it is deliberately
 * **separate and small** — a handful of endpoints that will not move, rather
 * than a thin wrapper over whatever the dashboard happens to need this month.
 *
 * The freeze is enforced, not promised: `tests/integration/public-api.test.js`
 * asserts the exact shape of every response, so a field that changes name or
 * disappears fails the build rather than somebody's integration.
 *
 * ## What "frozen" actually means
 *
 * Within v1:
 *
 * - a field is never removed, renamed, or given a different type;
 * - a new **optional** field may be added — clients must ignore what they do
 *   not recognise, which every SDK here does;
 * - an enum may gain values, so clients must not exhaustively switch on one;
 * - a new endpoint may be added.
 *
 * Anything else is v2. See `docs/api-versioning.md`.
 *
 * ## Presenters, not models
 *
 * Nothing here returns a Prisma record. Every response goes through a `present`
 * function below, so adding a column to the database cannot leak it into a
 * public response by accident — which is the usual way a "frozen" API stops
 * being frozen.
 */

/**
 * What this key is and what it may do (module 26.01).
 *
 * The first call an SDK makes, and the one to reach for when something is
 * wrong: it answers "is my key valid", "which tenant am I in", "which scopes do
 * I have" and "what is my rate limit" in one round trip, without needing any
 * scope of its own.
 */
export async function describeKey(apiKey) {
  const tenant = await prisma.tenant.findUnique({
    where: { id: apiKey.tenantId },
    select: { id: true, name: true },
  });

  return {
    key: {
      id: apiKey.id,
      name: apiKey.name,
      // LIVE / TEST / PUBLIC_WIDGET. A caller that has muddled its environments
      // finds out here rather than from surprising data.
      type: apiKey.type,
      scopes: apiKey.scopes,
      rateLimitPerMin: apiKey.rateLimitPerMin,
      // Null for a general key. Set means the key can only talk to that agent.
      agentId: apiKey.agentId ?? null,
      expiresAt: iso(apiKey.expiresAt),
      lastUsedAt: iso(apiKey.lastUsedAt),
    },
    tenant: { id: tenant?.id ?? apiKey.tenantId, name: tenant?.name ?? null },
  };
}

/**
 * The agents this key can talk to (scope: `read`).
 *
 * A key bound to one agent sees only that agent. Listing the others would tell
 * a caller about workspaces it cannot reach, which is information without a
 * use.
 */
export async function listPublicAgents(apiKey) {
  const agents = await prisma.agent.findMany({
    where: {
      tenantId: apiKey.tenantId,
      deletedAt: null,
      purpose: 'CHAT',
      ...(apiKey.agentId ? { id: apiKey.agentId } : {}),
    },
    orderBy: [{ isDefault: 'desc' }, { createdAt: 'asc' }],
    select: { id: true, name: true, description: true, isDefault: true, status: true, createdAt: true },
  });

  return agents.map((agent) => ({
    id: agent.id,
    name: agent.name,
    description: agent.description ?? null,
    isDefault: agent.isDefault,
    status: agent.status,
    createdAt: iso(agent.createdAt),
  }));
}

/**
 * Which agent a request is for.
 *
 * A key bound to an agent may not address another one — and says so plainly
 * rather than returning that agent's empty answers. A key with no binding must
 * name an agent, or gets the default.
 *
 * @param {object} apiKey
 * @param {string} [requested]
 */
export async function resolveAgent(apiKey, requested) {
  if (apiKey.agentId) {
    if (requested && requested !== apiKey.agentId) {
      throw new ForbiddenError('This API key is restricted to a different agent.');
    }
    return apiKey.agentId;
  }

  if (requested) {
    const agent = await prisma.agent.findFirst({
      where: { id: requested, tenantId: apiKey.tenantId, deletedAt: null, purpose: 'CHAT' },
      select: { id: true },
    });
    if (!agent) throw new NotFoundError('Agent');
    return agent.id;
  }

  const fallback = await prisma.agent.findFirst({
    where: { tenantId: apiKey.tenantId, deletedAt: null, purpose: 'CHAT' },
    orderBy: [{ isDefault: 'desc' }, { createdAt: 'asc' }],
    select: { id: true },
  });

  if (!fallback) {
    throw new ValidationError(
      [{ path: 'agentId', message: 'This workspace has no agents yet.' }],
      'There is no agent to answer with.',
    );
  }

  return fallback.id;
}

/** One answer, in the shape the SDKs are built around (module 26.01). */
/**
 * The answer a **test** key gets (owner request, 2026-12-07).
 *
 * A test key proves an integration is wired up — the key, the scope, the
 * agent, the request and response shapes — without spending a model call,
 * counting against the plan, or writing a transcript. The reply has exactly the
 * shape of a real one, so code built against a test key works unchanged when
 * the live key goes in.
 */
export async function testModeAnswer(apiKey, agentId) {
  const agent = await prisma.agent.findFirst({
    where: { id: agentId, tenantId: apiKey.tenantId },
    select: { name: true },
  });

  return {
    answer:
      `I am working! Your test key reached "${agent?.name ?? 'your agent'}". ` +
      'This is a test reply — use a live key (sk_live_…) for real answers from your trained data.',
    answered: true,
    reason: 'test_mode',
    conversationId: null,
    messageId: null,
    citations: [],
    model: 'test-mode',
    usage: { inputTokens: 0, outputTokens: 0 },
    testMode: true,
  };
}

/**
 * An answer split for programs (2026-12-10): the explanation on its own and
 * every fenced code block on its own, with its language. `answer` stays the
 * whole text, so nothing built against it changes; a site that wants to show
 * the HTML an agent quoted reads `code[0].content` instead of parsing markdown.
 *
 * @param {string} text
 * @returns {{ description: string, code: Array<{ language: string|null, content: string }> }}
 */
export function splitAnswer(text) {
  const code = [];
  const description = String(text ?? '')
    .replace(/```([\w+#.-]*)[^\n]*\n([\s\S]*?)```/g, (_, language, content) => {
      code.push({ language: language || null, content: content.replace(/\n$/, '') });
      return '';
    })
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return { description, code };
}

export function presentAnswer(result) {
  const { description, code } = splitAnswer(result.answer);
  return {
    // Phase 26 contract plus one additive field: true when a test key answered.
    testMode: Boolean(result.testMode),
    answer: result.answer,
    // Additive (2026-12-10): the answer without its code, and the code alone.
    description,
    code,
    /*
     * `answered: false` is not an error, and must never be one. The agent
     * declining to guess is the product working — a 4xx there would make every
     * SDK throw on a correct refusal.
     */
    answered: result.answered,
    reason: result.reason ?? null,
    conversationId: result.conversationId ?? null,
    messageId: result.messageId ?? null,
    citations: (result.citations ?? []).map(presentCitation),
    usage: {
      inputTokens: result.usage?.inputTokens ?? null,
      outputTokens: result.usage?.outputTokens ?? null,
      model: result.model ?? null,
    },
  };
}

function presentCitation(citation) {
  return {
    marker: citation.marker ?? null,
    label: citation.label ?? null,
    sourceId: citation.dataSourceId ?? citation.sourceId ?? null,
    url: citation.url ?? null,
  };
}

/** Conversations this key's tenant owns (scope: `read`). */
export async function listPublicConversations(apiKey, { agentId, limit }) {
  const conversations = await listConversations(apiKey.tenantId, {
    agentId: apiKey.agentId ?? agentId,
    limit,
  });

  return conversations.map(presentConversation);
}

/** One conversation, with its messages (scope: `read`). */
export async function getPublicConversation(apiKey, conversationId) {
  const conversation = await getConversation(apiKey.tenantId, conversationId);

  /*
   * A key bound to one agent must not read another agent's threads. The tenant
   * scope already stops it reading another *customer's*; this is the second
   * boundary, inside one workspace.
   */
  if (apiKey.agentId && conversation.agentId !== apiKey.agentId) {
    throw new NotFoundError('Conversation');
  }

  return {
    ...presentConversation(conversation),
    messages: (conversation.messages ?? []).map((message) => ({
      id: message.id,
      role: message.role,
      content: message.content,
      citations: (message.citations ?? []).map(presentCitation),
      createdAt: iso(message.createdAt),
    })),
  };
}

/** Close a thread (scope: `chat`). */
export async function closePublicConversation(apiKey, conversationId) {
  // Read first, so a key bound to one agent is refused before anything is
  // written, and so the response can be the whole conversation rather than the
  // four columns `closeConversation` selects for its own purposes.
  await getPublicConversation(apiKey, conversationId);

  await closeConversation(apiKey.tenantId, conversationId);

  const closed = await getConversation(apiKey.tenantId, conversationId);
  return presentConversation(closed);
}

function presentConversation(conversation) {
  return {
    id: conversation.id,
    agentId: conversation.agentId,
    status: conversation.status,
    channel: conversation.channel,
    // The caller's own thread id, if they gave one. This is how an integration
    // finds its conversation again without storing our ids.
    externalId: conversation.externalId ?? null,
    messageCount: conversation.messageCount,
    rating: conversation.rating ?? null,
    startedAt: iso(conversation.startedAt),
    endedAt: iso(conversation.endedAt),
    updatedAt: iso(conversation.updatedAt),
  };
}

// =============================================================================
// Documents (scope: `train`)

/**
 * What this key's tenant has trained on.
 *
 * Reads its own columns rather than borrowing `listDataSources`. That function
 * shapes rows for the dashboard's list screen and is free to change with it —
 * binding a frozen contract to it would mean a screen tweak silently changing
 * a public response, which is exactly what the freeze exists to prevent.
 */
export async function listPublicDocuments(apiKey, { agentId, status, limit }) {
  const effectiveAgentId = apiKey.agentId ?? agentId;

  const sources = await prisma.dataSource.findMany({
    where: {
      tenantId: apiKey.tenantId,
      deletedAt: null,
      ...(effectiveAgentId ? { agentId: effectiveAgentId } : {}),
      ...(status ? { status } : {}),
    },
    orderBy: { createdAt: 'desc' },
    take: limit,
    select: DOCUMENT_COLUMNS,
  });

  return sources.map(presentDocument);
}

/** Exactly the columns `presentDocument` reads, and no others. */
const DOCUMENT_COLUMNS = {
  id: true,
  agentId: true,
  name: true,
  type: true,
  status: true,
  statusMessage: true,
  sourceUrl: true,
  sizeBytes: true,
  chunkCount: true,
  createdAt: true,
  updatedAt: true,
};

/**
 * Add a document by posting its text (module 26.01).
 *
 * Text rather than a file upload, because that is what an API caller actually
 * has: a row from their CMS, a help-centre article, a product description. A
 * multipart upload from a server-side script is the awkward path, and the
 * dashboard already covers files.
 *
 * It goes through `prepareUpload` and `receiveDirectUpload` rather than writing
 * its own row, so it inherits the storage quota, the virus scan, the parser,
 * the chunker and the embedder. A second ingestion path would drift from the
 * first, and the one that drifts is always the one nobody watches.
 */
export async function addPublicDocument(apiKey, { agentId, title, content }) {
  const resolvedAgentId = await resolveAgent(apiKey, agentId);
  const buffer = Buffer.from(content, 'utf8');

  const filename = `${safeName(title)}.md`;

  const prepared = await prepareUpload(apiKey.tenantId, {
    agentId: resolvedAgentId,
    filename,
    sizeBytes: buffer.length,
    mimeType: 'text/markdown',
  });

  /*
   * `dataSourceId`, not `id` (Phase 32). `prepareUpload` has always returned
   * `dataSourceId`; this read `prepared.id`, which is undefined — and Prisma
   * drops an undefined filter rather than rejecting it, so the lookups below
   * matched *any* pending upload in the workspace. One request at a time that
   * was the right row by luck; two at once wrote one document's text over
   * another's and returned the wrong document. Found by the ingestion load
   * test (tests/load/ingestion.load.js).
   */
  await receiveDirectUpload(apiKey.tenantId, prepared.dataSourceId, buffer);

  log.info(
    { tenantId: apiKey.tenantId, agentId: resolvedAgentId, apiKeyId: apiKey.id, bytes: buffer.length },
    'Document added through the API',
  );

  // Re-read rather than merging what those two returned. `completeUpload`
  // answers `{ dataSource, alreadyComplete }` for its own callers, and
  // spreading that produced a response with half its fields missing.
  return presentDocument(await readDocument(apiKey.tenantId, prepared.dataSourceId));
}

async function readDocument(tenantId, id) {
  requireId(id, 'Document');
  const source = await prisma.dataSource.findFirst({
    where: { id, tenantId, deletedAt: null },
    select: DOCUMENT_COLUMNS,
  });

  if (!source) throw new NotFoundError('Document');
  return source;
}

/**
 * Add a website (module 26.01).
 *
 * Separate from a document because it is a genuinely different thing: the crawl
 * runs in the background over minutes, so this returns a queued row rather than
 * an indexed one, and the caller polls or waits for the webhook.
 */
export async function addPublicWebsite(apiKey, { agentId, url, depth, maxPages, refreshInterval }) {
  const resolvedAgentId = await resolveAgent(apiKey, agentId);

  const source = await addWebsite(apiKey.tenantId, {
    agentId: resolvedAgentId,
    url,
    depth,
    maxPages,
    refreshInterval,
  });

  return presentDocument(await readDocument(apiKey.tenantId, source.id));
}

/** Remove a document (scope: `train`). */
export async function removePublicDocument(apiKey, documentId) {
  if (apiKey.agentId) {
    const source = await prisma.dataSource.findFirst({
      where: { id: documentId, tenantId: apiKey.tenantId, deletedAt: null },
      select: { agentId: true },
    });
    if (!source) throw new NotFoundError('Document');
    if (source.agentId !== apiKey.agentId) throw new NotFoundError('Document');
  }

  await removeDataSource(apiKey.tenantId, documentId);
  return { id: documentId, deleted: true };
}

function presentDocument(source) {
  return {
    id: source.id,
    agentId: source.agentId ?? null,
    name: source.name,
    type: source.type,
    status: source.status,
    statusMessage: source.statusMessage ?? null,
    sourceUrl: source.sourceUrl ?? null,
    sizeBytes: source.sizeBytes ?? null,
    chunkCount: source.chunkCount ?? 0,
    createdAt: iso(source.createdAt),
    updatedAt: iso(source.updatedAt),
  };
}

// =============================================================================

/**
 * This month's usage (scope: `reports`).
 *
 * Counted over the workspace's usage month (Phase 48.1): monthly windows from
 * the day the subscription started, the calendar month in UTC without one. It
 * is the window every allowance is checked over and the dashboard shows, so a
 * customer building their own report gets the platform's own figures rather
 * than a second, subtly different set. `periodStart`/`periodEnd` say which.
 */
export async function publicUsage(apiKey) {
  const now = new Date();
  const [counts, plan, period] = await Promise.all([
    usageThisPeriod(apiKey.tenantId, now),
    resolvePlanForTenant(apiKey.tenantId),
    currentUsagePeriod(apiKey.tenantId, now),
  ]);
  const periodStart = period.start;
  const periodEnd = period.end;

  const messages = await getLimit(apiKey.tenantId, 'messages_per_period');
  // `quotaLine` reads 0 as unlimited.
  const included = messages.unlimited ? 0 : Math.max(messages.value, 1);

  return {
    periodStart: iso(periodStart),
    periodEnd: iso(periodEnd),
    // Null when the tenant has no active subscription — which is a real state,
    // not a missing field: an account that has churned has no plan at all.
    plan: plan ? { id: plan.planId, key: plan.planKey, name: plan.planName } : null,
    metrics: {
      messages: quotaLine(counts.MESSAGES ?? 0, included),
      // Every other metric is reported as a plain count. Giving one of them a
      // `limit` of zero would read as "no allowance" rather than "not metered".
      ...Object.fromEntries(
        Object.entries(counts)
          .filter(([metric]) => metric !== 'MESSAGES')
          .map(([metric, used]) => [metric.toLowerCase(), quotaLine(used, 0)]),
      ),
    },
  };
}

/**
 * One usage line.
 *
 * `limit: null` means unmetered, not zero — an SDK drawing a progress bar
 * against zero would be drawing a lie, so the two cases are distinguishable.
 */
function quotaLine(used, limit) {
  const unlimited = !limit || limit <= 0;

  return {
    used,
    limit: unlimited ? null : limit,
    remaining: unlimited ? null : Math.max(0, limit - used),
  };
}

// =============================================================================

/** Dates cross the wire as ISO 8601 strings, never as anything else. */
function iso(value) {
  if (!value) return null;
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

/** A title, made safe to be part of a filename. */
function safeName(title) {
  const cleaned = String(title)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80);

  return cleaned || 'document';
}

export { API_SCOPES };
