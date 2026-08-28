import { parseDocx } from './docx.parser.js';
import { parseHtml } from './html.parser.js';
import { parseImage } from './image.parser.js';
import { parseAudio, parseVideo } from './media.parser.js';
import { ParseError } from './parse-error.js';
import { parsePdf } from './pdf.parser.js';
import { parsePptx } from './pptx.parser.js';
import { parseCsv, parseXlsx } from './tabular.parser.js';
import { parseText } from './text.parser.js';

export { ParseError } from './parse-error.js';
export { cleanDocument } from './clean.js';
export { chunkDocument } from './chunk.js';
export { extractLinks, htmlToBlocks, parseHtml } from './html.parser.js';
export { DocumentBuilder, toPlainText } from './parsed-document.js';

/**
 * Which parser reads which type.
 *
 * Keyed on `DataSourceType`, which `src/config/upload-types.js` already decided
 * from the file's extension at upload time. Deciding again here — from the
 * bytes, or the name, or the MIME type — would be a second opinion that can
 * disagree with the first, and the row already records what we told the
 * customer we thought their file was.
 *
 * A type with no parser is not an error in the code; it is a format this phase
 * does not read yet. `IMAGE`, `AUDIO` and `VIDEO` arrive in Phase 15, and
 * `WEBPAGE` in Phase 16. Saying so plainly is better than a generic failure.
 */
const PARSERS = {
  PDF: parsePdf,
  DOCX: parseDocx,
  XLSX: parseXlsx,
  CSV: parseCsv,
  PPTX: parsePptx,
  RAW_TEXT: parseText,
  IMAGE: parseImage,
  AUDIO: parseAudio,
  VIDEO: parseVideo,
  HTML_SNIPPET: parseHtml,
  /*
   * `WEBPAGE` is absent on purpose. A crawl fetches many pages over minutes;
   * it is not a buffer to parse, so `parsing.service.js` handles that type
   * before it reaches this registry. Listing it here with a parser that
   * ignored its buffer would be a lie about what the registry means.
   */
};

/** Which phase will handle the formats this one does not. */
const COMING_LATER = {};

/** @param {string} type */
export function hasParser(type) {
  return Boolean(PARSERS[type]);
}

/**
 * Read a file into the shared document format.
 *
 * @param {string} type       a `DataSourceType`
 * @param {Buffer} buffer
 * @param {{ filename?: string }} [context]
 * @returns {Promise<import('./parsed-document.js').ParsedDocument>}
 */
export async function parseDocument(type, buffer, context = {}) {
  const parser = PARSERS[type];

  if (!parser) {
    throw new ParseError(COMING_LATER[type] ?? `${type} files cannot be read yet.`);
  }

  if (!buffer || buffer.length === 0) {
    throw new ParseError('This file is empty.');
  }

  try {
    return await parser(buffer, context);
  } catch (error) {
    /*
     * A message already written for the customer is kept.
     *
     * That covers a parser's own `ParseError` and anything a lower layer
     * marked with `exposeMessage` — "install ffmpeg", "set STT_BASE_URL",
     * "this video has no audio track". Replacing those with a sentence about
     * the file being corrupt sends whoever reads it to the wrong place
     * entirely.
     */
    if (error instanceof ParseError || error?.expose) throw error;

    /*
     * Anything else is a library throwing from inside a malformed file. The
     * customer gets a message about their file; the runner gets `permanent`,
     * because a file that crashes a parser crashes it again in four minutes;
     * and the original travels as `cause` so the log has the real stack.
     */
    throw new ParseError(
      'This file could not be read. It may be corrupt, password-protected, or not really the ' +
        'format its name says it is.',
      { cause: error },
    );
  }
}

export { PARSERS };
