import { COMPACT_INSTRUCTIONS, DEFAULT_INSTRUCTIONS } from '../config/default-instructions.js';
import { env } from '../config/env.js';
import { buildRewritePrompt, buildSystemPrompt, buildUserPrompt, REWRITE_SYSTEM } from '../config/prompts.js';
import { NotFoundError } from '../lib/errors.js';
import { chainStartForPlan, complete, completeStream, llmCapability, stripThinking } from '../lib/llm.js';
import { createLogger } from '../lib/logger.js';
import { prisma } from '../lib/prisma.js';
import { runAsSystem } from '../lib/tenant-scope.js';
import { applyGuardrails, checkRestrictedTopics, fallbackFor } from './guardrails.service.js';
import { answerFromDatabase, renderRows } from './database-connector.service.js';
import { resolvePlanForTenant } from './plan.service.js';
import {
  answerTokens,
  citationFor,
  codePassagesFor,
  overviewPassagesFor,
  pagePassagesFor,
  retrieve,
} from './retrieval.service.js';
import { liveDataFor } from './live-api.service.js';
import { findTrainedAnswer } from './trained-answer.service.js';

const log = createLogger('agent');

/**
 * Answering one question (modules 18.01–18.06).
 *
 * ## The graph
 *
 * ```
 *   rewrite ──▶ retrieve ──▶ decide ──┬─▶ generate ──▶ guardrail ──▶ answer
 *  (follow-up)              (enough?) │
 *                                     └─▶ fallback ─────────────────▶ answer
 * ```
 *
 * Written as explicit steps rather than as a graph library. The flow has one
 * branch and five nodes; a framework would add an abstraction over something a
 * reader can follow top to bottom, and every one of these steps needs to be
 * inspectable when somebody asks "why did the agent say that?" — which is the
 * question this whole phase exists to answer.
 *
 * Each step records what it decided in `trace`, and the trace is returned. That
 * is not debugging scaffolding: it is what the playground shows, and what makes
 * a bad answer diagnosable instead of mysterious.
 *
 * ## The decision that matters is "do we have enough to answer"
 *
 * Everything else is plumbing. An agent that answers when it should not is
 * worse than one that says it does not know, because a wrong answer with a
 * citation is one somebody acts on. So the model is *given the chance* to
 * refuse (it returns `NO_ANSWER`), and retrieval returning nothing skips
 * generation entirely rather than asking a model to improvise from an empty
 * context.
 */

/** How many past turns are fed back in. See `loadHistory`. */
const HISTORY_TURNS = 6;

/**
 * @typedef {object} AgentAnswer
 * @property {string} answer
 * @property {Array<object>} citations
 * @property {boolean} answered        false when the fallback was used
 * @property {string} reason           why, when it was not answered
 * @property {object} usage
 * @property {Array<object>} trace
 */

/**
 * @param {object} params
 * @param {string} params.tenantId
 * @param {string} params.agentId
 * @param {string} params.question
 * @param {Array<{ role: string, content: string }>} [params.history]
 * @param {AbortSignal} [params.signal]
 * @returns {Promise<AgentAnswer>}
 */
