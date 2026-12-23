import { PROMPT_GUIDANCE, hintsFor } from '../config/prompt-guidance.js';
import { CORE_RULES, buildSystemPrompt, buildUserPrompt } from '../config/prompts.js';
import { ConflictError, NotFoundError, ValidationError } from '../lib/errors.js';
import { createLogger } from '../lib/logger.js';
import { withMetering } from '../lib/metering.js';
import { prisma } from '../lib/prisma.js';
import { runAsSystem } from '../lib/tenant-scope.js';
import { instructionsFor } from '../config/default-instructions.js';
import { answerQuestion, defaultPromptConfig } from './agent-graph.service.js';
import { recordAudit } from './audit.service.js';
import { TOO_COMMON } from './guardrails.service.js';

const log = createLogger('prompt-config');

/**
 * The persona an agent answers with (modules 19.01, 19.03–19.05).
 *
 * ## Versions are immutable; one pointer says which is live
 *
 * A published version is never edited. Editing produces a **draft**, publishing
 * turns the draft into the next numbered version, and `agent.livePromptConfigId`
 * names the one currently answering.
 *
 * That pointer is the same shape as `agent.embeddingVersion` in Phase 17, for
 * the same reason: changing what is live becomes a single atomic update rather
 * than a sequence that can be interrupted halfway. A tenant is never briefly
 * running no persona, or two.
 *
 * Rollback is therefore not a special operation. It moves the pointer to a
 * version that already exists — which means rolling back is instant, cannot
 * fail partway, and does not rewrite history. Someone asking "what was the
 * agent saying in March?" gets an answer.
 *
 * ## Version 0 is the draft
 *
 * `@@unique([agentId, version])` then enforces "at most one draft per agent" in
 * the database rather than in a service that could be raced. Published versions
 * start at 1.
 *
 * ## What blocks a save, and what merely warns
 *
 * A restriction that would block every answer is refused — it is not a
 * preference, it is a configuration that cannot work, and the customer would
 * discover it as "the agent stopped answering". Everything else is a hint the
 * customer can ignore, because they know their business and this file does not.
 */

/** The version number a draft always has. See above. */
const DRAFT_VERSION = 0;

/** Fields a customer may set. Anything else on the model is ours to manage. */
const EDITABLE = [
  'personaName',
  'tone',
  'systemPrompt',
  'fallbackMessage',
  'restrictedTopics',
  'languages',
  'temperature',
  'maxTokens',
  'topK',
  'scoreThreshold',
];

/**
 * Everything the persona editor needs in one request.
 *
 * @param {string} tenantId
 * @param {string} agentId
 */
export async function getPromptWorkspace(tenantId, agentId) {
  const agent = await requireAgent(tenantId, agentId);

  const [draft, versions, knowledge] = await Promise.all([
    prisma.systemPromptConfig.findFirst({
      where: { tenantId, agentId, version: DRAFT_VERSION },
    }),
    listVersions(tenantId, agentId),
    whatItKnows(tenantId, agentId),
  ]);

  const live = versions.find((version) => version.isLive) ?? null;

  return {
    agent: { id: agent.id, name: agent.name, defaultLanguage: agent.defaultLanguage },
    /*
     * When nothing has ever been published the graph's own default is returned,
     * marked as such. The editor then opens pre-filled with exactly what the
     * agent is doing right now, rather than with an empty box next to an agent
     * that is already answering.
     */
    live: live ?? { ...defaultPromptConfig(), systemPrompt: instructionsFor(agent.tenant?.name), isDefault: true },
    // 2026-12-22: offered on the page, ready to use, with the workspace's name in it.
    recommended: instructionsFor(agent.tenant?.name),
    draft: draft ? withHints(draft) : null,
    versions,
    guidance: PROMPT_GUIDANCE,
    coreRules: CORE_RULES,
    knowledge,
  };
}

/**
 * What the agent can answer from (2026-11-18), for the "What it knows" panel:
 * the instructions only shape *how* it answers; this is *what* it answers with.
 */
