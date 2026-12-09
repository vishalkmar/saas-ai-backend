import { extractText, getDocumentProxy, getMeta } from 'unpdf';

import { DocumentBuilder } from './parsed-document.js';
import { ParseError } from './parse-error.js';

/**
 * PDF text extraction (module 14.01).
 *
 * ## Pages are kept apart
 *
 * `unpdf` will happily merge every page into one string. It is not used that
 * way, because the page number is the single most useful thing a PDF can tell
 * us: it is what makes a citation checkable. "Your handbook says returns are 30
 * days" is an assertion; "your handbook, page 12" is something the reader can
 * go and look at.
 *
 * ## What this cannot do
 *
 * A PDF that is a photograph of a page contains no text, and no amount of PDF
 * parsing will find any. That is OCR, and it is Phase 15's job. A file like
 * that is detected here and reported as a warning with a real explanation,
 * rather than being ingested as an empty document that quietly makes the agent
 * worse.
 */

/** Below this, a "document" is almost certainly scanned images. */
const MIN_CHARS_PER_PAGE = 12;

/**
 * @param {Buffer} buffer
 * @param {{ filename?: string }} [context]
 * @returns {Promise<import('./parsed-document.js').ParsedDocument>}
 */
export async function parsePdf(buffer, { filename } = {}) {
  const builder = new DocumentBuilder('PDF');

  let pdf;
  try {
    /*
     * Security phase (CVE-2024-4367): pdf.js could be made to run attacker
     * JavaScript through a crafted font, by compiling glyph code with
     * `new Function`. Uploaded PDFs are attacker-controlled, so evaluation is
     * off whatever the bundled pdf.js version; nothing here needs it.
     */
    pdf = await getDocumentProxy(new Uint8Array(buffer), { isEvalSupported: false });
  } catch (cause) {
    throw new ParseError('This PDF could not be opened. It may be corrupt or password-protected.', {
      cause,
      permanent: true,
    });
  }

  const [{ totalPages, text: pages }, meta] = await Promise.all([
    extractText(pdf, { mergePages: false }),
    getMeta(pdf).catch(() => null),
  ]);

  builder.withTitle(meta?.info?.Title || stripExtension(filename)).withMeta({
    pageCount: totalPages,
    author: meta?.info?.Author || null,
    producer: meta?.info?.Producer || null,
  });

  let charactersFound = 0;
  let emptyPages = 0;

  pages.forEach((pageText, index) => {
    const page = index + 1;
    const trimmed = String(pageText ?? '').trim();

    charactersFound += trimmed.length;
    if (trimmed.length < MIN_CHARS_PER_PAGE) {
      emptyPages += 1;
      return;
    }

    for (const paragraph of splitParagraphs(trimmed)) {
      builder.add({ ...classify(paragraph), text: paragraph, page });
    }
  });

  if (charactersFound === 0) {
    throw new ParseError(
      'No text could be read from this PDF. If it is a scan or a photograph, the text is an image — ' +
        'image reading is not enabled on this deployment yet.',
      { permanent: true },
    );
  }

  if (emptyPages > 0) {
    builder.warn(
      `${emptyPages} of ${totalPages} ${emptyPages === 1 ? 'page has' : 'pages have'} no readable text. ` +
        'Those pages are probably scans or images.',
    );
  }

  return builder.build();
}

/**
 * Rebuild paragraphs from rendered lines.
 *
 * ## The trap
 *
 * A PDF has no paragraphs. Extraction gives one string per *rendered* line, so
 * a sentence that wrapped arrives as three fragments and a blank line between
 * paragraphs may not appear at all.
 *
 * Splitting on blank lines therefore turns an entire page into one block — and
 * with it the running footer, the page number and the heading, all fused into
 * the body text where nothing downstream can recognise or remove them.
 *
 * Joining every line is equally wrong: "Refund Policy" and the sentence under
 * it become one line, and the heading is gone.
 *
 * ## The rule
 *
 * A line continues the previous one when the previous line **looks like it ran
 * out of room**: it does not end in sentence punctuation, and it is long enough
 * to have been wrapped rather than deliberately short. Anything else starts a
 * new block, which is what keeps headings, footers and page numbers separable.
 */