export async function answerQuestion({
  tenantId,
  agentId,
  question,
  history = [],
  config: override,
  signal,
}) {
  const startedAt = Date.now();
  const trace = [];
  const step = (name, detail) => {
    trace.push({ step: name, at: Date.now() - startedAt, ...detail });
  };

  const agent = await prisma.agent.findFirst({
    where: { id: agentId, tenantId, deletedAt: null },
    select: { id: true, name: true },
  });
  if (!agent) throw new NotFoundError('Agent');

  /*
   * An override is how the persona editor previews an unsaved draft (module
   * 19.04). It runs this graph rather than a parallel "preview" path, because a
   * preview that took a different route would be a demo — and the first thing a
   * customer would discover after publishing is that it had lied to them.
   */
  const config = override ?? (await loadPromptConfig(tenantId, agentId));
  const plan = await resolvePlanForTenant(tenantId);
  const features = plan?.features ?? {};

  /*
   * One deadline for the whole answer, shared by every model call.
   *
   * Without it the failover chain multiplies: four models at a 60s timeout each
   * is four minutes of a customer's user watching a spinner. The budget is what
   * they are actually willing to wait.
   */
  const budget = AbortSignal.timeout(env.LLM_REQUEST_BUDGET_MS);
  const deadline = signal ? AbortSignal.any([signal, budget]) : budget;
  const startAt = chainStartForPlan(features);

  // --- 0. the question itself ------------------------------------------------

  /*
   * A restricted topic in the *question* is caught before anything is spent on
   * it.
   *
   * The same check runs again on the answer (step 6) — that is the one that
   * catches a model wandering into a topic on its own. This one exists because
   * a question that is going to be blocked whatever comes back should not cost
   * a retrieval and a generation first, and because the block is then certain
   * rather than dependent on how the model happened to phrase its refusal.
   */
  const onQuestion = checkRestrictedTopics(question, config.restrictedTopics ?? []);
  if (!onQuestion.allowed) {
    step('guardrail', { blocked: true, on: 'question', topic: onQuestion.topic });

    return finish({
      answer: fallbackFor(config),
      citations: [],
      answered: false,
      reason: 'restricted_topic',
      usage: { model: null, tokensIn: 0, tokensOut: 0 },
      trace,
      startedAt,
    });
  }

  // --- 0b. a question the workspace answered itself ---------------------------

  const trained = await trainedAnswerFor({ tenantId, agentId, question, step });
  if (trained) {
    return finish({ ...trainedResult(trained), trace, startedAt });
  }

  // --- 1. rewrite ------------------------------------------------------------

  const live = await liveStep({ tenantId, agentId, question, history, startAt, signal: deadline, step });
  if (live?.ask) return finish({ ...askResult(live.ask), trace, startedAt });
  if (live?.failure) return finish({ ...liveFailureResult(live.failure), trace, startedAt });
  const searchQuery = live?.passage
    ? question
    : await rewriteForSearch({ question, history, deadline, startAt, step });

  // --- 2. retrieve -----------------------------------------------------------

  const { passages: found, took } = live?.passage
    ? { passages: [], took: 0 }
    : await retrieve({
        tenantId,
        agentId,
        query: searchQuery,
        topK: config.topK,
        minScore: config.scoreThreshold,
        /*
         * Hybrid is a plan feature. A plan without it still searches — by vector
         * alone — rather than not searching, because degrading a paid capability to
         * nothing is not a tier, it is an outage.
         */
        mode: features.hybrid_search ? 'hybrid' : 'vector',
      });

  step('retrieve', {
    ...(live?.passage ? { skipped: 'Live API evidence available; document search skipped' } : {}),
    query: searchQuery,
    mode: features.hybrid_search ? 'hybrid' : 'vector',
    found: found.length,
    bestScore: found[0]?.similarity ?? null,
    tookMs: took,
  });

  // --- 2b. live data from the workspace's own APIs ---------------------------

  const code = await codeStep({ tenantId, agentId, question, found, step });
  const passages = [...(live?.passage ? [live.passage] : []), ...found, ...code];

  // --- 3. decide -------------------------------------------------------------

  if (passages.length === 0) {
    /*
     * The documents have nothing. Before falling back, the customer's own
     * database is asked — this is the third branch module 18.02 described and
     * Phase 24 built.
     *
     * Documents first, deliberately. A question a document answers is answered
     * from text somebody wrote and approved; a question the database answers is
     * answered from a query a model wrote. When both could apply, the written
     * answer is the better one.
     */
    const data = await queryDatabase({ tenantId, agentId, question, step, signal: deadline });

    if (data) {
      return generateFromData({
        tenantId,
        config,
        question,
        history,
        data,
        startAt,
        deadline,
        trace,
        step,
        startedAt,
      });
    }

    /*
     * Nothing anywhere. Generation is skipped entirely rather than asking a
     * model to answer from an empty context — which costs a call and invites
     * exactly the invention the threshold exists to prevent.
     */
    step('decide', { branch: 'fallback', why: 'no passages and no data' });

    return finish({
      answer: fallbackFor(config),
      citations: [],
      answered: false,
      reason: 'no_context',
      usage: { model: null, tokensIn: 0, tokensOut: 0 },
      trace,
      startedAt,
    });
  }

  step('decide', { branch: 'generate', passages: passages.length });

  // --- 4. generate -----------------------------------------------------------

  const { messages, maxTokens } = fitToBudget({
    config,
    restrictedTopics: config.restrictedTopics,
    history,
    question,
    passages,
    wantedTokens: answerTokens(question, config),
  });
  const userPrompt = messages.at(-1).content;

  let completion;
  try {
    completion = await complete({
      messages,
      temperature: config.temperature,
      // The room left in the request: see fitToBudget.
      maxTokens,
      startAt,
      signal: deadline,
    });
  } catch (error) {
    /*
     * Every model failed, or the deadline passed. The customer's own fallback
     * is shown rather than an error: their end user asked a question and
     * deserves a sentence, and "our AI provider is down" is our problem to see
     * in the logs, not theirs to read.
     */
    log.error({ err: error, agentId }, 'Generation failed; using the fallback');
    step('generate', { failed: true, error: error.message });

    return finish({
      answer: fallbackFor(config),
      citations: [],
      answered: false,
      reason: 'generation_failed',
      usage: { model: null, tokensIn: 0, tokensOut: 0 },
      trace,
      startedAt,
    });
  }

  step('generate', {
    model: completion.model,
    tried: completion.tried,
    tokensOut: completion.tokensOut,
    tookMs: completion.latencyMs,
  });

  // --- 5. the model's own refusal --------------------------------------------

  if (isRefusal(completion.text)) {
    /*
     * The passages retrieved, but the model judged they do not answer the
     * question — which is a *better* judgement than a similarity score, because
     * it read them. Honouring it is what stops "we found something vaguely
     * related" becoming "here is an answer".
     */
    step('refusal', { by: 'model' });

    return finish({
      answer: fallbackFor(config),
      citations: [],
      answered: false,
      reason: 'model_declined',
      usage: usageOf(completion),
      trace,
      startedAt,
    });
  }

  // --- 6. guardrails ---------------------------------------------------------

  const guarded = applyGuardrails({ answer: completion.text, question, config });
  if (guarded.blocked) {
    step('guardrail', { blocked: true, topic: guarded.verdict.topic });

    return finish({
      answer: guarded.answer,
      citations: [],
      answered: false,
      reason: 'restricted_topic',
      usage: usageOf(completion),
      trace,
      startedAt,
    });
  }

  step('guardrail', { blocked: false });

  // --- 7. attribution --------------------------------------------------------

  const citations = citationsFrom(guarded.answer, passages);
  step('cite', { cited: citations.length, of: passages.length });

  return finish({
    answer: guarded.answer,
    citations,
    answered: true,
    reason: 'answered',
    usage: usageOf(completion),
    trace,
    startedAt,
    // Only on the answered path: on every other branch no prompt was sent, and
    // returning one would suggest the model saw something it never did.
    renderedUserPrompt: userPrompt,
  });
}

