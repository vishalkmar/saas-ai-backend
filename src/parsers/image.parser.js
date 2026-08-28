import { readImage } from '../lib/media/ocr.js';
import { DocumentBuilder } from './parsed-document.js';
import { ParseError } from './parse-error.js';

/**
 * Images (modules 15.01, 15.02).
 *
 * An image in a knowledge base is one of two things, and they want opposite
 * treatment:
 *
 * - **A screenshot of a document** — a pricing table, an invoice, a scanned
 *   page. Its value is the text, and the text must be *quoted*, not summarised.
 * - **A photograph** — a product, a site, a whiteboard. It has no text worth
 *   quoting, and its value is a *description*.
 *
 * The text is read first. If there is very little of it, the image is described
 * instead. Both are kept when both exist: a photo of a shopfront with a sign is
 * legitimately both.
 *
 * A `progress` callback is threaded through because OCR on a large scan takes
 * seconds and a customer watching a spinner cannot tell it from a stuck job.
 */

/**
 * @param {Buffer} buffer
 * @param {{ filename?: string, mimeType?: string, onProgress?: (percent: number, note: string) => void }} [context]
 * @returns {Promise<import('./parsed-document.js').ParsedDocument>}
 */
export async function parseImage(buffer, { filename, mimeType, onProgress } = {}) {
  const builder = new DocumentBuilder('IMAGE');

  onProgress?.(20, 'Reading the image');

  const { text, caption, engine, confidence } = await readImage(buffer, { mimeType, filename });

  onProgress?.(80, 'Recording what was found');

  const name = stripExtension(filename);
  if (name) builder.add({ kind: 'heading', level: 1, text: name });

  if (caption) {
    /*
     * Labelled, so a retrieved passage cannot be mistaken for something the
     * customer wrote. "A photograph of a warehouse with blue racking" read back
     * as if it came from their documentation would be a small lie the agent
     * repeats confidently.
     */
    builder.add({ kind: 'paragraph', text: `Image description: ${caption}` });
  }

  if (text.trim()) {
    for (const paragraph of text.split(/\n{2,}/)) {
      const cleaned = paragraph.replace(/\n+/g, ' ').trim();
      if (cleaned) builder.add({ kind: 'paragraph', text: cleaned });
    }
  }

  if (builder.blocks.filter((block) => block.kind !== 'heading').length === 0) {
    throw new ParseError(
      'Nothing could be read from this image. If it contains text, it may be too small or too ' +
        'blurred; if it is a photograph, describing images is not enabled on this deployment.',
    );
  }

  onProgress?.(100, 'Done');

  return builder
    .withMeta({
      ocrEngine: engine,
      ocrConfidence: confidence,
      // Kept so a customer looking at a poor transcription can see we knew it
      // was poor, rather than being told the file is fine.
      described: Boolean(caption),
      transcribed: Boolean(text.trim()),
    })
    .build();
}

function stripExtension(filename) {
  return filename ? filename.replace(/\.[^.]+$/, '') : null;
}