async function whatItKnows(tenantId, agentId) {
  const [sources, chunks, answers, liveApis, database] = await Promise.all([
    prisma.dataSource.groupBy({
      by: ['status'],
      where: { tenantId, agentId, deletedAt: null },
      _count: { _all: true },
    }),
    prisma.knowledgeChunk.count({ where: { tenantId, agentId } }),
    prisma.trainedAnswer.groupBy({ by: ['status'], where: { tenantId, agentId }, _count: { _all: true } }),
    prisma.liveApi.groupBy({
      by: ['enabled'],
      where: { tenantId, agentId, deletedAt: null },
      _count: { _all: true },
    }),
    prisma.integration.count({ where: { tenantId, type: 'DATABASE', status: 'CONNECTED', deletedAt: null } }),
  ]);
  const count = (rows, test) => rows.filter(test).reduce((sum, row) => sum + row._count._all, 0);
  return {
    documents: {
      ready: count(sources, (row) => row.status === 'INDEXED'),
      processing: count(sources, (row) => !['INDEXED', 'FAILED', 'ARCHIVED'].includes(row.status)),
      failed: count(sources, (row) => row.status === 'FAILED'),
      chunks,
    },
    trainedAnswers: {
      published: count(answers, (row) => row.status === 'PUBLISHED'),
      drafts: count(answers, (row) => row.status === 'DRAFT'),
    },
    liveApis: {
      enabled: count(liveApis, (row) => row.enabled),
      total: count(liveApis, () => true),
    },
    databaseConnected: database > 0,
  };
}

/**
 * The version history, newest first.
 *
 * @param {string} tenantId
 * @param {string} agentId
 */
export async function listVersions(tenantId, agentId) {
  const agent = await requireAgent(tenantId, agentId);

  const configs = await prisma.systemPromptConfig.findMany({
    where: { tenantId, agentId, version: { gt: DRAFT_VERSION } },
    orderBy: { version: 'desc' },
    include: { author: { select: { id: true, firstName: true, lastName: true, email: true } } },
  });

  return configs.map((config) => ({ ...config, isLive: config.id === agent.livePromptConfigId }));
}

/**
 * Create or update the draft.
 *
 * There is only ever one, so this is deliberately not a create/update pair —
 * two editors in the same workspace should be editing the same draft and
 * seeing each other's work, not silently forking it.
 *
 * @param {string} tenantId
 * @param {string} agentId
 * @param {object} input
 * @param {string} [actorId]
 */
export async function saveDraft(tenantId, agentId, input, actorId) {
  await requireAgent(tenantId, agentId);

  const data = sanitise(input);

  const existing = await prisma.systemPromptConfig.findFirst({
    where: { tenantId, agentId, version: DRAFT_VERSION },
  });

  /*
   * A new draft starts from what is **live**, not from the platform default.
   *
   * The customer is editing the persona their agent is using right now; opening
   * the editor and changing one field must not silently revert the other nine
   * to defaults they never chose.
   */
  const base = existing ?? (await loadLive(tenantId, agentId));

  /*
   * Validation runs against the merged document, not against the patch.
   *
   * The editor sends single fields as somebody types, so a patch of
   * `{ personaName }` has no prompt in it — checking the patch alone would
   * reject every partial save with "a persona needs a prompt", which is both
   * wrong and impossible to work around.
   */
  const merged = { ...baseFrom(base), ...data };
  assertUsable(merged);

  const draft = await runAsSystem('save a prompt draft', () =>
    existing
      ? prisma.systemPromptConfig.update({ where: { id: existing.id }, data })
      : prisma.systemPromptConfig.create({
          data: {
            ...merged,
            tenantId,
            agentId,
            version: DRAFT_VERSION,
            isPublished: false,
            createdById: actorId ?? null,
          },
        }),
  );

  return withHints(draft);
}

/** Throw the draft away and go back to what is live. */
export async function discardDraft(tenantId, agentId) {
  await requireAgent(tenantId, agentId);

  const { count } = await runAsSystem('discard a prompt draft', () =>
    prisma.systemPromptConfig.deleteMany({ where: { tenantId, agentId, version: DRAFT_VERSION } }),
  );

  if (count === 0) throw new NotFoundError('Draft');
  return { discarded: true };
}

/**
 * Publish the draft as the next version, and make it live.
 *
 * The numbering and the pointer move in one transaction. Half of this applied
 * would be an agent pointing at a version that does not exist — which is not a
 * degraded state, it is an agent that cannot answer.
 *
 * @param {string} tenantId
 * @param {string} agentId
 * @param {object} actor
 */
