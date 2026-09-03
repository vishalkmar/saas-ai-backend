import { env } from '../../config/env.js';
import { UpstreamError } from '../errors.js';
import { createLogger } from '../logger.js';

const log = createLogger('tts');

/**
 * Text to speech, over an OpenAI-compatible `/audio/speech` endpoint
 * (module 21.04).
 *
 * The same shape as every other provider client in this codebase — base URL,
 * key, model — so this works against OpenAI, Deepgram's compatibility layer, a
 * self-hosted Piper or Kokoro server, or anything else that copied the API, by
 * changing environment variables rather than code.
 *
 * ## Why the whole clip, rather than streamed audio
 *
 * A streamed answer is worth a great deal because a reader starts reading the
 * first sentence while the rest arrives. Audio is different: a listener cannot
 * skim, and a clip that begins playing before the sentence is finished stutters
 * the moment the network hiccups. Sentence-at-a-time synthesis is the shape
 * that actually helps, and `synthesiseSentences` below does that — several
 * short clips, each complete, played in order.
 *
 * ## When it is not configured
 *
 * Voice degrades to text rather than failing. A call with a transcript and no
 * audio is still a usable conversation; an error is not. The capability is
 * reported so the caller can say so plainly instead of silently going quiet.
 */

/** @returns {{ available: boolean, reason?: string, voice?: string }} */
export function ttsCapability() {
  if (env.TTS_MODEL && env.TTS_BASE_URL && env.TTS_API_KEY) {
    return { available: true, voice: env.TTS_VOICE };
  }

  return {
    available: false,
    reason:
      'Spoken replies are not enabled on this deployment. Set TTS_BASE_URL, TTS_MODEL and ' +
      'TTS_API_KEY. Calls still work — the agent answers in text.',
  };
}

/**
 * @typedef {object} Speech
 * @property {Buffer} audio
 * @property {string} mimeType
 * @property {string} voice
 * @property {number} latencyMs
 */

/**
 * Speak one piece of text.
 *
 * @param {string} text
 * @param {{ voice?: string, format?: string, speed?: number, signal?: AbortSignal }} [options]
 * @returns {Promise<Speech>}
 */
export async function synthesise(text, { voice, format = 'mp3', speed, signal } = {}) {
  const capability = ttsCapability();
  if (!capability.available) {
    const error = new Error(capability.reason);
    error.expose = true;
    error.permanent = true;
    throw error;
  }

  const trimmed = String(text ?? '').trim();
  if (!trimmed) throw new Error('There is nothing to say.');

  const started = Date.now();
  const timeout = AbortSignal.timeout(env.TTS_TIMEOUT_MS);
  const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;

  let response;
  try {
    response = await fetch(`${env.TTS_BASE_URL.replace(/\/+$/, '')}/audio/speech`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${env.TTS_API_KEY}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: env.TTS_MODEL,
        input: trimmed,
        voice: voice ?? env.TTS_VOICE,
        response_format: format,
        ...(speed ? { speed } : {}),
      }),
      signal: combined,
    });
  } catch (cause) {
    throw new UpstreamError('tts', cause);
  }

  if (!response.ok) {
    const body = await response.text().catch(() => '');
    log.error({ status: response.status, body: body.slice(0, 300) }, 'Speech synthesis failed');
    throw new UpstreamError('tts', new Error(`The voice service returned ${response.status}`));
  }

  const audio = Buffer.from(await response.arrayBuffer());
  if (audio.length === 0) {
    // A 200 with an empty body is silence, and silence on a call is
    // indistinguishable from the line having dropped.
    throw new UpstreamError('tts', new Error('The voice service returned no audio'));
  }

  return {
    audio,
    mimeType: MIME_TYPES[format] ?? 'application/octet-stream',
    voice: voice ?? env.TTS_VOICE ?? 'default',
    latencyMs: Date.now() - started,
  };
}

const MIME_TYPES = {
  mp3: 'audio/mpeg',
  opus: 'audio/ogg',
  aac: 'audio/aac',
  flac: 'audio/flac',
  wav: 'audio/wav',
  pcm: 'audio/L16',
};

/**
 * Split an answer into clauses short enough to speak one at a time.
 *
 * The first clip is what decides whether a call feels responsive: synthesising
 * a 400-word answer in one request means several seconds of silence, and
 * silence on a call reads as a dropped line. A short first sentence starts
 * playing while the rest is still being made.
 *
 * Splitting is on sentence endings followed by whitespace, so decimals,
 * abbreviations and "e.g." survive — a naive split on every full stop turns
 * "₹1.50" into two sentences and the listener hears a pause mid-price.
 *
 * @param {string} text
 * @param {number} [maxChars]
 * @returns {string[]}
 */
