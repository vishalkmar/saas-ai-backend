import { setTimeout as sleep } from 'node:timers/promises';

import { env } from '../config/env.js';
import { UpstreamError } from './errors.js';
import { createLogger } from './logger.js';
import { meter } from './metering.js';

const log = createLogger('embeddings');

/**
 * Turning text into vectors (module 17.02).
 *
 * ## Passages and queries are embedded differently
 *
 * This is the single most consequential thing in this file, and it is invisible
 * when wrong. Retrieval models are trained asymmetrically: the same sentence
 * embedded as a `passage` and as a `query` comes back as two different vectors
 * — measured at cosine 0.84 for this model, not 1.0.
 *
 * Embed a query as a passage and nothing errors. Search still returns ten
 * results, ranked, looking entirely plausible. They are just worse than they
 * should be, by an amount nobody can see without a benchmark. Every call here
 * therefore has to say which it is, and there is no default.
 *
 * ## Batching, and why the batch is small
 *
 * One request per chunk is a round trip per chunk: a 400-chunk document becomes
 * 400 sequential calls at ~250ms, which is a hundred seconds of latency for
 * work the provider will do in eight. Batches of 32 measured at ~1.3s — forty
 * times better per item.
 *
 * The batch is not larger because a failure costs the whole batch. At 32, a
 * retry re-embeds 32 passages; at 512 it re-embeds 512, and a provider that is
 * rate-limiting is exactly when the retry is most likely.
 *
 * ## Order is load-bearing
 *
 * The response is matched back to the input by `index`, not by position in the
 * array. Providers are permitted to return them out of order, and a mismatch
 * here attaches every vector to the wrong passage — which produces an index
 * that is confidently, silently wrong about everything.
 */

/** Measured: 32 inputs ≈ 1.3s against this provider. */
export const BATCH_SIZE = 32;

/** Retries, then backoff. Short, because a whole document is waiting. */
const MAX_ATTEMPTS = 4;
/** Rate limits reset each minute: worth more patience than other failures. */
const MAX_RATE_LIMITED_ATTEMPTS = 6;
const BASE_BACKOFF_MS = 500;

/** @returns {{ available: boolean, reason?: string }} */
export function embeddingCapability() {
  if (env.EMBED_MODEL && env.EMBED_BASE_URL && env.EMBED_API_KEY) return { available: true };
  return {
    available: false,
    reason:
      'Embedding is not enabled on this deployment. Set EMBED_BASE_URL, EMBED_MODEL and ' + 'EMBED_API_KEY.',
  };
}

/**
 * Embed many texts.
 *
 * @param {string[]} texts
 * @param {{ inputType: 'passage'|'query', onProgress?: (done: number, total: number) => void }} options
 * @returns {Promise<{ vectors: number[][], model: string, dimensions: number }>}
 */
export async function embedMany(texts, { inputType, onProgress } = {}) {
  if (inputType !== 'passage' && inputType !== 'query') {
    // Not a default, deliberately. Getting this wrong degrades retrieval
    // silently, so the caller has to have thought about it.
    throw new Error("embedMany requires inputType: 'passage' or 'query'");
  }

  const capability = embeddingCapability();
  if (!capability.available) {
    const error = new Error(capability.reason);
    error.permanent = true;
    error.expose = true;
    throw error;
  }

  const inputs = texts.map((text) => String(text ?? '').trim()).filter(Boolean);
  if (inputs.length === 0) return { vectors: [], model: env.EMBED_MODEL, dimensions: env.EMBED_DIM };

  const vectors = new Array(inputs.length);
  let done = 0;

  for (let start = 0; start < inputs.length; start += BATCH_SIZE) {
    const batch = inputs.slice(start, start + BATCH_SIZE);
    const embedded = await embedBatchWithRetry(batch, inputType);

    for (let i = 0; i < embedded.length; i += 1) vectors[start + i] = embedded[i];

    done += batch.length;
    onProgress?.(done, inputs.length);
  }

  return { vectors, model: env.EMBED_MODEL, dimensions: vectors[0]?.length ?? env.EMBED_DIM };
}

/** Embed one string. A convenience for the query side, which is always one. */
export async function embedOne(text, { inputType }) {
  const { vectors } = await embedMany([text], { inputType });
  if (vectors.length === 0) throw new Error('Nothing to embed.');
  return vectors[0];
}

async function embedBatchWithRetry(batch, inputType) {
  let lastError;

  for (let attempt = 1; attempt <= MAX_RATE_LIMITED_ATTEMPTS; attempt += 1) {
    try {
      return await embedBatch(batch, inputType);
    } catch (error) {
      lastError = error;

      /*
       * 2026-12-22: a rate limit is per minute, so a few seconds of backoff
       * only spends the attempts. Wait as long as the provider says, or up to a
       * minute — a large website no longer fails half-way through indexing.
       */
      if (error.rateLimited && attempt < MAX_RATE_LIMITED_ATTEMPTS) {
        const wait = Math.min(60_000, error.retryAfterMs ?? 10_000 * attempt);
        log.warn({ attempt, wait }, 'Embedding provider rate limit; waiting before retrying');
        await sleep(wait);
        continue;
      }
      if (attempt >= MAX_ATTEMPTS) break;

      // A bad request stays bad: the model name is wrong, the key is wrong, or
      // an input is over the token limit. Retrying costs time and changes
      // nothing.
      if (error.permanent) throw error;

      /*
       * Full jitter. Several batches from the same document hit a rate limit at
       * the same moment, and backing off by an identical amount means they all
       * return at the same moment too — a thundering herd against a provider
       * that has already said it is busy.
       */
      const ceiling = BASE_BACKOFF_MS * 2 ** (attempt - 1);
      const wait = Math.round(Math.random() * ceiling);

      log.warn({ attempt, wait, err: error.message }, 'Embedding batch failed; retrying');
      await sleep(wait);
    }
  }

  throw lastError;
}

