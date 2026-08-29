import { env } from '../config/env.js';
import { embedOne } from '../lib/embeddings.js';
import { createLogger } from '../lib/logger.js';
import { prisma } from '../lib/prisma.js';
import { NotFoundError } from '../lib/errors.js';
import { searchKeywords, searchVectors } from '../lib/vector-store.js';

const log = createLogger('retrieval');

/**
 * Finding the passages that answer a question (modules 17.05, 17.06).
 *
 * ## Hybrid, because the two halves fail differently
 *
 * **Vector search** finds passages that mean the same thing as the question,
 * and is poor at exact tokens — a part number, an error code, a surname. Ask
 * for `ERR_4021` and it returns passages about errors in general.
 *
 * **Keyword search** finds `ERR_4021` immediately and is useless when the
 * customer's documentation says "delivery window" and the question says "how
 * long until it arrives".
 *
 * Real questions are a mixture of both, so both run and their results are
 * fused. This is not belt-and-braces: each covers the other's blind spot, and
 * the blind spots are the cases people actually complain about.
 *
 * ## Reciprocal Rank Fusion, not score addition
 *
 * The two halves produce numbers that are not comparable. Cosine similarity
 * sits in a narrow band around 0.6–0.9; `ts_rank_cd` is unbounded and depends
 * on document length. Adding or averaging them means whichever happens to have
 * the larger numbers wins every time, which is not a ranking decision anybody
 * made.
 *
 * RRF throws away the magnitudes and keeps only the *ranks*:
 *
 *     score = Σ  1 / (k + rank)
 *
 * A passage ranked first by one half and fifteenth by the other beats one
 * ranked fourth by both — which is the behaviour wanted, because agreement
 * between two different methods is weak evidence and a strong result from
 * either is strong evidence.
 *
 * ## The threshold matters more than the ranking
 *
 * A question with no answer in the knowledge base must return **nothing**, not
 * the least-bad passage. Retrieval that always returns something produces an
 * agent that always answers, and an agent that always answers is confidently
 * wrong the moment it is asked about something it was never told.
 */

/** RRF's smoothing constant. 60 is the value from the original paper. */
const RRF_K = 60;

/**
 * @param {object} params
 * @param {string} params.tenantId
 * @param {string} params.agentId
 * @param {string} params.query
 * @param {number} [params.topK]
 * @param {number} [params.minScore]
 * @param {string[]} [params.dataSourceIds]
 * @param {'hybrid'|'vector'|'keyword'} [params.mode]
 * @returns {Promise<{ passages: Array<object>, mode: string, took: number }>}
 */
export async function retrieve({
  tenantId,
  agentId,
  query,
  topK = env.RAG_TOP_K,
  minScore = env.RAG_MIN_SCORE,
  dataSourceIds,
  mode = 'hybrid',
}) {
  const started = Date.now();
  const text = String(query ?? '').trim();

  if (text.length < 2) return { passages: [], mode, took: 0 };

  const agent = await prisma.agent.findFirst({
    where: { id: agentId, tenantId, deletedAt: null },
    select: { id: true, embeddingVersion: true },
  });
  if (!agent) throw new NotFoundError('Agent');

  const wantsVector = mode === 'hybrid' || mode === 'vector';
  const wantsKeyword = mode === 'hybrid' || mode === 'keyword';

  /*
   * The two halves run together. They touch different indexes and neither
   * depends on the other, so running them in sequence would simply add their
   * latencies — and the vector half includes a network round trip to embed the
   * query, which is the slowest part of the whole operation.
   */
  const [vectorHits, keywordHits] = await Promise.all([
    wantsVector
      ? embedOne(text, { inputType: 'query' }).then((embedding) =>
          searchVectors({
            embedding,
            tenantId,
            agentId,
            version: agent.embeddingVersion,
            // Over-fetch: fusion needs candidates to rank, and the threshold is
            // applied after fusion rather than to the vector half alone.
            limit: env.RAG_CANDIDATES,
            minScore: 0,
            dataSourceIds,
          }),
        )
      : Promise.resolve([]),
    wantsKeyword ? searchKeywords({ query: text, tenantId, agentId, dataSourceIds }) : Promise.resolve([]),
  ]);

  const fused = fuse({ vectorHits, keywordHits, mode });

  /*
   * The threshold is on the vector similarity, not the fused score.
   *
   * A fused score has no units — it is a sum of reciprocal ranks, and its
   * magnitude depends on how many results came back, not on how relevant they
   * are. "Is this passage actually about the question" is a question only
   * cosine similarity can answer, so that is what the cut-off reads.
   *
   * A keyword-only hit has no similarity, and is kept: it matched the words the
   * person typed, which is its own kind of evidence.
   */
  const passages = fused
    .filter((hit) => hit.similarity === null || hit.similarity >= minScore)
    .slice(0, topK)
    .map(shapePassage);

  const took = Date.now() - started;

  log.debug(
    {
      agentId,
      mode,
      vector: vectorHits.length,
      keyword: keywordHits.length,
      returned: passages.length,
      took,
    },
    'Retrieved passages',
  );

  return { passages, mode, took };
}

