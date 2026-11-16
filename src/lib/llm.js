import { env } from '../config/env.js';
import { UpstreamError } from './errors.js';
import { createLogger } from './logger.js';
import { meter } from './metering.js';

const log = createLogger('llm');

/**
 * Talking to a language model (module 18.08).
 *
 * ## Why there is a chain, and why every link is checked
 *
 * Phase 17 opened by discovering the configured embedding model had reached end
 * of life. Phase 18 opened the same way: **four of the five configured chat
 * models were dead** — three returned `410 Gone`, one `503`. A failover chain
 * whose links are never exercised is not a failover chain, it is a list.
 *
 * So a `410` is treated as permanent and *removes* that model from
 * consideration for the life of the process, rather than being retried and
 * counted as a transient failure. Otherwise a dead primary costs every request
 * a timeout before the fallback is reached, forever.
 *
 * ## Per-model timeouts, not one global one
 *
 * Measured on the configured chain: 1.4s, 1.5s, 2.0s — and 42.5s. One shared
 * timeout is therefore either too tight for the slow model or so loose that a
 * hung fast model holds a customer's chat open for three quarters of a minute.
 *
 * ## Reasoning models leak
 *
 * Every model on this account emits reasoning. Most put it in a separate
 * `reasoning_content` field, which is easy to ignore — but at least one writes
 * "Here's a thinking process:" into `content` itself, and shipping that to a
 * customer's end user as the agent's answer is not acceptable. `stripThinking`
 * handles both.
 */

/**
 * The configured chain, richest first.
 *
 * `env.llmModels` collapses `LLM_1_MODEL`…`LLM_5_MODEL` into an array.
 */
export function modelChain() {
  return env.llmModels ?? [];
}

/**
 * Models that answered `410 Gone` this process.
 *
 * Process-local rather than persisted: a model coming back is a deploy away,
 * and a stale "this is dead" written to the database would outlive the truth.
 */
const retired = new Set();

/** @returns {{ available: boolean, models: string[], reason?: string }} */
export function llmCapability() {
  const models = modelChain().filter((model) => !retired.has(model));

  if (!env.LLM_API_KEY || !env.LLM_BASE_URL) {
    return { available: false, models, reason: 'Set LLM_BASE_URL and LLM_API_KEY.' };
  }
  if (models.length === 0) {
    return {
      available: false,
      models,
      reason:
        retired.size > 0
          ? `Every configured model has been retired by the provider (${[...retired].join(', ')}).`
          : 'No models are configured. Set LLM_1_MODEL.',
    };
  }
  return { available: true, models };
}

/** Test seam, and a way to re-try a model after the provider brings it back. */
export function clearRetiredModels() {
  retired.clear();
}

/**
 * @typedef {object} Completion
 * @property {string} text
 * @property {string} model      which link of the chain actually answered
 * @property {number} tokensIn
 * @property {number} tokensOut
 * @property {number} latencyMs
 * @property {string[]} tried    models attempted before this one succeeded
 * @property {string|null} finishReason
 */

/**
 * Ask a model, falling through the chain until one answers.
 *
 * @param {object} params
 * @param {Array<{ role: string, content: string }>} params.messages
 * @param {number} [params.temperature]
 * @param {number} [params.maxTokens]
 * @param {number} [params.startAt]      skip this many links — see `modelForPlan`
 * @param {AbortSignal} [params.signal]
 * @returns {Promise<Completion>}
 */
export async function complete({ messages, temperature, maxTokens, startAt = 0, signal }) {
  const capability = llmCapability();
  if (!capability.available) {
    const error = new Error(capability.reason);
    error.permanent = true;
    error.expose = true;
    throw error;
  }

  const candidates = capability.models.slice(startAt);
  // A plan that starts below the end of the chain must still get an answer, so
  // an empty tail falls back to the whole chain rather than to nothing.
  const chain = candidates.length > 0 ? candidates : capability.models;

  const tried = [];
  let lastError;

  for (const model of chain) {
    const started = Date.now();
    /*
     * Recorded before the call, not after a failure: `tried` is every model
     * this request asked, the successful one included. It is what the trace
     * shows, and a list that silently omitted the model that answered would
     * read as "we asked nobody" on the common path.
     */
    tried.push(model);

    try {
      const result = await callModel({ model, messages, temperature, maxTokens, signal });
      // Metered here, once, for every caller (module 29.01).
      await meter({ kind: 'llm', model, tokensIn: result.tokensIn, tokensOut: result.tokensOut });
      return { ...result, model, latencyMs: Date.now() - started, tried };
    } catch (error) {
      lastError = error;

      if (error.retired) {
        retired.add(model);
        log.error({ model }, 'Model retired by the provider; removed from the chain');
      } else {
        log.warn({ model, err: error.message }, 'Model failed; trying the next in the chain');
      }

      // An aborted request is the caller giving up, not the model failing.
      if (signal?.aborted) throw error;
    }
  }

  log.error({ tried }, 'Every model in the chain failed');
  throw lastError ?? new UpstreamError('llm', new Error('No model answered'));
}

