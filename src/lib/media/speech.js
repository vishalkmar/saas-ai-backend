import { env } from '../../config/env.js';
import { exposeMessage } from '../../parsers/parse-error.js';
import { UpstreamError } from '../errors.js';
import { createLogger } from '../logger.js';

const log = createLogger('speech');

/**
 * Speech to text, over an OpenAI-compatible `/audio/transcriptions` endpoint
 * (module 15.03).
 *
 * Whisper's API shape is the one every hosted provider copied, so this works
 * against OpenAI, Groq, Deepgram's compatibility layer, or a self-hosted
 * `whisper.cpp` server, by changing three environment variables.
 *
 * ## Segments, not one wall of text
 *
 * `verbose_json` returns timestamped segments. They cost nothing extra and are
 * worth a great deal: a chunk that can say **"at 14:32"** turns "your training
 * video says X" into something the customer can scrub to and check. A single
 * string throws that away, and no amount of later processing gets it back.
 *
 * ## No local fallback
 *
 * Unlike OCR, there is no in-process option worth having. Running Whisper
 * locally means either a multi-gigabyte model download or a native binary, and
 * a CPU transcription of a 40-minute recording takes longer than the recording.
 * When nothing is configured, audio fails with a message naming what to set —
 * which is honest, and better than a transcript nobody should trust.
 */

/** @returns {{ available: boolean, reason?: string }} */
export function speechCapability() {
  if (env.STT_MODEL && env.STT_BASE_URL && env.STT_API_KEY) return { available: true };
  return {
    available: false,
    reason: 'Transcription is not enabled on this deployment. Set STT_BASE_URL, STT_MODEL and STT_API_KEY.',
  };
}

/**
 * @typedef {object} Transcript
 * @property {string} text
 * @property {Array<{ start: number, end: number, text: string }>} segments  seconds
 * @property {string|null} language
 * @property {number|null} durationSeconds
 * @property {string} engine
 */

/**
 * @param {Buffer} buffer
 * @param {{ filename?: string, mimeType?: string, language?: string }} [context]
 * @returns {Promise<Transcript>}
 */
export async function transcribeAudio(buffer, { filename, mimeType, language } = {}) {
  const capability = speechCapability();
  if (!capability.available) {
    // The message names the three variables to set; the wrapper above keeps it.
    throw exposeMessage(new Error(capability.reason));
  }

  const form = new FormData();
  form.append('file', new Blob([buffer], { type: mimeType || 'audio/mpeg' }), filename || 'audio.mp3');
  form.append('model', env.STT_MODEL);
  // Segments come back only at this verbosity. `json` returns text alone.
  form.append('response_format', 'verbose_json');
  if (language) form.append('language', language);

  let response;
  try {
    response = await fetch(`${env.STT_BASE_URL.replace(/\/+$/, '')}/audio/transcriptions`, {
      method: 'POST',
      headers: { authorization: `Bearer ${env.STT_API_KEY}` },
      body: form,
      signal: AbortSignal.timeout(env.STT_TIMEOUT_MS),
    });
  } catch (cause) {
    // Transient by nature: a timeout on a long file, or the provider having a
    // bad minute. The runner should try again.
    throw new UpstreamError('speech-to-text', cause);
  }

  if (!response.ok) {
    const body = await response.text().catch(() => '');
    log.error({ status: response.status, body: body.slice(0, 400) }, 'Transcription was rejected');

    // A 4xx is about this request — the file, the model name, the key — and
    // will fail identically on every retry. A 5xx is the provider's problem.
    const error = new UpstreamError('speech-to-text', new Error(`Transcription returned ${response.status}`));
    if (response.status >= 400 && response.status < 500) error.permanent = true;
    throw error;
  }

  const payload = await response.json();

  const segments = Array.isArray(payload.segments)
    ? payload.segments
        .map((segment) => ({
          start: Number(segment.start ?? 0),
          end: Number(segment.end ?? 0),
          text: String(segment.text ?? '').trim(),
        }))
        .filter((segment) => segment.text)
    : [];

  const text = String(payload.text ?? segments.map((s) => s.text).join(' ')).trim();

  if (!text) {
    // Silence, or speech the model could not make out. Storing an empty
    // transcript would tell the customer their file is ready when the agent
    // learned nothing from it.
    throw exposeMessage(new Error('No speech could be made out in this recording.'));
  }

  return {
    text,
    segments,
    language: payload.language ?? null,
    durationSeconds: payload.duration ? Math.round(payload.duration) : null,
    engine: env.STT_MODEL,
  };
}
