import { createHash } from 'node:crypto';

import { estimateTokens, strategyFor } from '../config/chunking.js';

/**
 * Cutting a parsed document into passages.
 *
 * The strategy comes from `src/config/chunking.js`; this file applies it. The
 * three modes share one rule — **never split a block** — because a block is
 * already the smallest unit its format considers complete. A row, a paragraph,
 * a bullet: cutting one in half produces two passages, neither of which says
 * anything.
 *
 * The single exception is a block longer than `maxChars` on its own, which is
 * split on sentence boundaries. A 6,000-character paragraph does exist, and
 * refusing to divide it would produce a chunk no embedding model will accept.
 */

/**
 * @typedef {object} Chunk
 * @property {number} index
 * @property {string} content
 * @property {string} contentHash
 * @property {number} tokenCount
 * @property {number|null} page
 * @property {string|null} section
 * @property {object} metadata
 */

/**
 * @param {import('./parsed-document.js').ParsedDocument} parsed
 * @returns {Chunk[]}
 */
export function chunkDocument(parsed) {
  const strategy = strategyFor(parsed.type);

  const groups =
    strategy.mode === 'row'
      ? groupRows(parsed.blocks, strategy)
      : strategy.mode === 'slide'
        ? groupSlides(parsed.blocks, strategy)
        : groupProse(parsed.blocks, strategy);

  return groups
    .map((group, index) => finalise(group, index, strategy))
    .filter((chunk) => chunk.content.length > 0);
}

// -----------------------------------------------------------------------------
//  Prose: PDF, DOCX, text
// -----------------------------------------------------------------------------

function groupProse(blocks, strategy) {
  const groups = [];
  let current = [];
  let length = 0;

  const flush = () => {
    if (current.length > 0) groups.push(current);
    current = [];
    length = 0;
  };

  for (const block of blocks) {
    /*
     * Code is its own passage (2026-12-10), never mixed with prose and never
     * overlapped: a passage that is half a paragraph and half a `<div>` is
     * neither. Long code is cut on line boundaries into numbered parts.
     */
    if (block.kind === 'code') {
      flush();
      const parts = splitCode(block.text, CODE_PART_CHARS);
      parts.forEach((text, i) => groups.push([{ ...block, text, part: i + 1, parts: parts.length }]));
      continue;
    }

    /*
     * A heading starts a new passage — but only if the passage so far contains
     * something other than headings.
     *
     * `Refund Policy` followed by `Exceptions` is a title and its subtitle, not
     * two sections. Splitting between them produces a chunk whose entire
     * content is `# Refund Policy`: it costs an embedding, occupies a slot in
     * every top-k result, and answers nothing.
     */
    const hasBody = current.some((b) => b.kind !== 'heading');
    if (strategy.splitOnHeadings && block.kind === 'heading' && hasBody) flush();

    for (const piece of splitIfHuge(block, strategy.maxChars)) {
      current.push(piece);
      length += piece.text.length;

      if (length >= strategy.targetChars) {
        flush();

        /*
         * Overlap: carry the tail of what we just closed into the next passage.
         *
         * A sentence that answers the question often begins just before the
         * boundary. Without overlap that answer is split across two chunks and
         * neither retrieves well.
         */
        if (strategy.overlapChars > 0) {
          const tail = takeTail(groups.at(-1), strategy.overlapChars);
          current = tail;
          length = tail.reduce((sum, b) => sum + b.text.length, 0);
        }
      }
    }
  }

  flush();
  return groups;
}

/** Code passages are larger than prose ones: a component is not a sentence. */
export const CODE_PART_CHARS = 3_500;

/** Cut code on line boundaries into pieces no longer than `max`. */
export function splitCode(code, max) {
  const parts = [];
  let current = '';
  for (const line of String(code).split('\n')) {
    // A single line longer than the budget (minified markup) is cut on tag ends.
    const pieces = line.length > max ? line.split(/(?<=>)/) : [line];
    for (const piece of pieces) {
      if (current && current.length + piece.length + 1 > max) {
        parts.push(current);
        current = '';
      }
      // Pieces of one long line rejoin with nothing between them; lines with a newline.
      const joiner = pieces.length > 1 ? '' : '\n';
      current += (current ? joiner : '') + piece;
      while (current.length > max) {
        parts.push(current.slice(0, max));
        current = current.slice(max);
      }
    }
  }
  if (current.trim()) parts.push(current);
  return parts;
}

/** The last blocks of a group, up to a character budget. */
function takeTail(group, budget) {
  if (!group) return [];

  const tail = [];
  let taken = 0;

  for (let i = group.length - 1; i >= 0; i -= 1) {
    // Never carry the whole group forward, or a document of one long block
    // would repeat it endlessly.
    if (i === 0 && tail.length > 0) break;
    if (taken + group[i].text.length > budget) break;

    tail.unshift(group[i]);
    taken += group[i].text.length;
  }

  return tail;
}

// -----------------------------------------------------------------------------
//  Rows: XLSX, CSV
// -----------------------------------------------------------------------------

function groupRows(blocks, strategy) {
  const groups = [];
  let current = [];
  let length = 0;
  let sheet = null;

  const flush = () => {
    if (current.length > 0) groups.push(current);
    current = [];
    length = 0;
  };

  for (const block of blocks) {
    // A sheet boundary always ends a chunk. Rows from two different sheets in
    // one passage describe two different things.
    if (block.sheet && block.sheet !== sheet) {
      flush();
      sheet = block.sheet;
    }

    if (block.kind === 'heading') {
      flush();
      current.push(block);
      continue;
    }

    current.push(block);
    length += block.text.length;

    const rowsHere = current.filter((b) => b.kind === 'table_row').length;
    if (rowsHere >= (strategy.rowsPerChunk ?? 20) || length >= strategy.targetChars) flush();
  }

  flush();
  return groups;
}