// =============================================================================
//  Steps
// =============================================================================

/**
 * A question asking for code gets the page's source passages as well
 * (2026-12-10). Never fatal: without them the answer is still given from text.
 */
async function codeStep({ tenantId, agentId, question, found, step }) {
  try {
    const code = await codePassagesFor({ tenantId, agentId, question, passages: found });
    if (code.length > 0) step('code', { added: code.length });
    // 2026-12-22: a question about one page gets that page, in order; one
    // about the whole site gets its map and the start of every page.
    const page = await pagePassagesFor({ tenantId, agentId, question, passages: [...found, ...code] });
    if (page.length > 0) step('page', { added: page.length });
    const overview = await overviewPassagesFor({ tenantId, agentId, question, passages: [...found, ...code, ...page] });
    if (overview.length > 0) step('overview', { added: overview.length });
    return [...page, ...code, ...overview];
  } catch (error) {
    log.warn({ err: error, agentId }, 'Could not add code passages');
    return [];
  }
}

/** A selected live lookup must not silently become an answer from stale evidence. */
async function liveStep(params) {
  try {
    return await liveDataFor(params);
  } catch (error) {
    log.warn({ err: error, agentId: params.agentId }, 'Live API step failed');
    params.step('live_api', { failed: true });
    return {
      failure: {
        reason: 'live_api_unavailable',
        answer:
          'The connected data lookup could not be completed. I cannot verify that information right now. Please try again shortly.',
      },
    };
  }
}

function liveFailureResult(failure) {
  return {
    answer: failure.answer,
    reason: failure.reason,
    answered: false,
    citations: [],
    usage: { model: null, tokensIn: 0, tokensOut: 0 },
  };
}

function askResult(text) {
  return {
    answer: text,
    citations: [],
    answered: true,
    reason: 'live_api_needs_input',
    usage: { model: null, tokensIn: 0, tokensOut: 0 },
  };
}

/**
 * A trained answer for this question, if the workspace wrote one (2026-11-18).
 *
 * Before retrieval, and before any model: an answer somebody typed for this
 * exact question is better than anything generated from documents, and it is
 * sent word for word. A failure to look is not a failure to answer — the
 * question simply goes on through the graph as it would without training.
 */
async function trainedAnswerFor({ tenantId, agentId, question, step }) {
  try {
    const match = await findTrainedAnswer(tenantId, agentId, question);
    // Recorded only when it decided something: a trace is read to learn why an
    // answer was given, and "no trained answer" on every turn is noise.
    if (match) {
      step('trained', { matched: true, id: match.entry.id, score: match.score, question: match.matched });
    }
    return match;
  } catch (error) {
    log.warn({ err: error, agentId }, 'Could not check trained answers');
    step('trained', { failed: true });
    return null;
  }
}

function trainedResult(match) {
  return {
    answer: match.entry.answer,
    citations: [],
    answered: true,
    reason: 'trained_answer',
    usage: { model: null, tokensIn: 0, tokensOut: 0 },
  };
}

/**
 * Turn a follow-up into something searchable (module 18.06).
 *
 * "How long does that take?" retrieves nothing: the passages that answer it do
 * not contain the word "that". The rewrite resolves the reference from the
 * conversation, and **only retrieval uses it** — the model still answers the
 * question the person actually asked.
 *
 * A failure here is not a failure of the answer. The original question is used
 * instead, which is what a first turn does anyway.
 */