/**
 * The request body, per provider (2026-12-07).
 *
 * NVIDIA's retrieval models need `input_type` (query vs passage) and size their
 * output themselves. Everyone else speaking the OpenAI format — Gemini, OpenAI,
 * Jina — rejects `input_type` with a 400, and returns its own default size
 * unless asked for `dimensions`; the column is a fixed `vector(EMBED_DIM)`, so
 * they are asked.
 */
export function embeddingRequest(batch, inputType) {
  if (env.EMBED_PROVIDER === 'nvidia') {
    return { model: env.EMBED_MODEL, input: batch, input_type: inputType };
  }
  return { model: env.EMBED_MODEL, input: batch, dimensions: env.EMBED_DIM };
}

async function embedBatch(batch, inputType) {
  let response;

  try {
    response = await fetch(`${env.EMBED_BASE_URL.replace(/\/+$/, '')}/embeddings`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${env.EMBED_API_KEY}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify(embeddingRequest(batch, inputType)),
      signal: AbortSignal.timeout(env.EMBED_TIMEOUT_MS),
    });
  } catch (cause) {
    // A timeout or a dropped connection is worth another go.
    throw new UpstreamError('embeddings', cause);
  }

  if (!response.ok) {
    const body = await response.text().catch(() => '');
    const error = new UpstreamError('embeddings', new Error(`Embeddings returned ${response.status}`));
    if (response.status === 429) {
      error.rateLimited = true;
      // A used-up quota, not a busy minute: say so, in words a customer can act on.
      if (/exceeded your current quota|quota/i.test(body)) {
        error.expose = true;
        error.message =
          'The embedding provider’s quota is used up, so new passages cannot be learned right now. ' +
          'They are learned automatically once the quota resets, or sooner on a paid plan.';
      }
      const seconds = Number(response.headers.get('retry-after'));
      if (Number.isFinite(seconds) && seconds > 0) error.retryAfterMs = seconds * 1000;
    }

    /*
     * 4xx is about this request and will fail identically forever — except 408
     * and 429, which are the server saying "not now" rather than "not ever".
     *
     * 410 in particular is how this phase started: the configured model had
     * reached end of life, and a retry loop would have hidden that behind four
     * attempts and a generic failure.
     */
    if (response.status >= 400 && response.status < 500 && ![408, 429].includes(response.status)) {
      error.permanent = true;
      error.expose = true;
      error.message =
        response.status === 410
          ? `The embedding model ${env.EMBED_MODEL} is no longer available from the provider.`
          : `The embedding provider rejected the request (${response.status}).`;
    }

    log.error({ status: response.status, body: body.slice(0, 300) }, 'Embedding request failed');
    throw error;
  }

  const payload = await response.json();
  const data = payload?.data;

  /*
   * Metered whether or not the rest of this batch is usable — the provider
   * has charged for it either way. Providers that report no usage are
   * estimated at four characters to a token, which is close enough for
   * English and errs high for most other scripts.
   */
  const tokens =
    payload?.usage?.total_tokens ??
    payload?.usage?.prompt_tokens ??
    Math.ceil(batch.reduce((sum, text) => sum + text.length, 0) / 4);
  await meter({ kind: 'embedding', model: env.EMBED_MODEL, tokens });

  if (!Array.isArray(data) || data.length !== batch.length) {
    throw new UpstreamError(
      'embeddings',
      new Error(`Expected ${batch.length} embeddings, received ${data?.length ?? 0}`),
    );
  }

  /*
   * Placed by `index`, never by position.
   *
   * A provider is free to return these in any order. Trusting the array order
   * attaches vectors to the wrong passages, which produces an index that
   * retrieves confidently and is wrong about everything in it — and nothing
   * anywhere would raise an error.
   */
  const vectors = new Array(batch.length);

  for (const item of data) {
    const index = Number.isInteger(item.index) ? item.index : data.indexOf(item);
    if (index < 0 || index >= batch.length) {
      throw new UpstreamError('embeddings', new Error(`Embedding index ${index} is out of range`));
    }
    vectors[index] = item.embedding;
  }

  if (vectors.some((vector) => !Array.isArray(vector))) {
    throw new UpstreamError('embeddings', new Error('The provider left a gap in the batch'));
  }

  const dimensions = vectors[0].length;
  if (dimensions !== env.EMBED_DIM) {
    /*
     * A dimension mismatch is fatal and permanent: the column is
     * `vector(2048)`, so a wrong-sized vector fails to insert — and if the
     * column ever matched a different model, every stored vector would be
     * incomparable with every new one. Better to stop here than to half-fill
     * an index with two incompatible geometries.
     */
    const error = new Error(
      `The embedding model returned ${dimensions} dimensions but this deployment is configured ` +
        `for ${env.EMBED_DIM}. Changing model needs a migration, not a config edit.`,
    );
    error.permanent = true;
    error.expose = true;
    throw error;
  }

  return vectors;
}
