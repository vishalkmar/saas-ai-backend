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
      // The page a crawled passage came from, not the address the crawl began at.
      url: hit.metadata?.url ?? hit.sourceUrl ?? null,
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

// =============================================================================
//  Code questions (2026-12-10)
// =============================================================================

/**
 * Does the question ask for code, markup or a page's source? English and the
 * Hinglish the owner's customers write ("landing page ka code do").
 */
export function wantsCode(question) {
  return /\b(code|source|html|markup|css|snippet|component|jsx|tsx|template|div|tags?|kod|sorce|sourcecode)\b/i.test(
    String(question ?? ''),
  );
}

const HOME_WORDS = /\b(landing|home|homepage|index|main page|front page|first page)\b/i;

/**
 * The source-code passages that belong with an answer to a code question.
 *
 * Vector search ranks a page's prose above its markup for most questions, so a
 * question like "give me the landing page code" retrieves the landing page's
 * text and none of its HTML. This adds the code passages of the pages the
 * retrieved passages came from — or of the home page, when the question names
 * it — in document order, so the model can quote the real markup.
 *
 * @param {object} params
 * @param {string} params.tenantId
 * @param {string} params.agentId
 * @param {string} params.question
 * @param {Array<object>} params.passages   what retrieval already found
 * @param {number} [params.limit]
 * @returns {Promise<Array<object>>} passages shaped like `retrieve`'s, code only
 */
export async function codePassagesFor({ tenantId, agentId, question, passages, limit = 4 }) {
  if (!wantsCode(question)) return [];

  const agent = await prisma.agent.findFirst({
    where: { id: agentId, tenantId, deletedAt: null },
    select: { embeddingVersion: true },
  });
  if (!agent) return [];

  const already = new Set(passages.map((passage) => passage.id));
  const urls = [...new Set(passages.map((passage) => passage.source?.url).filter(Boolean))].slice(0, 3);

  const codeWhere = {
    tenantId,
    agentId,
    // The live index is on the vectors, not the chunk row (whose column keeps
    // the version it was first written at): 2026-12-22.
    embeddings: { some: { version: agent.embeddingVersion } },
    dataSource: { deletedAt: null },
    metadata: { path: ['kind'], equals: 'code' },
  };

  let rows = [];
  if (HOME_WORDS.test(question)) {
    // The home page is the shortest URL of each site; its code goes first.
    const all = await prisma.knowledgeChunk.findMany({
      where: codeWhere,
      select: { metadata: true },
      take: 500,
    });
    const home = all
      .map((row) => row.metadata?.url)
      .filter(Boolean)
      .find((url) => {
        try {
          return ['/', ''].includes(new URL(url).pathname);
        } catch {
          return false;
        }
      });
    if (home) urls.unshift(home);
  }

  for (const url of [...new Set(urls)]) {
    if (rows.length >= limit) break;
    const found = await prisma.knowledgeChunk.findMany({
      where: { ...codeWhere, AND: [{ metadata: { path: ['url'], equals: url } }] },
      include: { dataSource: { select: { name: true, type: true, sourceUrl: true } } },
      orderBy: { chunkIndex: 'asc' },
      take: limit - rows.length,
    });
    rows.push(...found);
  }

  // Pasted HTML has no URL: take the code of the sources the passages came from.
  if (rows.length === 0) {
    const sourceIds = [...new Set(passages.map((passage) => passage.source?.id).filter(Boolean))].slice(0, 2);
    if (sourceIds.length > 0) {
      rows = await prisma.knowledgeChunk.findMany({
        where: { ...codeWhere, dataSourceId: { in: sourceIds } },
        include: { dataSource: { select: { name: true, type: true, sourceUrl: true } } },
        orderBy: { chunkIndex: 'asc' },
        take: limit,
      });
    }
  }

  return rows
    .filter((row) => !already.has(row.id))
    .map((row) =>
      shapePassage({
        id: row.id,
        content: row.content,
        dataSourceId: row.dataSourceId,
        sourceName: row.dataSource?.name,
        sourceType: row.dataSource?.type,
        sourceUrl: row.metadata?.url ?? row.dataSource?.sourceUrl ?? null,
        page: row.page,
        section: row.section,
        metadata: row.metadata,
        similarity: null,
        matchedBy: ['code'],
        tokenCount: row.tokenCount,
      }),
    );
}

// =============================================================================
//  Questions about a whole site (2026-12-22)
// =============================================================================

/**
 * "Show me all the pages", "what is on each page", "list the routes", "sare
 * pages ka content do". Six passages that happen to rank highest cannot answer
 * these; the site map and the start of every page can.
 *
 * @param {string} question
 */
export function wantsOverview(question) {
  const text = String(question ?? '');
  return (
    /\b(site ?map|how many pages|kitne pages|all (the )?(pages|routes|links|sections))\b/i.test(text) ||
    (/\b(all|every|each|whole|entire|complete|full|list|overview|sab|sabhi|saare|sare|har|poor[ai]|pura)\b/i.test(text) &&
      /\b(pages?|routes?|sections?|links?|menus?|website|site|content|urls?|islands?|hotels?|packages?|products?|services?|blogs?|posts?|articles?|tours?|excursions?|courses?|plans?)\b/i.test(text))
  );
}

/**
 * The site map of every crawled site, then the opening passage of each page —
 * in page order, at most `pages` of them, never one retrieval already found.
 *
 * @param {object} params
 * @param {string} params.tenantId
 * @param {string} params.agentId
 * @param {string} params.question
 * @param {Array<object>} params.passages
 * @param {number} [params.pages]
 * @returns {Promise<Array<object>>}
 */
