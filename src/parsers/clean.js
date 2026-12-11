import { countWords } from './parsed-document.js';

/**
 * Removing what is on every page but says nothing (module 14.06).
 *
 * ## Why bother
 *
 * A 90-page policy document has "Acme Corporation — Confidential" at the top of
 * every page and "Page 14 of 90" at the bottom. Left in, that is 180 blocks of
 * pure noise, and they are worse than merely wasteful:
 *
 * - They are chunked and embedded like everything else, so the index fills with
 *   near-identical vectors that compete with real content for the top-k slots.
 * - "Confidential" appears 90 times, so a question about confidentiality
 *   retrieves the footer rather than the clause that discusses it.
 * - They cost tokens in every chunk they land in, on every query, forever.
 *
 * ## Repetition is the signal, not a pattern list
 *
 * The obvious approach is a list of patterns — "Page N", "Confidential",
 * "©...". It is wrong in both directions: it misses the customer's own footer,
 * and it deletes a genuine sentence about copyright from a legal document.
 *
 * What actually identifies a running header is that **the same short line
 * appears on most of the pages**. That is a property of the document, needs no
 * list, and works in any language. A line that appears on 80% of pages is
 * furniture; a line that appears twice in a 90-page document is content.
 */

/** Below this many pages, repetition means nothing — a 3-page memo can repeat. */
const MIN_PAGES_FOR_DETECTION = 4;

/** A line must be on at least this share of pages to count as furniture. */
const REPETITION_THRESHOLD = 0.6;

/**
 * Furniture is short. A repeated paragraph is a repeated paragraph.
 *
 * Eight words covers what running headers and footers actually contain —
 * "Acme Corporation — Confidential | Page 3 of 90" is eight — while staying
 * below the length of an ordinary sentence. That gap matters because the
 * fingerprint flattens digits: a longer window starts matching body text that
 * differs only in a number ("Total for October 2024 was 1,240"), and deleting
 * those would remove real content from a financial document.
 */
const MAX_FURNITURE_WORDS = 8;

/**
 * @param {import('./parsed-document.js').ParsedDocument} parsed
 * @param {{ removePageNumbers?: boolean }} [options]
 * @returns {import('./parsed-document.js').ParsedDocument}
 */
export function cleanDocument(parsed, { removePageNumbers = true } = {}) {
  const pages = new Set(parsed.blocks.map((block) => block.page).filter(Boolean));
  const furniture =
    pages.size >= MIN_PAGES_FOR_DETECTION ? detectFurniture(parsed.blocks, pages.size) : new Set();

  const kept = [];
  let removed = 0;

  for (const block of parsed.blocks) {
    // Code is kept exactly as it was written.
    if (block.kind === 'code') {
      kept.push(block);
      continue;
    }
    if (removePageNumbers && isPageNumber(block.text)) {
      removed += 1;
      continue;
    }

    if (furniture.has(fingerprint(block))) {
      removed += 1;
      continue;
    }

    const text = tidy(block.text);
    if (!text) {
      removed += 1;
      continue;
    }

    kept.push({ ...block, text });
  }

  /*
   * If cleaning would take almost everything, keep the original.
   *
   * A slide deck where each slide repeats the same one-line agenda, or a form
   * whose every page is identical, can trip repetition detection into deleting
   * the document. Half-emptying somebody's handbook silently is far worse than
   * leaving a footer in it.
   */
  if (parsed.blocks.length > 0 && kept.length < parsed.blocks.length * 0.4) {
    return {
      ...parsed,
      warnings: [
        ...parsed.warnings,
        'Much of this document repeats itself, so nothing was removed as a header or footer.',
      ],
    };
  }

  return {
    ...parsed,
    blocks: kept,
    meta: { ...parsed.meta, blockCount: kept.length, removedBlocks: removed },
    warnings: parsed.warnings,
  };
}

/**
 * Short lines that appear on most pages.
 *
 * Counted per *page*, not per occurrence: a line appearing five times on one
 * page is a list, not a header.
 */
function detectFurniture(blocks, pageCount) {
  /** @type {Map<string, Set<number>>} */
  const seen = new Map();

  for (const block of blocks) {
    if (!block.page) continue;
    if (countWords(block.text) > MAX_FURNITURE_WORDS) continue;

    const key = fingerprint(block);
    if (!key) continue;

    if (!seen.has(key)) seen.set(key, new Set());
    seen.get(key).add(block.page);
  }

  const furniture = new Set();
  for (const [key, onPages] of seen) {
    if (onPages.size / pageCount >= REPETITION_THRESHOLD) furniture.add(key);
  }
  return furniture;
}

/**
 * A comparison key that ignores what changes between pages.
 *
 * "Page 3 of 90" and "Page 4 of 90" are the same furniture, so digits are
 * flattened to a placeholder before comparing. Without that, every page's
 * footer is unique and none of them are ever detected.
 *
 * ## Headings compare verbatim
 *
 * Flattening digits in a heading is destructive in a way that is easy to miss:
 * "2. Refunds", "3. Shipping" and "4. Warranty" all reduce to `# ...`, look
 * like the same line on most pages, and the whole numbered outline of the
 * document is deleted as a running header. The section path then comes from
 * headings that no longer exist in the text.
 *
 * A running header that really is a heading — the document's title at the top
 * of every page — repeats *verbatim*, so comparing headings exactly still
 * catches it while leaving a numbered outline alone.
 */
function fingerprint(block) {
  const text = String(block?.text ?? '').toLowerCase();

  return (block?.kind === 'heading' ? text : text.replace(/\d+/g, '#')).replace(/[^\w#]+/g, ' ').trim();
}

/** A line that is only a page number, in the shapes documents actually use. */
function isPageNumber(text) {
  const trimmed = String(text ?? '').trim();
  if (!trimmed) return true;

  return (
    /^\d{1,4}$/.test(trimmed) ||
    /^[-–—]\s*\d{1,4}\s*[-–—]$/.test(trimmed) ||
    /^(page|p\.?|pg\.?)\s*\d{1,4}(\s*(of|\/)\s*\d{1,4})?$/i.test(trimmed) ||
    /^\d{1,4}\s*(of|\/)\s*\d{1,4}$/i.test(trimmed)
  );
}

/**
 * Tidy what survives.
 *
 * Only things that are unambiguously artefacts of extraction: a bullet
 * character left at the start of a line whose list-ness is already recorded in
 * its kind, and the dotted leaders from a table of contents, which are pure
 * layout and read as noise.
 */
function tidy(text) {
  return String(text ?? '')
    .replace(/^[•‣▪◦·–-]\s+/, '')
    .replace(/\.{4,}\s*\d*$/, '')
    .replace(/\s{2,}/g, ' ')
    .trim();
}