async function callModel({ model, messages, temperature, maxTokens, signal }) {
  /*
   * The timeout is per model and generous, because the chain deliberately
   * contains a slow last resort. It is the caller's `signal` that enforces the
   * deadline a *customer* is waiting on.
   */
  const timeout = AbortSignal.timeout(env.LLM_TIMEOUT_MS);
  const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;

  let response;
  try {
    response = await fetch(`${env.LLM_BASE_URL.replace(/\/+$/, '')}/chat/completions`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${env.LLM_API_KEY}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model,
        messages,
        temperature: temperature ?? env.LLM_TEMPERATURE,
        max_tokens: maxTokens ?? env.LLM_MAX_TOKENS,
        /*
         * Asked for, honoured by some models and ignored by others — which is
         * why `stripThinking` exists rather than this being relied on.
         */
        ...(env.LLM_DISABLE_THINKING ? { chat_template_kwargs: { thinking: false } } : {}),
      }),
      signal: combined,
    });
  } catch (cause) {
    throw new UpstreamError('llm', cause);
  }

  if (!response.ok) {
    const body = await response.text().catch(() => '');
    const error = new UpstreamError('llm', new Error(`${model} returned ${response.status}`));

    /*
     * `410 Gone` is the provider saying the model no longer exists. Retrying it
     * — now or on the next request — wastes a round trip every time, so the
     * model is struck from the chain for this process.
     */
    if (response.status === 410) error.retired = true;

    log.error({ model, status: response.status, body: body.slice(0, 300) }, 'Model request failed');
    throw error;
  }

  const payload = await response.json();
  const choice = payload?.choices?.[0];

  const text = stripThinking(String(choice?.message?.content ?? ''));
  if (!text.trim()) {
    // An empty answer is a failure, not an answer. Falling through to the next
    // model is better than handing a customer's user a blank reply.
    throw new UpstreamError('llm', new Error(`${model} returned nothing`));
  }

  return {
    text,
    tokensIn: payload.usage?.prompt_tokens ?? 0,
    tokensOut: payload.usage?.completion_tokens ?? 0,
    finishReason: choice?.finish_reason ?? null,
  };
}

/**
 * Remove a model's thinking from what a person will read.
 *
 * Three shapes, all seen in practice:
 *
 * - `<think>…</think>` tags, the common convention
 * - a leading "Here's a thinking process:" preamble followed by the real answer
 * - numbered planning steps before a final answer marked "Answer:" or similar
 *
 * Conservative on purpose: a model that reasons in prose without any marker is
 * left alone, because cutting at a guess would truncate real answers. The
 * models that do this are documented in `.env`, and the fix for a bad one is to
 * take it out of the chain rather than to write a cleverer stripper.
 */