export async function publishDraft(tenantId, agentId, actor) {
  const agent = await requireAgent(tenantId, agentId);

  const draft = await prisma.systemPromptConfig.findFirst({
    where: { tenantId, agentId, version: DRAFT_VERSION },
  });
  if (!draft) throw new NotFoundError('Draft');

  assertUsable(draft);

  const previousVersion = await liveVersion(tenantId, agent);

  const published = await runAsSystem('publish a prompt config', () =>
    prisma.$transaction(async (tx) => {
      const latest = await tx.systemPromptConfig.aggregate({
        where: { agentId },
        _max: { version: true },
      });

      const version = (latest._max.version ?? 0) + 1;

      /*
       * The draft's *content* is copied into a new row and the draft is then
       * deleted, rather than the draft being renumbered in place.
       *
       * Renumbering would carry the draft's id — and its `createdById`, which
       * is whoever started the draft, not whoever published it. Publishing is
       * the act that matters here: it is the one that changes what customers
       * see, and it is the one the audit trail has to attribute correctly.
       */
      const created = await tx.systemPromptConfig.create({
        data: {
          ...baseFrom(draft),
          tenantId,
          agentId,
          version,
          isPublished: true,
          createdById: actor?.userId ?? null,
        },
      });

      await tx.systemPromptConfig.delete({ where: { id: draft.id } });

      await tx.agent.update({
        where: { id: agentId },
        data: { livePromptConfigId: created.id },
      });

      return created;
    }),
  );

  await recordAudit({
    action: 'prompt.published',
    entityType: 'SystemPromptConfig',
    entityId: published.id,
    tenantId,
    after: { version: published.version, personaName: published.personaName },
    actor,
  });

  log.info({ tenantId, agentId, version: published.version }, 'Published a prompt config');

  return { ...published, isLive: true, previousVersion };
}

/**
 * Make an already-published version live again (module 19.03).
 *
 * A pointer move, not a rewrite. History is append-only, so "what was it saying
 * in March" stays answerable — and a rollback that fails partway is impossible.
 *
 * @param {string} tenantId
 * @param {string} agentId
 * @param {number} version
 * @param {object} actor
 */
export async function rollbackTo(tenantId, agentId, version, actor) {
  const agent = await requireAgent(tenantId, agentId);

  const target = await prisma.systemPromptConfig.findFirst({
    where: { tenantId, agentId, version, isPublished: true },
  });
  if (!target) throw new NotFoundError(`Version ${version}`);

  if (target.id === agent.livePromptConfigId) {
    throw new ConflictError(`Version ${version} is already live.`);
  }

  await runAsSystem('roll back a prompt config', () =>
    prisma.agent.update({ where: { id: agentId }, data: { livePromptConfigId: target.id } }),
  );

  await recordAudit({
    action: 'prompt.rolled_back',
    entityType: 'SystemPromptConfig',
    entityId: target.id,
    tenantId,
    before: { version: await liveVersion(tenantId, agent) },
    after: { version: target.version },
    actor,
  });

  log.warn({ tenantId, agentId, to: version }, 'Rolled a prompt config back');

  return { ...target, isLive: true };
}

/**
 * Try a configuration against a real question before publishing it (19.04).
 *
 * Runs the whole Phase 18 graph — real retrieval over the customer's real
 * documents, real guardrails, real citations — with the draft in place of the
 * live config, and persists nothing. A preview that used a different code path
 * would be a demo, and the first thing a customer would discover after
 * publishing is that it lied to them.
 *
 * The rendered prompt is returned whether or not the model was called, because
 * seeing what the agent is actually told is half of understanding why it
 * answered as it did.
 *
 * @param {object} params
 * @param {string} params.tenantId
 * @param {string} params.agentId
 * @param {string} params.question
 * @param {object} [params.config]   an unsaved draft; defaults to the stored draft, then live
 * @param {boolean} [params.run]     false renders the prompt without calling a model
 */
export async function previewPrompt({ tenantId, agentId, question, config, run = true }) {
  const agent = await requireAgent(tenantId, agentId);

  const resolved = config
    ? { ...baseFrom(defaultPromptConfig()), ...sanitise(config) }
    : ((await prisma.systemPromptConfig.findFirst({
        where: { tenantId, agentId, version: DRAFT_VERSION },
      })) ?? (await loadLive(tenantId, agentId)));

  assertUsable(resolved);

  const systemPrompt = buildSystemPrompt({
    config: { ...resolved, companyName: agent.tenant?.name },
    restrictedTopics: resolved.restrictedTopics ?? [],
  });

  if (!run) {
    return {
      config: resolved,
      hints: hintsFor(resolved),
      rendered: { system: systemPrompt, user: buildUserPrompt({ question, passages: [] }) },
      answer: null,
    };
  }

  // The customer testing a draft persona: the agent's chat usage, from the playground.
  const result = await withMetering({ agentId, feature: 'CHAT', channel: 'playground' }, () =>
    answerQuestion({
      tenantId,
      agentId,
      question,
      config: { ...resolved, companyName: agent.tenant?.name },
    }),
  );

  return {
    config: resolved,
    hints: hintsFor(resolved),
    rendered: { system: systemPrompt, user: result.renderedUserPrompt ?? null },
    answer: {
      text: result.answer,
      answered: result.answered,
      reason: result.reason,
      citations: result.citations,
      trace: result.trace,
      latencyMs: result.latencyMs,
      usage: result.usage,
    },
  };
}

