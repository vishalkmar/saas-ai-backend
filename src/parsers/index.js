import { parseDocx } from './docx.parser.js';
import { ParseError } from './parse-error.js';
import { parsePdf } from './pdf.parser.js';
import { parsePptx } from './pptx.parser.js';
import { parseCsv, parseXlsx } from './tabular.parser.js';
import { parseText } from './text.parser.js';

export { ParseError } from './parse-error.js';
export { cleanDocument } from './clean.js';
export { chunkDocument } from './chunk.js';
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
};

/** Which phase will handle the formats this one does not. */
const COMING_LATER = {
  IMAGE: 'Reading text out of images is not enabled on this deployment yet.',
  AUDIO: 'Transcribing audio is not enabled on this deployment yet.',
  VIDEO: 'Transcribing video is not enabled on this deployment yet.',
  WEBPAGE: 'Reading web pages is not enabled on this deployment yet.',
  HTML_SNIPPET: 'Reading pasted HTML is not enabled on this deployment yet.',
};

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
    // A parser's own ParseError already carries a message written for the
    // customer, and re-wrapping it would replace that with something worse.
    if (error instanceof ParseError) throw error;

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
