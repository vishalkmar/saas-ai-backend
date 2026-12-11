/**
 * The one shape every parser produces (module 14.05).
 *
 * ## Why blocks and not a string
 *
 * The obvious intermediate format is "the text of the document". It is also the
 * wrong one, because it throws away precisely what makes the next step good.
 *
 * Chunking a PDF well means not splitting mid-sentence and knowing which page a
 * passage came from. Chunking a spreadsheet well means keeping a row intact and
 * repeating the header on every chunk. Chunking a deck well means one slide at
 * a time, with its speaker notes attached. None of that is recoverable from a
 * string, and all of it is trivial from a list of typed blocks.
 *
 * It matters at answer time too, not just at ingest: a citation that can say
 * "page 4" or "the Pricing sheet, row 118" is worth far more to the person
 * reading the agent's answer than one that can only say "your handbook".
 *
 * ## Blocks
 *
 * | kind        | carries                                    |
 * | ----------- | ------------------------------------------ |
 * | `heading`   | `level` (1–6), starts a new section        |
 * | `paragraph` | ordinary prose                             |
 * | `list_item` | prose, but its own line                    |
 * | `table_row` | `cells`, plus the sheet/table it came from |
 * | `notes`     | speaker notes, kept apart from slide text  |
 * | `code`      | source/markup, `language`; whitespace kept |
 *
 * Every block may carry `page`, `sheet`, `slide` and `section` — whichever its
 * format actually knows. A parser must never invent one to look complete.
 */

/**
 * @typedef {object} Block
 * @property {'heading'|'paragraph'|'list_item'|'table_row'|'notes'|'code'} kind
 * @property {string} text
 * @property {number} [level]      heading depth, 1–6
 * @property {string[]} [cells]    table_row only, before joining
 * @property {number} [page]       1-based
 * @property {number} [slide]      1-based
 * @property {string} [sheet]
 * @property {number} [row]        1-based, within the sheet
 * @property {string} [section]    the heading path above it, filled in by the builder
 */

/**
 * @typedef {object} ParsedDocument
 * @property {string} type          the `DataSourceType` this came from
 * @property {string|null} title
 * @property {Block[]} blocks
 * @property {object} meta
 * @property {string[]} warnings    things a person should know, that are not failures
 */

/**
 * Collects blocks and works out what each one belongs to.
 *
 * Parsers push in document order and say nothing about sections; the builder
 * tracks the heading trail, because every parser doing it itself is four
 * chances to do it differently.
 */
export class DocumentBuilder {
  /** @param {string} type */
  constructor(type) {
    this.type = type;
    this.title = null;
    /** @type {Block[]} */
    this.blocks = [];
    this.meta = {};
    /** @type {string[]} */
    this.warnings = [];
    /** @type {string[]} */
    this._headingTrail = [];
  }

  /**
   * @param {Block} block
   * @returns {this}
   */
  add(block) {
    // Code keeps its indentation and line breaks: collapsed onto one line it
    // is no longer the code anybody asked for.
    if (block.kind === 'code') {
      const code = String(block.text ?? '').replace(/\r\n?/g, '\n').replace(/^\n+|\s+$/g, '');
      if (!code) return this;
      const section = this._sectionPath();
      this.blocks.push({ ...block, text: code, ...(section ? { section } : {}) });
      return this;
    }

    const text = normaliseWhitespace(block.text);

    // Empty blocks are dropped here rather than by every caller. A PDF page of
    // scanned images produces hundreds of them.
    if (!text) return this;

    if (block.kind === 'heading') {
      const level = clampLevel(block.level);
      this._headingTrail.length = Math.max(0, level - 1);
      this._headingTrail[level - 1] = text;

      // The first heading becomes the title unless the format's own metadata
      // gave us a better one.
      this.title ??= text;

      this.blocks.push({ ...block, text, level, section: this._sectionPath() });
      return this;
    }

    const section = this._sectionPath();
    this.blocks.push({ ...block, text, ...(section ? { section } : {}) });
    return this;
  }

  /** @param {string} message */
  warn(message) {
    if (message && !this.warnings.includes(message)) this.warnings.push(message);
    return this;
  }

  /** @param {object} meta */
  withMeta(meta) {
    this.meta = { ...this.meta, ...meta };
    return this;
  }

  /** @param {string|null|undefined} title */
  withTitle(title) {
    const clean = normaliseWhitespace(title ?? '');
    if (clean) this.title = clean;
    return this;
  }

  /**
   * The heading path, joined — "Refunds › Exceptions".
   *
   * The whole path, not just the nearest heading: "Exceptions" on its own is
   * useless as a citation, and a retrieved passage that says where it sits in
   * the document is one somebody can actually go and check.
   */
  _sectionPath() {
    return this._headingTrail.filter(Boolean).join(' › ');
  }

  /** @returns {ParsedDocument} */
  build() {
    return {
      type: this.type,
      title: this.title,
      blocks: this.blocks,
      meta: {
        ...this.meta,
        blockCount: this.blocks.length,
        wordCount: this.blocks.reduce((sum, block) => sum + countWords(block.text), 0),
        characterCount: this.blocks.reduce((sum, block) => sum + block.text.length, 0),
      },
      warnings: this.warnings,
    };
  }
}

/*
 * The invisible characters below are written as escapes on purpose.
 *
 * Typed literally they are indistinguishable from an ordinary space in every
 * editor and every diff, so a well-meaning re-format or a copy-paste through a
 * chat window silently turns the guard into a no-op — and nothing fails, the
 * hashes just quietly start disagreeing.
 */
const NON_BREAKING_SPACE = /\u00A0/g;
/** Zero-width space, ZWNJ, ZWJ, and a BOM that ended up mid-document. */
const ZERO_WIDTH = /[\u200B-\u200D\uFEFF]/g;
const SOFT_HYPHEN = /\u00AD/g;

/**
 * Collapse runs of whitespace, but leave the text otherwise intact.
 *
 * PDF extraction in particular is full of non-breaking spaces, soft hyphens and
 * zero-width joiners. They are invisible on screen and break every later string
 * comparison — including the content hash that decides whether a chunk has
 * changed, which is the difference between re-embedding nothing and
 * re-embedding an entire document on every run.
 */
export function normaliseWhitespace(value) {
  return String(value ?? '')
    .replace(NON_BREAKING_SPACE, ' ')
    .replace(ZERO_WIDTH, '')
    .replace(SOFT_HYPHEN, '')
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .trim();
}

export function countWords(text) {
  const trimmed = String(text ?? '').trim();
  return trimmed ? trimmed.split(/\s+/).length : 0;
}

function clampLevel(level) {
  const value = Number(level);
  if (!Number.isFinite(value)) return 1;
  return Math.min(6, Math.max(1, Math.round(value)));
}

/** Render a document back to plain text — for previews and for debugging. */
export function toPlainText(parsed) {
  return parsed.blocks
    .map((block) => (block.kind === 'heading' ? `\n${'#'.repeat(block.level)} ${block.text}` : block.text))
    .join('\n')
    .trim();
}