/**
 * The unpublished draft, for the playground's draft mode (module 20.04).
 *
 * Refuses rather than silently answering with the live persona when there is no
 * draft: a playground that says "testing the draft" while using the published
 * one is worse than an error, because the customer publishes on the strength of
 * a test that never ran.
 *
 * @param {string} tenantId
 * @param {string} agentId
 */
export async function draftPersona(tenantId, agentId) {
  await requireAgent(tenantId, agentId);

  const draft = await prisma.systemPromptConfig.findFirst({
    where: { tenantId, agentId, version: DRAFT_VERSION },
  });

  if (!draft) throw new NotFoundError('Draft');
  return draft;
}

/** In-product writing guidance (module 19.07). */
export function promptGuidance() {
  return { sections: PROMPT_GUIDANCE };
}

// =============================================================================
//  Validation
// =============================================================================

/**
 * Refuse a configuration that cannot work (module 19.05).
 *
 * The only rules here are ones where publishing would break the agent in a way
 * the customer would experience as "it stopped answering" rather than as "I
 * configured that". Everything softer is a hint.
 */
export function assertUsable(config) {
  const problems = [];

  if (!String(config.systemPrompt ?? '').trim()) {
    problems.push({ field: 'systemPrompt', message: 'A persona needs a prompt.' });
  }

  for (const raw of config.restrictedTopics ?? []) {
    const topic = String(raw).trim().toLowerCase();

    if (TOO_COMMON.has(topic)) {
      problems.push({
        field: 'restrictedTopics',
        message:
          `“${raw}” is too common to restrict — it appears in almost every answer, so the agent ` +
          'would refuse nearly every question. Use the phrase you actually mean, such as ' +
          '“competitor pricing”.',
      });
      continue;
    }

    /*
     * Two characters is a fragment, not a topic. It is matched on a word
     * boundary so it will not hit inside longer words, but a two-letter word is
     * almost certainly not what the customer meant to block.
     */
    if (topic.length < 3) {
      problems.push({
        field: 'restrictedTopics',
        message: `“${raw}” is too short to be a topic. Write the phrase you want blocked.`,
      });
    }
  }

  /*
   * A restriction that matches the persona itself is self-defeating: every
   * answer would be blocked by a topic the customer wrote into the prompt in
   * the same breath. Worth refusing, because the symptom is silent.
   */
  const prompt = String(config.systemPrompt ?? '').toLowerCase();
  for (const raw of config.restrictedTopics ?? []) {
    const topic = String(raw).trim().toLowerCase();
    if (topic.length >= 3 && prompt.includes(topic)) {
      problems.push({
        field: 'restrictedTopics',
        message:
          `“${raw}” appears in the prompt itself. The agent would be told to talk about it and ` +
          'forbidden from doing so.',
      });
    }
  }

  if (problems.length > 0) {
    throw new ValidationError(problems, 'This configuration would stop the agent answering.');
  }
}

// =============================================================================

async function requireAgent(tenantId, agentId) {
  const agent = await prisma.agent.findFirst({
    where: { id: agentId, tenantId, deletedAt: null },
    select: { id: true, name: true, defaultLanguage: true, livePromptConfigId: true, tenant: { select: { name: true } } },
  });

  if (!agent) throw new NotFoundError('Agent');
  return agent;
}

async function loadLive(tenantId, agentId) {
  const agent = await requireAgent(tenantId, agentId);
  if (!agent.livePromptConfigId) return defaultPromptConfig();

  const live = await prisma.systemPromptConfig.findFirst({
    where: { id: agent.livePromptConfigId, tenantId },
  });

  return live ?? defaultPromptConfig();
}

/** Keep only the fields a customer owns. */
function sanitise(input) {
  const out = {};
  for (const field of EDITABLE) {
    if (input[field] !== undefined) out[field] = input[field];
  }
  return out;
}

/** The content of a config, without its identity. */
function baseFrom(config) {
  const out = {};
  for (const field of EDITABLE) out[field] = config[field];
  // `null` is a legal value for the two optional strings; the rest have
  // defaults on the model that must not be overwritten with undefined.
  out.tone = config.tone ?? null;
  out.personaName = config.personaName ?? 'Assistant';
  return out;
}

/** The version number currently live, or null when nothing is. */
async function liveVersion(tenantId, agent) {
  if (!agent.livePromptConfigId) return null;

  const live = await prisma.systemPromptConfig.findFirst({
    where: { id: agent.livePromptConfigId, tenantId },
    select: { version: true },
  });

  return live?.version ?? null;
}

function withHints(draft) {
  return { ...draft, hints: hintsFor(draft) };
}
