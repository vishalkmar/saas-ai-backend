/**
 * A deterministic stand-in for the embedding provider.
 *
 * ## Why the pipeline tests need one at all
 *
 * `EMBEDDING` is the last stage of ingestion, so from Phase 17 onwards a
 * document is not finished until it has vectors. Tests blank every provider
 * credential — rightly, a suite must never call a live third party — which
 * would leave every pipeline test asserting that ingestion dies.
 *
 * That would be testing the absence of a configuration rather than the
 * pipeline, so the provider is replaced instead of removed.
 *
 * ## What it is
 *
 * A bag-of-words hash into the real 2048 dimensions: texts sharing words land
 * near each other, texts sharing none land apart. Enough to exercise the
 * plumbing — pgvector, the halfvec index, the cosine operator, the namespace
 * filter — which is where the failures that matter live.
 *
 * It has **no semantics**, so retrieval *quality* is never asserted against it.
 * Quality was measured against the live model while Phase 17 was built and is
 * recorded in `docs/rag-architecture.md`.
 *
 * Usage, at the top of a test file:
 *
 * ```js
 * vi.mock('../../src/lib/embeddings.js', async () => {
 *   const { fakeEmbeddingModule } = await import('../helpers/fake-embeddings.js');
 *   return fakeEmbeddingModule();
 * });
 * ```
 */

const DIMENSIONS = 2048;

/** @param {string} text */
export function fakeEmbed(text) {
  const vector = new Array(DIMENSIONS).fill(0);

  for (const word of String(text)
    .toLowerCase()
    .match(/[a-z0-9]+/g) ?? []) {
    let hash = 0;
    for (const char of word) hash = (hash * 31 + char.charCodeAt(0)) >>> 0;

    // Three dimensions per word: enough to keep distinct words apart, few
    // enough that shared vocabulary dominates the similarity.
    for (let i = 0; i < 3; i += 1) vector[(hash + i * 7919) % DIMENSIONS] += 1;
  }

  // Normalised, because cosine distance between unnormalised vectors of very
  // different magnitudes is dominated by length rather than direction.
  const norm = Math.sqrt(vector.reduce((sum, value) => sum + value * value, 0)) || 1;
  return vector.map((value) => value / norm);
}

/** The module shape `src/lib/embeddings.js` exports. */
export function fakeEmbeddingModule() {
  const requireInputType = (inputType, fn) => {
    if (inputType !== 'passage' && inputType !== 'query') {
      /*
       * The real client refuses this, and so must the fake.
       *
       * Passages and queries are embedded differently — measured at cosine
       * 0.84 for the same text against the live model. A fake that accepted
       * either would let a caller forget, and the mistake would only appear in
       * production as answers that are quietly worse.
       */
      throw new Error(`${fn} requires inputType: 'passage' or 'query'`);
    }
  };

  return {
    BATCH_SIZE: 32,
    embeddingCapability: () => ({ available: true }),
    embedMany: async (texts, { inputType } = {}) => {
      requireInputType(inputType, 'embedMany');
      return { vectors: texts.map(fakeEmbed), model: 'test-embed', dimensions: DIMENSIONS };
    },
    embedOne: async (text, { inputType } = {}) => {
      requireInputType(inputType, 'embedOne');
      return fakeEmbed(text);
    },
  };
}