export async function overviewPassagesFor({ tenantId, agentId, question, passages, pages = 20 }) {
  if (!wantsOverview(question)) return [];

  const agent = await prisma.agent.findFirst({
    where: { id: agentId, tenantId, deletedAt: null },
    select: { embeddingVersion: true },
  });
  if (!agent) return [];

  const where = {
    tenantId,
    agentId,
    // The live index is on the vectors, not the chunk row (whose column keeps
    // the version it was first written at): 2026-12-22.
    embeddings: { some: { version: agent.embeddingVersion } },
    dataSource: { deletedAt: null, type: 'WEBPAGE' },
  };
  const include = { dataSource: { select: { name: true, type: true, sourceUrl: true } } };

  const siteMaps = await prisma.knowledgeChunk.findMany({
    where: { ...where, section: { contains: 'Site map of' } },
    include,
    orderBy: [{ dataSourceId: 'asc' }, { chunkIndex: 'asc' }],
    take: 6,
  });

  // The first prose passage of each page, by the page each passage records.
  const outline = await prisma.knowledgeChunk.findMany({
    where,
    select: { id: true, metadata: true, section: true },
    orderBy: [{ dataSourceId: 'asc' }, { chunkIndex: 'asc' }],
    take: 4000,
  });
  const firstOfPage = new Map();
  for (const row of outline) {
    const url = row.metadata?.url;
    if (!url || row.metadata?.kind === 'code' || row.section?.includes('Site map of')) continue;
    if (!firstOfPage.has(url)) firstOfPage.set(url, row.id);
    if (firstOfPage.size >= pages) break;
  }
  const heads = await prisma.knowledgeChunk.findMany({
    where: { id: { in: [...firstOfPage.values()] } },
    include,
  });
  const order = new Map([...firstOfPage.values()].map((id, index) => [id, index]));
  heads.sort((a, b) => order.get(a.id) - order.get(b.id));

  const already = new Set(passages.map((passage) => passage.id));
  return [...siteMaps, ...heads]
    .filter((row) => !already.has(row.id))
    .map((row) =>
      shapePassage({
        id: row.id,
        content: row.content,
        dataSourceId: row.dataSourceId,
        sourceName: row.dataSource?.name,
        sourceType: row.dataSource?.type,
        sourceUrl: row.metadata?.url ?? row.dataSource?.sourceUrl ?? null,
        page: row.page,
        section: row.section,
        metadata: row.metadata,
        similarity: null,
        matchedBy: ['overview'],
        tokenCount: row.tokenCount,
      }),
    );
}

/**
 * How much room an answer gets. A whole-site or code question needs a long
 * answer; everything else keeps the agent's own setting (at least 2,048, so a
 * detailed answer is not cut off mid-list).
 *
 * @param {string} question
 * @param {{ maxTokens: number }} config
 */
export function answerTokens(question, config) {
  if (wantsOverview(question)) return Math.max(config.maxTokens, 4096);
  if (wantsCode(question)) return Math.max(config.maxTokens, 3072);
  return Math.max(config.maxTokens, 2048);
}

/**
 * The page a question is about — the home page ("landing page", "home page")
 * or a route it names ("/transfers") — passage by passage in page order
 * (2026-12-22). Search ranks a page's link list above its banner and sections
 * for "what is on the landing page"; reading the page itself answers it.
 *
 * @returns {Promise<Array<object>>}
 */
export async function pagePassagesFor({ tenantId, agentId, question, passages, limit = 8 }) {
  const text = String(question ?? '');
  const route = /(?:^|\s)(\/[\w-]+(?:\/[\w-]+)*)/.exec(text)?.[1] ?? null;
  if (!route && !HOME_WORDS.test(text)) return [];

  const agent = await prisma.agent.findFirst({
    where: { id: agentId, tenantId, deletedAt: null },
    select: { embeddingVersion: true },
  });
  if (!agent) return [];

  const where = {
    tenantId,
    agentId,
    // The live index is on the vectors, not the chunk row (whose column keeps
    // the version it was first written at): 2026-12-22.
    embeddings: { some: { version: agent.embeddingVersion } },
    dataSource: { deletedAt: null, type: 'WEBPAGE' },
  };
  const outline = await prisma.knowledgeChunk.findMany({
    where,
    select: { id: true, metadata: true, section: true },
    orderBy: [{ dataSourceId: 'asc' }, { chunkIndex: 'asc' }],
    take: 4000,
  });
  const pathOf = (url) => {
    try {
      return new URL(url).pathname.replace(/\/+$/, '') || '/';
    } catch {
      return null;
    }
  };
  const wanted = route ? route.replace(/\/+$/, '') : '/';
  const ids = outline
    .filter((row) => row.metadata?.kind !== 'code' && !row.section?.includes('Site map of'))
    .filter((row) => pathOf(row.metadata?.url) === wanted)
    .slice(0, limit)
    .map((row) => row.id);
  if (ids.length === 0) return [];

  const rows = await prisma.knowledgeChunk.findMany({
    where: { id: { in: ids } },
    include: { dataSource: { select: { name: true, type: true, sourceUrl: true } } },
    orderBy: { chunkIndex: 'asc' },
  });
  const already = new Set(passages.map((passage) => passage.id));
  return rows
    .filter((row) => !already.has(row.id))
    .map((row) =>
      shapePassage({
        id: row.id,
        content: row.content,
        dataSourceId: row.dataSourceId,
        sourceName: row.dataSource?.name,
        sourceType: row.dataSource?.type,
        sourceUrl: row.metadata?.url ?? row.dataSource?.sourceUrl ?? null,
        page: row.page,
        section: row.section,
        metadata: row.metadata,
        similarity: null,
        matchedBy: ['page'],
        tokenCount: row.tokenCount,
      }),
    );
}
