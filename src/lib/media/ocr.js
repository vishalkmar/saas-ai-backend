import { createRequire } from 'node:module';

import { env } from '../../config/env.js';
import { createLogger } from '../logger.js';
import { captionImage, isVisionConfigured, readImageText } from './vision.js';

const log = createLogger('ocr');
const require = createRequire(import.meta.url);

/**
 * Reading the text in an image (modules 15.01, 15.02).
 *
 * ## Two engines, and why both
 *
 * **Tesseract** runs in-process with its language data vendored in
 * `node_modules`. No account, no network, no per-image cost. It is genuinely
 * good at the commonest case in a knowledge base — a screenshot of a document,
 * an invoice, a printed page — and it is what makes images work on a
 * deployment that has configured nothing at all.
 *
 * **A vision model** reads handwriting, photographs at an angle, and layouts
 * Tesseract turns into word salad. It also costs money per image and needs an
 * account. It is preferred when configured.
 *
 * ## OCR and captioning are not alternatives
 *
 * A screenshot of a pricing table should be *quoted*. A photograph of a
 * warehouse should be *described*. Running only OCR on the photograph produces
 * nothing; running only captioning on the screenshot produces "a table of
 * numbers" and loses every number in it.
 *
 * So: read the text first. If there is very little of it, the image is not a
 * document and gets described instead. Both are recorded, because an image can
 * legitimately be both — a photo of a shopfront with a sign on it.
 */

/**
 * The worker's *promise* is cached, for the same reason as ffmpeg's detection:
 * assigning it is synchronous, so two images arriving together share one
 * initialisation instead of racing to build two and stranding one.
 *
 * @type {{ languages: string, worker: Promise<any> }|null}
 */
let workerHandle = null;

/** @returns {{ available: boolean, engine: string|null, reason?: string }} */
export function ocrCapability() {
  if (env.OCR_DRIVER === 'off') return { available: false, engine: null, reason: 'disabled' };

  if (env.OCR_DRIVER === 'vision') {
    return isVisionConfigured()
      ? { available: true, engine: 'vision' }
      : { available: false, engine: null, reason: 'OCR_DRIVER=vision but no vision model is configured' };
  }

  if (env.OCR_DRIVER === 'auto' && isVisionConfigured()) return { available: true, engine: 'vision' };

  return { available: true, engine: 'tesseract' };
}

/**
 * Read an image.
 *
 * @param {Buffer} buffer
 * @param {{ mimeType?: string, filename?: string }} [context]
 * @returns {Promise<{ text: string, caption: string|null, engine: string, confidence: number|null }>}
 */
export async function readImage(buffer, { mimeType, filename } = {}) {
  const capability = ocrCapability();

  const extracted = capability.available
    ? await extractText(buffer, { mimeType, engine: capability.engine, filename })
    : { text: '', engine: 'none', confidence: null };

  const hasText = extracted.text.trim().length >= env.OCR_MIN_CHARS;

  /*
   * Captioning needs the vision model. Without it, an image with no readable
   * text yields nothing — which the parser reports as a real failure rather
   * than storing an empty document that quietly teaches the agent nothing.
   */
  const caption = !hasText && isVisionConfigured() ? await captionImage(buffer, { mimeType }) : null;

  return { ...extracted, caption };
}

async function extractText(buffer, { mimeType, engine, filename }) {
  if (engine === 'vision') {
    const text = await readImageText(buffer, { mimeType });
    return { text, engine: 'vision', confidence: null };
  }

  return runTesseract(buffer, { filename });
}

/**
 * Tesseract, with the language data taken from `node_modules`.
 *
 * Left to itself, `tesseract.js` downloads its trained data from a CDN on
 * first use. On a server that is a surprise network call from inside a
 * background job — slow on the first request, and simply broken in a container
 * with no egress. `@tesseract.js-data/eng` is a dependency for exactly this
 * reason, and `langPath` points at it.
 */
async function runTesseract(buffer, { filename }) {
  const { createWorker } = await import('tesseract.js');

  // One worker, reused: starting one costs a WASM instantiation and loading
  // the language data, which is seconds on every image if done per call.
  if (workerHandle?.languages !== env.OCR_LANGUAGES) {
    const previous = workerHandle;

    workerHandle = {
      languages: env.OCR_LANGUAGES,
      worker: createWorker(env.OCR_LANGUAGES.split(/[,+\s]+/).filter(Boolean), 1, {
        ...languageData(),
        // Its progress logging is per-image and extremely chatty; the pipeline
        // reports progress at a level a person can use instead.
        logger: () => {},
        errorHandler: (error) => log.warn({ err: error }, 'Tesseract reported an error'),
      }),
    };

    // The old one is disposed of without blocking the new one's first image.
    void previous?.worker.then((w) => w.terminate()).catch(() => {});
  }

  const active = await workerHandle.worker;
  const { data } = await active.recognize(buffer);

  log.debug(
    { filename, chars: data.text?.length ?? 0, confidence: data.confidence },
    'Tesseract read an image',
  );

  return {
    text: String(data.text ?? '').trim(),
    engine: 'tesseract',
    // 0–100. Low confidence is not a failure — it is worth recording so a
    // customer looking at a bad transcription can see we knew it was bad.
    confidence: typeof data.confidence === 'number' ? Math.round(data.confidence) : null,
  };
}

/**
 * Where the vendored trained data lives.
 *
 * The package exports the path itself, and it is **not** the package root: the
 * data sits in a version subdirectory (`4.0.0/eng.traineddata.gz`). Pointing
 * `langPath` at the root does not fail — Tesseract asks for a file that is not
 * there and simply never finishes initialising, so OCR hangs rather than
 * erroring. That is worth the indirection through the package's own export.
 *
 * Only English is vendored. Another language configured in `OCR_LANGUAGES`
 * falls back to Tesseract's CDN, which needs egress from the server — said out
 * loud here because the failure mode is the same silent hang.
 */
function languageData() {
  try {
    const meta = require('@tesseract.js-data/eng');
    return { langPath: meta.langPath, gzip: meta.gzip !== false };
  } catch {
    log.warn('Vendored Tesseract language data not found; falling back to the default CDN path');
    return {};
  }
}

/** Release the worker. Called from the process' shutdown path. */
export async function stopOcr() {
  const closing = workerHandle;
  workerHandle = null;

  // A worker still starting up is awaited before being terminated: abandoning
  // a half-built WASM instance leaves a handle open, which at shutdown is
  // indistinguishable from a hung job.
  await closing?.worker.then((w) => w.terminate()).catch(() => {});
}
