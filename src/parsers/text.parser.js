import { DocumentBuilder } from './parsed-document.js';
import { ParseError } from './parse-error.js';

/**
 * Plain text and Markdown.
 *
 * Markdown is not converted to HTML and back. `#` already *is* a heading level,
 * `-` already is a list item, and a blank line already is a paragraph boundary
 * — running it through a Markdown library would produce HTML that this file
 * would then have to walk back into exactly these blocks.
 *
 * A `.txt` file goes through the same path. Somebody who wrote `## Refunds` in
 * a text file meant it as a heading, and honouring it costs nothing.
 */

/**
 * @param {Buffer} buffer
 * @param {{ filename?: string }} [context]
 * @returns {Promise<import('./parsed-document.js').ParsedDocument>}
 */
export async function parseText(buffer, { filename } = {}) {
  const builder = new DocumentBuilder('RAW_TEXT');
  const text = stripBom(buffer.toString('utf8'));

  if (!text.trim()) throw new ParseError('This file is empty.');

  /*
   * A binary file renamed to .txt decodes into replacement characters. Ingesting
   * it would fill the index with rubbish that retrieves against nothing, so it
   * is rejected with an explanation rather than accepted.
   */
  const replacementRatio = (text.match(/�/g) ?? []).length / text.length;
  if (replacementRatio > 0.05) {
    throw new ParseError(
      'This file does not appear to be text. If it was saved in another encoding, re-save it as UTF-8.',
    );
  }

  let inCodeFence = false;
  let paragraph = [];

  const flush = () => {
    if (paragraph.length === 0) return;
    builder.add({ kind: 'paragraph', text: paragraph.join(' ') });
    paragraph = [];
  };

  for (const rawLine of text.split(/\r\n?|\n/)) {
    const line = rawLine.trimEnd();

    /*
     * Inside a fenced code block every line is kept as-is. A hash in a shell
     * snippet is a comment, not a heading, and treating it as one would drop a
     * false section boundary into the middle of an example.
     */
    if (/^\s*```/.test(line)) {
      flush();
      inCodeFence = !inCodeFence;
      continue;
    }
    if (inCodeFence) {
      if (line.trim()) builder.add({ kind: 'paragraph', text: line });
      continue;
    }

    if (!line.trim()) {
      flush();
      continue;
    }

    const heading = /^(#{1,6})\s+(.*)$/.exec(line);
    if (heading) {
      flush();
      builder.add({ kind: 'heading', level: heading[1].length, text: heading[2] });
      continue;
    }

    // Setext headings: a line underlined with === or ---.
    if (/^(=+|-{3,})$/.test(line.trim()) && paragraph.length === 1) {
      builder.add({ kind: 'heading', level: line.trim()[0] === '=' ? 1 : 2, text: paragraph[0] });
      paragraph = [];
      continue;
    }

    const listItem = /^\s*(?:[-*+]|\d+[.)])\s+(.*)$/.exec(line);
    if (listItem) {
      flush();
      builder.add({ kind: 'list_item', text: listItem[1] });
      continue;
    }

    paragraph.push(line.trim());
  }

  flush();

  // A markdown file that starts with `# Guide` has named itself.
  if (!builder.title) builder.withTitle(stripExtension(filename));

  if (builder.blocks.length === 0) throw new ParseError('This file has no readable text in it.');

  return builder.withMeta({ lineCount: text.split('\n').length }).build();
}

function stripBom(text) {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

function stripExtension(filename) {
  return filename ? filename.replace(/\.[^.]+$/, '') : null;
}