export function toSpokenChunks(text, maxChars = 240) {
  const clean = String(text ?? '')
    // Markdown a reader skims over but a voice reads aloud as punctuation.
    .replace(/\[(\d{1,2})\]/g, '')
    .replace(/[*_`#]+/g, '')
    .replace(/\s+/g, ' ')
    .trim();

  if (!clean) return [];

  const sentences = splitSentences(clean);
  const chunks = [];
  let current = '';

  for (const raw of sentences) {
    const sentence = raw.trim();
    if (!sentence) continue;

    if (sentence.length > maxChars) {
      // A sentence longer than the limit is split on commas rather than mid
      // word — the listener hears a natural pause instead of a cut.
      if (current) {
        chunks.push(current);
        current = '';
      }
      chunks.push(...splitLongSentence(sentence, maxChars));
      continue;
    }

    if ((current ? current.length + 1 : 0) + sentence.length > maxChars) {
      chunks.push(current);
      current = sentence;
    } else {
      current = current ? `${current} ${sentence}` : sentence;
    }
  }

  if (current) chunks.push(current);
  return chunks;
}

/**
 * Cut text into sentences, losing nothing.
 *
 * Written as a scan rather than a regex, and deliberately.
 *
 * The obvious pattern — `[^.!?]+(?:[.!?]+(?=\s|$))` — cannot match at all when
 * a full stop is followed by a digit, as in a price. The engine then advances
 * the start position and matches from *after* the stop, so "The fee is ₹1.50
 * per item." silently becomes "50 per item." and the rest is never spoken.
 * Losing words out of an answer is far worse than an awkward pause, and it
 * happens without an error anywhere.
 *
 * A scan cannot lose text: every character is either in the current sentence or
 * has already been pushed.
 *
 * @param {string} text
 * @returns {string[]}
 */
function splitSentences(text) {
  const sentences = [];
  let current = '';

  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    current += char;

    if (!isTerminator(char)) continue;

    /*
     * Run past "?!" and "..." so they end one sentence rather than three.
     *
     * Tested against a real character, not `?? ''` — `'.!?'.includes('')` is
     * true for the empty string, so at the end of the text that loop never
     * ends and appends `undefined` until the string runs out of memory.
     */
    while (isTerminator(text[index + 1])) {
      current += text[index + 1];
      index += 1;
    }

    /*
     * A terminator only ends a sentence when whitespace or the end follows it.
     * That is what keeps "₹1.50", "e.g." and "3.5kg" whole — and unlike the
     * regex, failing the test here simply carries on rather than dropping what
     * came before.
     */
    const next = text[index + 1];
    if (next === undefined || /\s/.test(next)) {
      sentences.push(current.trim());
      current = '';
    }
  }

  if (current.trim()) sentences.push(current.trim());
  return sentences.length > 0 ? sentences : [text];
}

/** One of the three characters that can end a sentence. */
function isTerminator(char) {
  return char === '.' || char === '!' || char === '?';
}

function splitLongSentence(sentence, maxChars) {
  const parts = [];
  let current = '';

  for (const piece of sentence.split(/,\s*/)) {
    if ((current ? current.length + 2 : 0) + piece.length > maxChars) {
      if (current) parts.push(current);
      // Still too long with no commas to use: a hard cut is the last resort,
      // and it is better than one clip the synthesiser refuses outright.
      if (piece.length > maxChars) {
        for (let index = 0; index < piece.length; index += maxChars) {
          parts.push(piece.slice(index, index + maxChars));
        }
        current = '';
      } else {
        current = piece;
      }
    } else {
      current = current ? `${current}, ${piece}` : piece;
    }
  }

  if (current) parts.push(current);
  return parts;
}

/**
 * Speak an answer as a sequence of short clips.
 *
 * Yields each as it is made, so the caller can start playing the first while
 * the rest are still being synthesised.
 *
 * @param {string} text
 * @param {{ voice?: string, format?: string, signal?: AbortSignal }} [options]
 */
export async function* synthesiseSentences(text, options = {}) {
  const chunks = toSpokenChunks(text);

  for (const [index, chunk] of chunks.entries()) {
    const speech = await synthesise(chunk, options);
    yield { ...speech, index, total: chunks.length, text: chunk };
  }
}