function splitParagraphs(pageText) {
  const lines = pageText
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);

  const blocks = [];

  for (const line of lines) {
    const previous = blocks.at(-1);

    if (previous !== undefined && continues(previous, line)) {
      // "custo-\nmer" is one word. Joining with a space makes it two, and no
      // search will ever match either half.
      blocks[blocks.length - 1] = previous.endsWith('-')
        ? previous.slice(0, -1) + line
        : `${previous} ${line}`;
      continue;
    }

    blocks.push(line);
  }

  return blocks;
}

/** Wide enough to have wrapped rather than to have ended on purpose. */
const WRAP_WIDTH = 55;

function continues(previous, line) {
  if (previous.length < WRAP_WIDTH && !previous.endsWith('-')) return false;
  if (/[.!?:;]["')\]]?$/.test(previous)) return false;

  // A new bullet, a new numbered clause, or a heading-shaped line is its own
  // block however the line above it ended.
  if (/^(?:[-•‣▪*]|\d+[.)]\s|\(\w\)\s)/.test(line)) return false;

  return true;
}

/**
 * A guess at whether a line is a heading, from shape alone.
 *
 * A PDF carries no structure — every line is just glyphs at coordinates — so
 * this is heuristic and deliberately conservative. Being wrong in the "heading"
 * direction damages the section path attached to every following chunk, so a
 * line has to look quite unlike prose before it is promoted.
 */
/**
 * What a line is, from its shape alone.
 *
 * A PDF carries no structure — every line is glyphs at coordinates — so this is
 * a guess, and the order of the checks is the substance of it.
 *
 * **Headings are tested before list items**, because `2. Exchanges` and
 * `2. Fill in the form and post it.` are the same pattern and different things.
 * What separates them is that a heading is short and does not end in
 * punctuation; testing for a leading number first would file every numbered
 * heading in the document as a bullet, and the section path would stay empty
 * for the whole file.
 */
function classify(text) {
  // Long, or ending in a full stop: prose, whatever else it looks like.
  if (text.length > 90 || /[.!?]["')\]]?$/.test(text)) return { kind: 'paragraph' };

  const numbered = /^(\d+(?:\.\d+)*)\.?\s+\S/.exec(text);
  const named = /^(?:chapter|section|part|appendix|annex)\s+\S/i.test(text);
  const shouting = text === text.toUpperCase() && /[A-Z]{3}/.test(text) && text.length < 60;

  if (numbered || named || shouting) {
    // "3.2.1" is a level-3 heading. Counting the dots is the only depth signal
    // a PDF offers; anything else is level 1.
    const depth = (numbered?.[1].match(/\./g)?.length ?? 0) + 1;
    return { kind: 'heading', level: depth };
  }

  if (/^(?:[-•‣▪*]|\d+[.)]|\(\w\))\s+/.test(text)) return { kind: 'list_item' };

  /*
   * A short Title Case line with no terminal punctuation — "Refund Policy",
   * "Shipping and Delivery". This is the commonest heading shape in a real
   * document and the one worth some risk to catch.
   *
   * The risk is a name or an address line being promoted. That costs a
   * slightly wrong section path on the passages beneath it; missing it costs
   * every passage in the document its section path. Requiring two or more
   * words, and excluding anything with the punctuation a footer carries, keeps
   * the false positives to things that read like headings anyway.
   */
  const words = text.split(/\s+/);
  if (words.length >= 2 && words.length <= 8 && text.length <= 60 && !/[|©:,]/.test(text)) {
    const capitalised = words.filter((word) => /^[A-Z]/.test(word)).length;
    if (capitalised >= Math.ceil(words.length * 0.6)) return { kind: 'heading', level: 1 };
  }

  return { kind: 'paragraph' };
}

function stripExtension(filename) {
  return filename ? filename.replace(/\.[^.]+$/, '') : null;
}