/**
 * Merge two ranked lists by reciprocal rank.
 *
 * @param {{ vectorHits: object[], keywordHits: object[], mode: string }} params
 */
function fuse({ vectorHits, keywordHits, mode }) {
  /** @type {Map<string, object>} */
  const merged = new Map();

  const add = (hit, rank, half) => {
    const existing = merged.get(hit.id) ?? {
      ...hit,
      similarity: null,
      keywordRank: null,
      vectorRank: null,
      fusedScore: 0,
      matchedBy: [],
    };

    existing.fusedScore += 1 / (RRF_K + rank);
    existing.matchedBy.push(half);

    if (half === 'vector') {
      existing.vectorRank = rank;
      existing.similarity = Number(hit.score);
    } else {
      existing.keywordRank = rank;
    }

    merged.set(hit.id, existing);
  };

  vectorHits.forEach((hit, index) => add(hit, index + 1, 'vector'));
  keywordHits.forEach((hit, index) => add(hit, index + 1, 'keyword'));

  const results = [...merged.values()];

  /*
   * When only one half ran, its own order is the answer. Fusing a single list
   * with itself reproduces that order, but sorting by a fused score would then
   * discard the similarity ordering for ties — so the single-half case is left
   * alone deliberately.
   */
  if (mode === 'vector') return results.sort((a, b) => b.similarity - a.similarity);
  if (mode === 'keyword') return results.sort((a, b) => b.keywordRank - a.keywordRank).reverse();

  return results.sort((a, b) => b.fusedScore - a.fusedScore);
}

/** What a caller sees. Shaped for a citation, because that is what it becomes. */
function shapePassage(hit) {
  return {
    id: hit.id,
    content: hit.content,
    // Everything a citation needs, so the answer can say where it came from
    // rather than only that it came from somewhere.
    source: {
      id: hit.dataSourceId,
      name: hit.sourceName,
      type: hit.sourceType,
      url: hit.sourceUrl ?? hit.metadata?.url ?? null,
      page: hit.page,
      section: hit.section,
      slide: hit.metadata?.slide ?? null,
      sheet: hit.metadata?.sheet ?? null,
    },
    similarity: hit.similarity === null ? null : Number(hit.similarity.toFixed(4)),
    matchedBy: [...new Set(hit.matchedBy)],
    tokenCount: hit.tokenCount,
  };
}

/**
 * A one-line citation for a passage — "handbook.pdf, page 12".
 *
 * Kept here rather than in the UI because Phase 18 puts it into a prompt, and
 * the model's citation and the screen's citation must be the same string.
 *
 * @param {object} passage
 */
export function citationFor(passage) {
  const { name, page, section, slide, sheet, url } = passage.source;
  const parts = [];

  if (page) parts.push(`page ${page}`);
  else if (slide) parts.push(`slide ${slide}`);
  else if (sheet) parts.push(`the ${sheet} sheet`);
  else if (section) parts.push(section);

  const where = parts.length > 0 ? `, ${parts.join(', ')}` : '';
  return url ? `${name}${where} (${url})` : `${name}${where}`;
}