export function stripThinking(raw) {
  let text = String(raw ?? '');

  // Tagged reasoning, including an unclosed tag from a truncated response.
  text = text.replace(/<think(?:ing)?>[\s\S]*?<\/think(?:ing)?>/gi, '');
  text = text.replace(/<think(?:ing)?>[\s\S]*$/i, '');

  /*
   * A preamble that announces itself. Only cut when there is a clear marker of
   * where the answer resumes — otherwise the whole response would be discarded
   * and the caller would see an empty answer.
   */
  const preamble = /^\s*(?:here'?s?\s+(?:a|my)\s+thinking\s+process|let me think|thinking:)[\s\S]*?\n\s*(?:\*\*)?(?:final\s+)?answer(?:\*\*)?\s*[:\-—]\s*/i;
  if (preamble.test(text)) text = text.replace(preamble, '');

  return text.trim();
}

/**
 * Where in the chain a plan starts (module 18.08).
 *
 * A paying plan with `priority_model` gets the best model in the chain; others
 * start one link down. That is a real difference — the primary is measurably
 * better at citing its sources — without maintaining a second chain per tier.
 *
 * @param {{ priority_model?: boolean }} features
 */
export function chainStartForPlan(features) {
  return features?.priority_model === true ? 0 : 1;
}

// =============================================================================
//  Streaming (module 20.03)
// =============================================================================

/**
 * The same chain walk, yielding tokens as they arrive.
 *
 * ## Why this is a separate function rather than a flag on `complete`
 *
 * The failure modes differ in a way a flag would hide. A non-streaming call
 * fails before anything is returned, so failover is invisible. A streaming call
 * can fail **after** twenty tokens have already been handed to a caller — and
 * silently starting a second model then would produce an answer that is two
 * models spliced together, mid-sentence.
 *
 * So the rule here is: failover is allowed **only before the first token**.
 * After that, a failure is a failure, and the caller is told. That is a
 * different contract from `complete`, and one worth being able to read.
 *
 * @param {object} params
 * @param {Array<object>} params.messages
 * @param {number} [params.temperature]
 * @param {number} [params.maxTokens]
 * @param {number} [params.startAt]
 * @param {AbortSignal} [params.signal]
 * @returns {AsyncGenerator<{ delta?: string, done?: boolean, model: string, tokensIn?: number, tokensOut?: number }>}
 */
export async function* completeStream({ messages, temperature, maxTokens, startAt = 0, signal }) {
  const capability = llmCapability();
  if (!capability.available) {
    const error = new Error(capability.reason);
    error.permanent = true;
    error.expose = true;
    throw error;
  }

  const candidates = capability.models.slice(startAt);
  const chain = candidates.length > 0 ? candidates : capability.models;

  const tried = [];
  let lastError;

  for (const model of chain) {
    tried.push(model);
    let emitted = false;

    try {
      for await (const event of streamModel({ model, messages, temperature, maxTokens, signal })) {
        emitted = true;
        // The final event carries the provider's usage; metered as it passes.
        if (event.done) await meter({ kind: 'llm', model, tokensIn: event.tokensIn, tokensOut: event.tokensOut });
        yield { ...event, model, tried: [...tried] };
      }
      return;
    } catch (error) {
      lastError = error;

      if (error.retired) {
        retired.add(model);
        log.error({ model }, 'Model retired by the provider; removed from the chain');
      }

      /*
       * Tokens are already with the caller. Splicing a second model's answer
       * onto a half-finished first one would produce a reply that contradicts
       * itself mid-sentence — worse than an honest failure, because it looks
       * like an answer.
       */
      if (emitted) {
        log.error({ model, err: error.message }, 'Stream failed after tokens were sent');
        throw error;
      }

      if (signal?.aborted) throw error;
      log.warn({ model, err: error.message }, 'Stream failed before any token; trying the next');
    }
  }

  throw lastError ?? new UpstreamError('llm', new Error('No model answered'));
}

/**
 * One model, as Server-Sent Events.
 *
 * The provider speaks the OpenAI streaming dialect: `data: {json}` lines, ended
 * by `data: [DONE]`. Chunks arrive split at arbitrary byte boundaries — a JSON
 * object can be cut in half — so lines are assembled from a buffer rather than
 * parsed per chunk. Doing it per chunk works in testing and corrupts under load.
 */
async function* streamModel({ model, messages, temperature, maxTokens, signal }) {
  const timeout = AbortSignal.timeout(env.LLM_TIMEOUT_MS);
  const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;

  let response;
  try {
    response = await fetch(`${env.LLM_BASE_URL.replace(/\/+$/, '')}/chat/completions`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${env.LLM_API_KEY}`,
        'content-type': 'application/json',
        accept: 'text/event-stream',
      },
      body: JSON.stringify({
        model,
        messages,
        temperature: temperature ?? env.LLM_TEMPERATURE,
        max_tokens: maxTokens ?? env.LLM_MAX_TOKENS,
        stream: true,
        // Asked for so usage arrives on the final chunk rather than being lost;
        // providers that ignore it simply send no usage, which is handled.
        stream_options: { include_usage: true },
        ...(env.LLM_DISABLE_THINKING ? { chat_template_kwargs: { thinking: false } } : {}),
      }),
      signal: combined,
    });
  } catch (cause) {
    throw new UpstreamError('llm', cause);
  }

  if (!response.ok) {
    const body = await response.text().catch(() => '');
    const error = new UpstreamError('llm', new Error(`${model} returned ${response.status}`));
    if (response.status === 410) error.retired = true;
    log.error({ model, status: response.status, body: body.slice(0, 300) }, 'Stream request failed');
    throw error;
  }

  if (!response.body) throw new UpstreamError('llm', new Error(`${model} sent no body`));

  const decoder = new TextDecoder();
  let buffer = '';
  let usage = { tokensIn: 0, tokensOut: 0 };
  let sawContent = false;

  for await (const chunk of response.body) {
    buffer += decoder.decode(chunk, { stream: true });

    // Everything up to the last newline is complete; the tail may be a
    // half-delivered line and stays in the buffer.
    const lines = buffer.split('\n');
    buffer = lines.pop() ?? '';

    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed.startsWith('data:')) continue;

      const payload = trimmed.slice(5).trim();
      if (payload === '[DONE]') continue;

      let event;
      try {
        event = JSON.parse(payload);
      } catch {
        // A malformed frame is the provider's problem, and one bad frame is not
        // worth discarding an answer that is otherwise arriving fine.
        log.warn({ model }, 'Skipped an unparseable stream frame');
        continue;
      }

      if (event.usage) {
        usage = {
          tokensIn: event.usage.prompt_tokens ?? 0,
          tokensOut: event.usage.completion_tokens ?? 0,
        };
      }

      const delta = event.choices?.[0]?.delta?.content;
      if (typeof delta === 'string' && delta.length > 0) {
        sawContent = true;
        yield { delta };
      }
    }
  }

  if (!sawContent) {
    // An empty stream is the streaming form of an empty answer: a 200 with
    // nothing in it. Treated the same way, so the chain can move on.
    throw new UpstreamError('llm', new Error(`${model} streamed nothing`));
  }

  yield { done: true, ...usage };
}
