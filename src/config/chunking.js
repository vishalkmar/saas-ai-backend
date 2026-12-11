/**
 * How each kind of document is cut into passages (module 14.07).
 *
 * ## One size does not fit four formats
 *
 * The default advice — 1000 characters with 200 of overlap — is tuned for
 * flowing prose and is actively wrong for the other three:
 *
 * - A **spreadsheet** row is already a complete fact. Merging rows until a
 *   character budget is reached splits one mid-row and buries the header.
 * - A **slide** is a unit its author already decided on, and its speaker notes
 *   belong with it. Cutting a deck every 1000 characters puts the end of slide
 *   4 and the start of slide 5 in one passage that describes neither.
 * - A **document with headings** has boundaries its author chose. Ignoring them
 *   to hit a character count produces chunks that begin mid-argument.
 *
 * So the strategy is per type, and the shared rule is: **prefer a boundary the
 * author put there over one arithmetic would**.
 *
 * ## Sizes, and why these
 *
 * `targetChars` is a target, not a limit — a chunk runs to the next natural
 * boundary rather than being cut at exactly N. `maxChars` is the hard stop for
 * content with no boundaries at all.
 *
 * Roughly four characters to a token, so 1,200 characters is about 300 tokens:
 * comfortably inside every embedding model's window, and small enough that ten
 * retrieved passages still leave room for the conversation.
 *
 * `overlapChars` exists because a passage answering a question often starts a
 * sentence before the chunk boundary. Overlap is dead weight in a spreadsheet
 * (rows do not continue into each other) and essential in prose.
 */

/**
 * @typedef {object} ChunkStrategy
 * @property {'prose'|'row'|'slide'} mode
 * @property {number} targetChars
 * @property {number} maxChars
 * @property {number} overlapChars
 * @property {boolean} splitOnHeadings  start a new chunk when a heading appears
 * @property {boolean} repeatHeading    put the section path at the top of each chunk
 * @property {number} [rowsPerChunk]    row mode only
 * @property {string} rationale
 */

/** @type {Record<string, ChunkStrategy>} */
export const CHUNK_STRATEGIES = {
  PDF: {
    mode: 'prose',
    targetChars: 1_200,
    maxChars: 2_000,
    overlapChars: 150,
    splitOnHeadings: true,
    repeatHeading: true,
    rationale:
      'Prose with page numbers worth preserving. Headings in a PDF are guessed, so they steer the ' +
      'split without being trusted as hard boundaries.',
  },

  DOCX: {
    mode: 'prose',
    targetChars: 1_200,
    maxChars: 2_000,
    overlapChars: 150,
    splitOnHeadings: true,
    repeatHeading: true,
    rationale:
      'Word headings are real structure, not a guess, so they are the primary boundary and the ' +
      'character target is secondary.',
  },

  RAW_TEXT: {
    mode: 'prose',
    targetChars: 1_000,
    maxChars: 1_800,
    overlapChars: 120,
    splitOnHeadings: true,
    repeatHeading: true,
    rationale: 'Markdown headings are explicit. Plain text falls back to paragraph boundaries.',
  },

  XLSX: {
    mode: 'row',
    targetChars: 1_500,
    maxChars: 2_400,
    // Rows do not continue into one another; overlapping them repeats a whole
    // fact for nothing.
    overlapChars: 0,
    splitOnHeadings: true,
    repeatHeading: true,
    rowsPerChunk: 20,
    rationale:
      'Each row is a complete fact carrying its own header. Rows are grouped, never split, and a ' +
      'new sheet always starts a new chunk.',
  },

  CSV: {
    mode: 'row',
    targetChars: 1_500,
    maxChars: 2_400,
    overlapChars: 0,
    splitOnHeadings: false,
    repeatHeading: false,
    rowsPerChunk: 20,
    rationale: 'As XLSX, without sheets.',
  },

  IMAGE: {
    mode: 'prose',
    // An image produces one screenshot's worth of text or one description.
    // Splitting it is almost always splitting a single coherent thing.
    targetChars: 2_000,
    maxChars: 3_000,
    overlapChars: 0,
    splitOnHeadings: false,
    repeatHeading: true,
    rationale: 'One image is one passage unless its text is unusually long.',
  },

  AUDIO: {
    mode: 'prose',
    /*
     * Larger than prose, because speech is less dense than writing: a minute of
     * talking is far fewer useful words than a minute of reading. Chunks sized
     * for a document would cover twenty seconds of audio each and retrieve
     * fragments of sentences.
     */
    targetChars: 1_800,
    maxChars: 2_600,
    overlapChars: 200,
    splitOnHeadings: false,
    repeatHeading: true,
    rationale:
      'Transcript paragraphs already carry their timestamp. Grouped generously because speech is ' +
      'less information-dense than writing.',
  },

  VIDEO: {
    mode: 'prose',
    targetChars: 1_800,
    maxChars: 2_600,
    overlapChars: 200,
    splitOnHeadings: false,
    repeatHeading: true,
    rationale: 'As audio; on-screen descriptions sit inline with the transcript at their timestamp.',
  },

  WEBPAGE: {
    mode: 'prose',
    targetChars: 1_200,
    maxChars: 2_000,
    overlapChars: 150,
    splitOnHeadings: true,
    repeatHeading: true,
    rationale:
      'Each page in a crawl is a level-1 heading, so splitting on headings keeps one page out of ' +
      "another's passages — and the section path names the page a citation came from.",
  },

  RECORD: {
    mode: 'prose',
    targetChars: 1_500,
    maxChars: 2_400,
    overlapChars: 0,
    splitOnHeadings: true,
    repeatHeading: true,
    rationale:
      'One record from the customer\'s platform (a product, an article, a listing). Usually one passage; ' +
      'the title is repeated on every passage of a long one so each stays attributable.',
  },

  HTML_SNIPPET: {
    mode: 'prose',
    targetChars: 1_200,
    maxChars: 2_000,
    overlapChars: 150,
    splitOnHeadings: true,
    repeatHeading: true,
    rationale: 'As a web page, without the per-page boundaries.',
  },

  PPTX: {
    mode: 'slide',
    targetChars: 1_600,
    maxChars: 2_800,
    overlapChars: 0,
    splitOnHeadings: true,
    repeatHeading: true,
    rationale:
      'One slide per chunk, with its speaker notes attached. The author already decided where this ' +
      'deck divides; a character count would only disagree with them.',
  },
};

/** Anything without its own entry — media types, until Phase 15 gives them one. */
export const DEFAULT_STRATEGY = {
  mode: 'prose',
  targetChars: 1_200,
  maxChars: 2_000,
  overlapChars: 150,
  splitOnHeadings: true,
  repeatHeading: true,
  rationale: 'The general-purpose prose strategy.',
};

/**
 * @param {string} type a `DataSourceType`
 * @returns {ChunkStrategy}
 */
export function strategyFor(type) {
  return CHUNK_STRATEGIES[type] ?? DEFAULT_STRATEGY;
}

/**
 * A rough token count, without a tokeniser.
 *
 * Real tokenisation needs the model's own vocabulary, and the model is not
 * chosen until Phase 17. Four characters per token is the standard
 * approximation for English and is close enough for the two things this number
 * is used for: showing the customer a figure, and keeping chunks inside a
 * window with room to spare. It is **not** used for billing.
 */
export function estimateTokens(text) {
  return Math.ceil(String(text ?? '').length / 4);
}