// -----------------------------------------------------------------------------
//  Slides: PPTX
// -----------------------------------------------------------------------------

function groupSlides(blocks, strategy) {
  const groups = [];
  let current = [];
  let slide = null;

  const flush = () => {
    if (current.length > 0) groups.push(current);
    current = [];
  };

  for (const block of blocks) {
    if (block.slide !== slide) {
      flush();
      slide = block.slide;
    }

    current.push(block);

    // A slide with unusually long notes still has to fit. Splitting within one
    // slide is the lesser evil against a chunk no model will take.
    const length = current.reduce((sum, b) => sum + b.text.length, 0);
    if (length >= strategy.maxChars) flush();
  }

  flush();
  return groups;
}

// -----------------------------------------------------------------------------

/**
 * A block too long to be a chunk, cut on sentence ends.
 *
 * Splitting on characters would cut mid-word; splitting on sentences keeps each
 * piece readable. A "sentence" here is deliberately crude — the alternative is
 * a sentence tokeniser, and the cost of getting one boundary wrong is a
 * slightly odd chunk, not a wrong answer.
 */
function splitIfHuge(block, maxChars) {
  if (block.text.length <= maxChars) return [block];

  const pieces = [];
  let buffer = '';

  for (const sentence of block.text.split(/(?<=[.!?])\s+/)) {
    if (buffer && buffer.length + sentence.length > maxChars) {
      pieces.push({ ...block, text: buffer.trim() });
      buffer = '';
    }

    // One sentence longer than the whole budget: cut it on whitespace, which is
    // at least not mid-word.
    if (sentence.length > maxChars) {
      for (const part of hardWrap(sentence, maxChars)) pieces.push({ ...block, text: part });
      continue;
    }

    buffer += (buffer ? ' ' : '') + sentence;
  }

  if (buffer.trim()) pieces.push({ ...block, text: buffer.trim() });
  return pieces;
}

function hardWrap(text, maxChars) {
  const parts = [];
  let line = '';

  for (const word of text.split(/\s+/)) {
    if (line.length + word.length + 1 > maxChars) {
      parts.push(line);
      line = '';
    }
    line += (line ? ' ' : '') + word;
  }

  if (line) parts.push(line);
  return parts;
}

/** Render one group of blocks into the chunk that gets stored. */
function finalise(group, index, strategy) {
  /*
   * The section of the first block that is not a heading.
   *
   * A group looks like `[H1 Refunds, H2 Exceptions, paragraph…]`, and each
   * heading carries the path *as it stood when that heading was read* — so the
   * H1's own section is just "Refunds". Taking the first block's section would
   * label the passage with the title of the chapter rather than the subsection
   * it is actually in, which is precisely the detail a citation exists to give.
   */
  const section =
    group.find((block) => block.kind !== 'heading' && block.section)?.section ??
    group.at(-1)?.section ??
    null;

  const code = group.length === 1 && group[0].kind === 'code' ? group[0] : null;
  const body = group
    .map((block) => {
      if (block.kind === 'code') {
        const lang = block.language ?? '';
        const label = `Source code (${(lang || 'text').toUpperCase()})${block.url ? ` of ${block.url}` : ''}${block.parts > 1 ? `, part ${block.part} of ${block.parts}` : ''}:`;
        return `${label}\n\`\`\`${lang}\n${block.text}\n\`\`\``;
      }
      // Notes are labelled so the model can tell the slide from what the
      // presenter intended to say over it. Unlabelled, they read as more slide.
      if (block.kind === 'notes') return `Speaker notes: ${block.text}`;
      if (block.kind === 'heading') return `${'#'.repeat(block.level ?? 1)} ${block.text}`;
      return block.text;
    })
    .join('\n');

  /*
   * The section path is repeated at the top of every chunk that has one.
   *
   * A passage retrieved on its own has no context: "within 30 days" means
   * nothing without "Refunds › Exceptions" above it. Repeating it costs a few
   * tokens per chunk and is what makes a mid-document passage usable.
   */
  const heading = strategy.repeatHeading && section && !body.startsWith('#') ? `[${section}]\n` : '';

  const content = `${heading}${body}`.trim();

  const pages = group.map((block) => block.page).filter(Boolean);
  const slides = group.map((block) => block.slide).filter(Boolean);
  const sheets = [...new Set(group.map((block) => block.sheet).filter(Boolean))];
  const rows = group.map((block) => block.row).filter(Boolean);

  return {
    index,
    content,
    // Over the content, so an unchanged passage is recognised on re-ingest and
    // does not need re-embedding. This is what makes re-running a large
    // document cheap instead of a full re-index.
    contentHash: createHash('sha256').update(content).digest('hex'),
    tokenCount: estimateTokens(content),
    page: pages.length > 0 ? Math.min(...pages) : null,
    section,
    metadata: {
      blockCount: group.length,
      ...(code ? { kind: 'code', language: code.language ?? null, part: code.part, parts: code.parts } : {}),
      ...(group.find((block) => block.url)?.url ? { url: group.find((block) => block.url).url } : {}),
      ...(pages.length > 0 ? { pageRange: [Math.min(...pages), Math.max(...pages)] } : {}),
      ...(slides.length > 0 ? { slide: slides[0] } : {}),
      ...(sheets.length > 0 ? { sheet: sheets[0] } : {}),
      ...(rows.length > 0 ? { rowRange: [Math.min(...rows), Math.max(...rows)] } : {}),
    },
  };
}