async function rewriteForSearch({ question, history, deadline, startAt, step }) {
  if (history.length === 0) return question;

  // Only worth a round trip when the question looks like it depends on context.
  if (!looksLikeFollowUp(question)) {
    step('rewrite', { skipped: 'question is self-contained' });
    return question;
  }

  try {
    const { text, model } = await complete({
      messages: [
        { role: 'system', content: REWRITE_SYSTEM },
        { role: 'user', content: buildRewritePrompt(history, question) },
      ],
      temperature: 0,
      maxTokens: 60,
      startAt,
      signal: deadline,
    });

    const rewritten = text.replace(/^["']|["']$/g, '').trim();

    /*
     * A rewrite that is empty or absurdly long is a model that misunderstood
     * the instruction. The original question is safer than a bad query.
     */
    if (!rewritten || rewritten.length > 300) {
      step('rewrite', { skipped: 'model returned an unusable query' });
      return question;
    }

    step('rewrite', { from: question, to: rewritten, model });
    return rewritten;
  } catch (error) {
    step('rewrite', { skipped: 'rewrite failed', error: error.message });
    return question;
  }
}

/**
 * Does this question depend on what came before?
 *
 * Cheap and deliberately loose: a false positive costs one short model call, a
 * false negative costs a retrieval that finds nothing. The asymmetry says be
 * generous.
 */
function looksLikeFollowUp(question) {
  const text = String(question ?? '')
    .trim()
    .toLowerCase();

  // Short questions are nearly always follow-ups: "how much?", "and then?"
  if (text.split(/\s+/).length <= 4) return true;

  return /\b(it|that|this|those|these|they|them|he|she|his|her|there|instead|also|too|same)\b/.test(text);
}

/** Did the model use its refusal token? */
export function isRefusal(text) {
  const trimmed = String(text ?? '').trim();

  /*
   * Matched at the start rather than anywhere, and case-insensitively.
   *
   * A model sometimes writes `NO_ANSWER` followed by an explanation, and
   * sometimes wraps it in punctuation or bold. What it must not do is match an
   * answer that happens to *discuss* the token — which is why this is anchored.
   */
  return /^[*_`\s]*no[_\s]?answer\b/i.test(trimmed);
}

/**
 * Which passages the answer actually used (module 18.04).
 *
 * ## The model's brackets are a claim, not the record
 *
 * Models cite inconsistently — the measured chain produced `[1]`, prose, and
 * nothing, for the same prompt. So the brackets are *parsed* rather than
 * trusted: a `[3]` pointing past the end of the passage list is dropped rather
 * than becoming a citation to a document that was never retrieved.
 *
 * When a model cites nothing at all, every retrieved passage is attributed
 * instead. That is honest — those are the passages the answer was produced
 * from — and it is far better than an answer with no sources at all, which is
 * indistinguishable from one the model invented.
 */
export function citationsFrom(answer, passages) {
  const marks = new Set();

  for (const match of String(answer ?? '').matchAll(/\[(\d{1,2})\]|【(\d{1,2})】|［(\d{1,2})］/g)) {
    const index = Number(match[1] ?? match[2] ?? match[3]) - 1;
    if (index >= 0 && index < passages.length) marks.add(index);
  }

  const used = marks.size > 0 ? [...marks].sort((a, b) => a - b) : passages.map((_, index) => index);

  return used.map((index) => {
    const passage = passages[index];
    return {
      marker: index + 1,
      chunkId: passage.id,
      dataSourceId: passage.source.id,
      sourceName: passage.source.name,
      page: passage.source.page ?? null,
      section: passage.source.section ?? null,
      url: passage.source.url ?? null,
      score: passage.similarity,
      // The same string the model was told to produce and the screen will show,
      // so a citation reads identically wherever it appears.
      label: citationFor(passage),
      // Kept so a customer can see the text an answer came from without a
      // second request — "why did it say that" is one click, not a query.
      excerpt: passage.content.slice(0, 400),
      inferred: marks.size === 0,
    };
  });
}

// =============================================================================

function usageOf(completion) {
  return {
    model: completion.model,
    tokensIn: completion.tokensIn,
    tokensOut: completion.tokensOut,
  };
}

function finish({
  answer,
  citations,
  answered,
  reason,
  usage,
  trace,
  startedAt,
  renderedUserPrompt = null,
  replace = false,
}) {
  return {
    answer,
    citations,
    answered,
    reason,
    usage,
    trace,
    renderedUserPrompt,
    // Streaming only: tells the client to drop what it has already shown.
    // Always false on the non-streaming path, where nothing has been shown.
    replace,
    latencyMs: Date.now() - startedAt,
  };
}

/**
 * The configuration this agent is *currently* answering with.
 *
 * Read through `agent.livePromptConfigId` rather than by finding the highest
 * published version, because those are different questions and Phase 19 makes
 * the difference matter: rolling back moves the pointer without deleting the
 * newer version, so "the latest one" would keep answering after a rollback that
 * the customer watched succeed.
 *
 * The pointer is also what makes publishing and rolling back atomic — the same
 * shape as `agent.embeddingVersion` in Phase 17, for the same reason.
 *
 * @param {string} tenantId
 * @param {string} agentId
 */
export async function loadPromptConfig(tenantId, agentId) {
  const config = await runAsSystem('load a prompt config', async () => {
    const agent = await prisma.agent.findFirst({
      where: { id: agentId, tenantId },
      select: { livePromptConfigId: true, tenant: { select: { name: true } } },
    });

    const stored = agent?.livePromptConfigId
      ? await prisma.systemPromptConfig.findFirst({ where: { id: agent.livePromptConfigId, tenantId, agentId } })
      : null;
    return { stored, companyName: agent?.tenant?.name ?? null };
  });

  // The workspace's name fills `{company}` in the instructions.
  return { ...(config.stored ?? defaultPromptConfig()), companyName: config.companyName };
}

/**
 * Ask the customer's own database, if there is one (module 24.05).
 *
 * Everything about *how* — generating the SQL, refusing it, running it inside a
 * read-only transaction, logging it — lives in `database-connector.service.js`.
 * This is the graph's view: a step that either produces rows or does not.
 *
 * A failure is not an error here. No connection, no shared tables, a question
 * the model declined to turn into SQL, a query the guard refused, a database
 * that timed out — all of them mean the same thing to the graph, which is that
 * there is nothing to answer from.
 */
async function queryDatabase({ tenantId, agentId, question, step, signal }) {
  try {
    const data = await answerFromDatabase({ tenantId, question, agentId, signal });

    step('database', data ? { rows: data.rowCount, tables: data.tables } : { rows: 0 });
    return data && data.rowCount > 0 ? data : null;
  } catch (error) {
    // Already logged and recorded by the connector; the graph carries on to the
    // fallback rather than turning a data question into an error.
    log.warn({ err: error, tenantId }, 'The database branch failed');
    step('database', { failed: true, error: error.message });
    return null;
  }
}

/**
 * Answer from rows rather than from passages.
 *
 * The same persona, the same guardrails and the same refusal token — only the
 * context differs. An agent that behaved differently when the answer came from
 * a database would be one nobody could reason about, and it would be the data
 * path that quietly lost the restrictions.
 *
 * The citation is the query itself: which tables were read, and the SQL. That
 * is the only honest source for a number, and it is what makes "where did that
 * figure come from" answerable.
 */
async function generateFromData({
  config,
  question,
  history,
  data,
  startAt,
  deadline,
  trace,
  step,
  startedAt,
}) {
  step('decide', { branch: 'database', rows: data.rowCount });

  // Rows are not passages, so only the instructions and history give way here.
  const rowsPrompt = `${renderRows(data)}\n\nQUESTION: ${question}`;
  const room = env.LLM_REQUEST_TOKEN_LIMIT - MIN_ANSWER_TOKENS - tokensIn(rowsPrompt);
  const fullSystem = buildSystemPrompt({ config, restrictedTopics: config.restrictedTopics });
  const system =
    tokensIn(fullSystem) > room / 2
      ? buildSystemPrompt({ config: { ...config, systemPrompt: COMPACT_INSTRUCTIONS }, restrictedTopics: config.restrictedTopics })
      : fullSystem;
  const messages = [
    { role: 'system', content: system },
    ...history.slice(-2).map((turn) => ({
      role: turn.role === 'ASSISTANT' ? 'assistant' : 'user',
      content: turn.content,
    })),
    { role: 'user', content: rowsPrompt },
  ];

  let completion;
  try {
    completion = await complete({
      messages,
      temperature: config.temperature,
      maxTokens: Math.max(MIN_ANSWER_TOKENS, Math.min(answerTokens(question, config), env.LLM_REQUEST_TOKEN_LIMIT - tokensIn(system) - tokensIn(rowsPrompt))),
      startAt,
      signal: deadline,
    });
  } catch (error) {
    log.error({ err: error }, 'Generation from data failed');
    step('generate', { failed: true, error: error.message });

    return finish({
      answer: fallbackFor(config),
      citations: [],
      answered: false,
      reason: 'generation_failed',
      usage: { model: null, tokensIn: 0, tokensOut: 0 },
      trace,
      startedAt,
    });
  }

  step('generate', { model: completion.model, tokensOut: completion.tokensOut, from: 'database' });

  if (isRefusal(completion.text)) {
    step('refusal', { by: 'model' });

    return finish({
      answer: fallbackFor(config),
      citations: [],
      answered: false,
      reason: 'model_declined',
      usage: usageOf(completion),
      trace,
      startedAt,
    });
  }

  const guarded = applyGuardrails({ answer: completion.text, question, config });

  if (guarded.blocked) {
    step('guardrail', { blocked: true, topic: guarded.verdict.topic });

    return finish({
      answer: guarded.answer,
      citations: [],
      answered: false,
      reason: 'restricted_topic',
      usage: usageOf(completion),
      trace,
      startedAt,
    });
  }

  step('guardrail', { blocked: false });

  return finish({
    answer: guarded.answer,
    citations: [
      {
        marker: 1,
        kind: 'database',
        label: `your database (${data.tables.join(', ')})`,
        sql: data.sql,
        rowCount: data.rowCount,
        inferred: false,
      },
    ],
    answered: true,
    reason: 'answered_from_data',
    usage: usageOf(completion),
    trace,
    startedAt,
  });
}

/**
 * What an agent answers with before anybody has configured it.
 *
 * A working default rather than an error: an agent that cannot answer until
 * somebody writes a persona is an agent that looks broken on the day it is
 * handed over. The persona editor opens pre-filled with this, so the customer
 * edits what their agent is actually doing rather than an empty box.
 */
export function defaultPromptConfig() {
  return {
    personaName: 'Assistant',
    tone: null,
    // 2026-12-22: the recommended instructions — how to read, join up and
    // structure an answer — until the workspace publishes its own.
    systemPrompt: DEFAULT_INSTRUCTIONS,
    fallbackMessage: "I'm not sure about that yet — let me connect you with the team.",
    restrictedTopics: [],
    languages: ['en'],
    temperature: 0.2,
    maxTokens: 2048,
    topK: env.RAG_TOP_K,
    scoreThreshold: env.RAG_MIN_SCORE,
    isDefault: true,
  };
}

// =============================================================================
//  Fitting a request into what the provider accepts (2026-12-22)
// =============================================================================

/** A conservative token count: HTML, Hindi and numbers cost more than English prose. */
const tokensIn = (text) => Math.ceil(String(text ?? '').length / 3.2);

/** The least room an answer is left, even when the context is long. */
const MIN_ANSWER_TOKENS = 1200;

/**
 * Build the messages for one answer within `LLM_REQUEST_TOKEN_LIMIT`.
 *
 * A provider refuses a request over its limit outright — the customer then sees
 * the fallback message for a question their material answers. So, in order,
 * until it fits: the recommended instructions give way to their distilled form,
 * the least relevant passages are left out (search results from the bottom up,
 * then page overviews, then code, never the first three or live data), and
 * older turns of the conversation are dropped. The answer gets the room left.
 *
 * `passages` is trimmed in place, so citation numbers still match the prompt.
 *
 * @returns {{ messages: Array<object>, maxTokens: number }}
 */
export function fitToBudget({ config, restrictedTopics, history, question, passages, wantedTokens }) {
  const limit = env.LLM_REQUEST_TOKEN_LIMIT;
  const inputLimit = limit - MIN_ANSWER_TOKENS;
  let turns = history.slice(-HISTORY_TURNS);

  const usingRecommended = String(config.systemPrompt ?? '').trim() === DEFAULT_INSTRUCTIONS.trim() ||
    String(config.systemPrompt ?? '').includes('# MISTAKES TO AVOID');
  let system = buildSystemPrompt({ config, restrictedTopics });
  const size = () =>
    tokensIn(system) + tokensIn(buildUserPrompt({ question, passages })) + turns.reduce((sum, turn) => sum + tokensIn(turn.content), 0);

  if (size() > inputLimit && usingRecommended) {
    system = buildSystemPrompt({ config: { ...config, systemPrompt: COMPACT_INSTRUCTIONS }, restrictedTopics });
  }

  // Least useful first: search results from the bottom, then overviews, then code.
  const rank = (passage, index) => {
    const how = passage.matchedBy ?? [];
    if (how.includes('live_api') || index < 3) return Infinity;
    if (how.includes('page')) return 4000 - index;
    if (how.includes('code')) return 3000 - index;
    if (how.includes('overview')) return 2000 - index;
    return 1000 - index;
  };
  const before = passages.length;
  while (size() > inputLimit && passages.length > 3) {
    let worst = -1;
    for (let i = 0; i < passages.length; i += 1) {
      if (worst === -1 || rank(passages[i], i) < rank(passages[worst], worst)) worst = i;
    }
    if (rank(passages[worst], worst) === Infinity) break;
    passages.splice(worst, 1);
  }
  while (size() > inputLimit && turns.length > 0) turns = turns.slice(1);

  // Said to the model, or it reports content as missing that only did not fit.
  const left = before - passages.length;
  const asked = left > 0
    ? `${question}\n\n(Note: ${left} more relevant passages exist but were left out of this request for length. Their content is in the knowledge base: never say it is missing or not captured — answer from what is here, list the rest by name if known, and offer to go into any of them.)`
    : question;

  const messages = [
    { role: 'system', content: system },
    // Prior turns go in as themselves so the model can resolve "it" and "that",
    // and so its own tone stays consistent across a conversation.
    ...turns.map((turn) => ({ role: turn.role === 'ASSISTANT' ? 'assistant' : 'user', content: turn.content })),
    { role: 'user', content: buildUserPrompt({ question: asked, passages }) },
  ];
  const room = limit - size() - tokensIn(asked) + tokensIn(question);
  return { messages, maxTokens: Math.max(MIN_ANSWER_TOKENS, Math.min(wantedTokens, room)) };
}

/** Whether this deployment can answer at all. */
export function agentCapability() {
  return llmCapability();
}

// =============================================================================
//  Streaming (module 20.03)
// =============================================================================

/**
 * How much text is held back before the first token is released.
 *
 * `NO_ANSWER` is nine characters, and models sometimes bold it or lead with
 * whitespace. Twenty-four is comfortably past that, and it is the only text a
 * reader ever waits for — after the probe, tokens flow.
 */
const REFUSAL_PROBE = 24;

/**
 * Answer a question, releasing text as it is produced (module 20.03).
 *
 * ## The problem streaming creates, and how it is solved here
 *
 * Phase 18's guardrails run on the finished answer. Streaming has no finished
 * answer — by the time a restricted word appears, the words before it are
 * already on somebody's screen. The usual fix is to send a "discard that"
 * message and hope the client honours it, which means the restricted text *was*
 * displayed, briefly, to the person it was being kept from. For a restriction
 * that exists because saying the thing is a legal problem, "briefly" is not a
 * defence.
 *
 * So nothing is emitted until it has been checked as part of a longer string:
 *
 * ```
 *   accumulated:  "our margin on that line is th"
 *   checked:      └────────── the whole buffer ──────────┘
 *   emitted:      └──────────────────┘
 *                                     └── held back, as long as the longest
 *                                         topic, so a topic cannot be forming
 *                                         across the edge
 * ```
 *
 * Every character released has already passed the check as part of a buffer
 * that extends beyond it. **Nothing restricted is ever sent**, and there is no
 * retraction event to trust.
 *
 * With no restricted topics the hold-back is zero and text flows immediately. A
 * customer who configures a restriction pays for it in a few characters of
 * latency, which is the right person to charge.
 *
 * ## What it yields
 *
 * `{ type: 'meta' }` once, then `{ type: 'delta', text }` repeatedly, then
 * `{ type: 'done', result }` carrying exactly what `answerQuestion` returns —
 * so code that persists a turn does not care which of the two produced it.
 *
 * @param {object} params  as `answerQuestion`
 */
export async function* answerQuestionStream({
  tenantId,
  agentId,
  question,
  history = [],
  config: override,
  signal,
}) {
  const startedAt = Date.now();
  const trace = [];
  const step = (name, detail) => {
    trace.push({ step: name, at: Date.now() - startedAt, ...detail });
  };

  const agent = await prisma.agent.findFirst({
    where: { id: agentId, tenantId, deletedAt: null },
    select: { id: true, name: true },
  });
  if (!agent) throw new NotFoundError('Agent');

  const config = override ?? (await loadPromptConfig(tenantId, agentId));
  const plan = await resolvePlanForTenant(tenantId);
  const features = plan?.features ?? {};

  const budget = AbortSignal.timeout(env.LLM_REQUEST_BUDGET_MS);
  const deadline = signal ? AbortSignal.any([signal, budget]) : budget;
  const startAt = chainStartForPlan(features);

  const topics = config.restrictedTopics ?? [];

  /** Every non-generating outcome is decided before a byte is sent. */
  const bail = (reason) => ({
    type: 'done',
    result: finish({
      answer: fallbackFor(config),
      citations: [],
      answered: false,
      reason,
      usage: { model: null, tokensIn: 0, tokensOut: 0 },
      trace,
      startedAt,
    }),
  });

  // --- 0. the question -------------------------------------------------------

  const onQuestion = checkRestrictedTopics(question, topics);
  if (!onQuestion.allowed) {
    step('guardrail', { blocked: true, on: 'question', topic: onQuestion.topic });
    yield bail('restricted_topic');
    return;
  }

  // --- 0b. a question the workspace answered itself -------------------------

  const trained = await trainedAnswerFor({ tenantId, agentId, question, step });
  if (trained) {
    const result = finish({ ...trainedResult(trained), trace, startedAt });
    yield { type: 'delta', text: result.answer };
    yield { type: 'done', result };
    return;
  }

  // --- 1–3. rewrite, retrieve, decide ---------------------------------------

  const live = await liveStep({ tenantId, agentId, question, history, startAt, signal: deadline, step });
  if (live?.ask || live?.failure) {
    const result = finish({
      ...(live.ask ? askResult(live.ask) : liveFailureResult(live.failure)),
      trace,
      startedAt,
    });
    yield { type: 'delta', text: result.answer };
    yield { type: 'done', result };
    return;
  }
  const searchQuery = live?.passage
    ? question
    : await rewriteForSearch({ question, history, deadline, startAt, step });

  const { passages: found, took } = live?.passage
    ? { passages: [], took: 0 }
    : await retrieve({
        tenantId,
        agentId,
        query: searchQuery,
        topK: config.topK,
        minScore: config.scoreThreshold,
        mode: features.hybrid_search ? 'hybrid' : 'vector',
      });

  step('retrieve', {
    ...(live?.passage ? { skipped: 'Live API evidence available; document search skipped' } : {}),
    query: searchQuery,
    mode: features.hybrid_search ? 'hybrid' : 'vector',
    found: found.length,
    bestScore: found[0]?.similarity ?? null,
    tookMs: took,
  });

  const code = await codeStep({ tenantId, agentId, question, found, step });
  const passages = [...(live?.passage ? [live.passage] : []), ...found, ...code];

  if (passages.length === 0) {
    step('decide', { branch: 'fallback', why: 'no passages above the score threshold' });
    yield bail('no_context');
    return;
  }

  step('decide', { branch: 'generate', passages: passages.length });

  // --- 4. generate, releasing only what is safe -----------------------------

  const { messages, maxTokens } = fitToBudget({
    config,
    restrictedTopics: topics,
    history,
    question,
    passages,
    wantedTokens: answerTokens(question, config),
  });
  const userPrompt = messages.at(-1).content;

  const holdBack = topics.reduce((longest, topic) => Math.max(longest, String(topic).length), 0);

  let raw = '';
  let released = 0;
  let usage = { tokensIn: 0, tokensOut: 0 };
  let model = null;
  let tried = [];
  let blockedBy = null;
  let refused = false;

  // Ours to trip, so the model stops the moment a decision has been made and we
  // are not billed for tokens nobody will ever read.
  const stopper = new AbortController();
  const streamSignal = AbortSignal.any([deadline, stopper.signal]);

  yield { type: 'meta', agent: { id: agent.id, name: agent.name } };

  try {
    for await (const event of completeStream({
      messages,
      temperature: config.temperature,
      // The room left in the request: see fitToBudget.
      maxTokens,
      startAt,
      signal: streamSignal,
    })) {
      model = event.model ?? model;
      tried = event.tried ?? tried;

      if (event.done) {
        usage = { tokensIn: event.tokensIn ?? 0, tokensOut: event.tokensOut ?? 0 };
        break;
      }
      if (!event.delta) continue;

      raw += event.delta;
      const visible = stripThinking(raw);

      // Nothing is released until a refusal can be ruled out.
      if (visible.length < REFUSAL_PROBE) continue;

      if (released === 0 && isRefusal(visible)) {
        refused = true;
        stopper.abort();
        break;
      }

      const verdict = checkRestrictedTopics(visible, topics);
      if (!verdict.allowed) {
        blockedBy = verdict;
        stopper.abort();
        break;
      }

      const safeUpTo = Math.max(0, visible.length - holdBack);
      if (safeUpTo > released) {
        yield { type: 'delta', text: visible.slice(released, safeUpTo) };
        released = safeUpTo;
      }
    }
  } catch (error) {
    /*
     * An abort we caused is a decision, not a failure — the refusal check or the
     * guardrail stopped the model deliberately, and the outcome is decided below.
     */
    if (!stopper.signal.aborted) {
      log.error({ err: error, agentId }, 'Streamed generation failed');
      step('generate', { failed: true, error: error.message });
      yield bail('generation_failed');
      return;
    }
  }

  step('generate', { model, tried, tokensOut: usage.tokensOut, streamed: true });

  // --- 5–6. the checks that need the whole answer ---------------------------

  const answer = stripThinking(raw);

  if (refused || (released === 0 && isRefusal(answer))) {
    step('refusal', { by: 'model' });

    yield {
      type: 'done',
      result: finish({
        answer: fallbackFor(config),
        citations: [],
        answered: false,
        reason: 'model_declined',
        usage: { model, ...usage },
        trace,
        startedAt,
        replace: released > 0,
      }),
    };
    return;
  }

  const guarded = blockedBy ?? checkRestrictedTopics(answer, topics);

  if (!guarded.allowed) {
    step('guardrail', { blocked: true, on: 'answer', topic: guarded.topic, released });

    yield {
      type: 'done',
      result: finish({
        answer: fallbackFor(config),
        citations: [],
        answered: false,
        reason: 'restricted_topic',
        usage: { model, ...usage },
        trace,
        startedAt,
        /*
         * Anything already released is clean — that is what the hold-back is
         * for — but it is the opening of an answer that was then abandoned, and
         * half a sentence left above the fallback reads as a bug.
         */
        replace: released > 0,
      }),
    };
    return;
  }

  step('guardrail', { blocked: false });

  // --- 7. the tail, and attribution -----------------------------------------

  if (answer.length > released) {
    yield { type: 'delta', text: answer.slice(released) };
  }

  const citations = citationsFrom(answer, passages);
  step('cite', { cited: citations.length, of: passages.length });

  yield {
    type: 'done',
    result: finish({
      answer,
      citations,
      answered: true,
      reason: 'answered',
      usage: { model, ...usage },
      trace,
      startedAt,
      renderedUserPrompt: userPrompt,
    }),
  };
}
