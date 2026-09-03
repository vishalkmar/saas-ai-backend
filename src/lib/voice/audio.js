/**
 * Audio shapes the voice engine has to move between (Phase 21).
 *
 * Two worlds meet here. A **browser** produces a complete container — webm/opus
 * from `MediaRecorder` — which a transcription API accepts directly. A
 * **telephone** produces a bare stream of 8-bit µ-law samples at 8 kHz with no
 * container at all, arriving in 20-millisecond frames, forever.
 *
 * Everything downstream wants one thing: a complete, decodable clip of one
 * utterance. So this module's job is to turn telephone frames into that, and to
 * decide where an utterance ended.
 *
 * All of it is pure functions over buffers, which is deliberate: this is the
 * part of telephony that can be tested properly without an account, a phone
 * number or a live call, and it is also the part where a subtle mistake turns
 * every transcript into noise.
 */

/** What a telephone line delivers, and what the maths below assumes. */
export const TELEPHONY_SAMPLE_RATE = 8000;

/**
 * Decode G.711 µ-law to signed 16-bit PCM.
 *
 * µ-law is a logarithmic companding: eight bits carry roughly fourteen bits of
 * dynamic range by spending precision on quiet sounds, where an ear notices,
 * and saving it on loud ones, where it does not. Decoding is exact and defined
 * by the standard, so this is a table rather than an approximation — an
 * approximated µ-law decode sounds like a bad line, which is indistinguishable
 * from an actually bad line and therefore never gets diagnosed.
 *
 * @param {Buffer} mulaw
 * @returns {Buffer} little-endian signed 16-bit PCM
 */
export function mulawToPcm16(mulaw) {
  const pcm = Buffer.alloc(mulaw.length * 2);

  for (let index = 0; index < mulaw.length; index += 1) {
    pcm.writeInt16LE(MULAW_TABLE[mulaw[index]], index * 2);
  }

  return pcm;
}

/**
 * Encode signed 16-bit PCM to G.711 µ-law, for audio going *to* a phone.
 *
 * @param {Buffer} pcm  little-endian signed 16-bit
 * @returns {Buffer}
 */
export function pcm16ToMulaw(pcm) {
  const BIAS = 0x84;
  const CLIP = 32635;
  const out = Buffer.alloc(Math.floor(pcm.length / 2));

  for (let index = 0; index < out.length; index += 1) {
    let sample = pcm.readInt16LE(index * 2);

    // Sign is carried separately, so the magnitude is compressed on its own.
    const sign = sample < 0 ? 0x80 : 0;
    if (sample < 0) sample = -sample;
    if (sample > CLIP) sample = CLIP;
    sample += BIAS;

    let exponent = 7;
    for (let mask = 0x4000; (sample & mask) === 0 && exponent > 0; mask >>= 1) {
      exponent -= 1;
    }

    const mantissa = (sample >> (exponent + 3)) & 0x0f;
    // Inverted, as the standard specifies: it puts the most common values near
    // 0xFF, which older transmission equipment handled better.
    out[index] = ~(sign | (exponent << 4) | mantissa) & 0xff;
  }

  return out;
}

/**
 * Wrap raw PCM in a WAV header.
 *
 * A transcription API needs a container to know the sample rate, the channel
 * count and where the samples begin. Forty-four bytes is the whole difference
 * between an accurate transcript and one that reads like a different language —
 * decode 8 kHz audio as 16 kHz and every word comes out wrong but confident.
 *
 * @param {Buffer} pcm
 * @param {{ sampleRate?: number, channels?: number }} [options]
 * @returns {Buffer}
 */
export function pcmToWav(pcm, { sampleRate = TELEPHONY_SAMPLE_RATE, channels = 1 } = {}) {
  const bitsPerSample = 16;
  const byteRate = (sampleRate * channels * bitsPerSample) / 8;
  const blockAlign = (channels * bitsPerSample) / 8;

  const header = Buffer.alloc(44);

  header.write('RIFF', 0, 'ascii');
  // Everything after this field: the 36 remaining header bytes plus the data.
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write('WAVE', 8, 'ascii');

  header.write('fmt ', 12, 'ascii');
  header.writeUInt32LE(16, 16); // PCM fmt chunk length
  header.writeUInt16LE(1, 20); // 1 = uncompressed PCM
  header.writeUInt16LE(channels, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(byteRate, 28);
  header.writeUInt16LE(blockAlign, 32);
  header.writeUInt16LE(bitsPerSample, 34);

  header.write('data', 36, 'ascii');
  header.writeUInt32LE(pcm.length, 40);

  return Buffer.concat([header, pcm]);
}

/** µ-law frames straight to a WAV a transcription API will accept. */
export function mulawToWav(mulaw, { sampleRate = TELEPHONY_SAMPLE_RATE } = {}) {
  return pcmToWav(mulawToPcm16(mulaw), { sampleRate });
}

/**
 * How loud a stretch of PCM is, as a fraction of full scale.
 *
 * Root mean square rather than peak: a single click is loud and means nothing,
 * whereas RMS tracks how much sound there actually is — which is what
 * distinguishes speech from a quiet room.
 *
 * @param {Buffer} pcm
 * @returns {number} 0 to 1
 */
export function rms(pcm) {
  const samples = Math.floor(pcm.length / 2);
  if (samples === 0) return 0;

  let sum = 0;
  for (let index = 0; index < samples; index += 1) {
    const sample = pcm.readInt16LE(index * 2) / 32768;
    sum += sample * sample;
  }

  return Math.sqrt(sum / samples);
}

/**
 * Decide when somebody has stopped speaking (module 21.02).
 *
 * ## Why this is not a library
 *
 * Proper voice activity detection is a model, and the good ones are a WASM
 * download and a per-frame inference budget. On a telephone line — 8 kHz,
 * one channel, a caller who is either speaking or not — an energy threshold
 * with hysteresis is genuinely enough, and it is a hundred lines nobody has to
 * ship a model for.
 *
 * ## The two numbers that matter
 *
 * **The silence window** decides how long a pause is allowed before the agent
 * decides its turn has come. Too short and it interrupts anybody who pauses to
 * think, which is the single most irritating thing a voice agent does. Too long
 * and every exchange has an awkward gap. 700ms is around the length of a
 * natural pause between clauses.
 *
 * **The threshold** decides what counts as speech at all. Line noise on a
 * mobile call sits well under 0.01 RMS; ordinary speech is an order of
 * magnitude above it.
 */
export class UtteranceDetector {
  /**
   * @param {object} [options]
   * @param {number} [options.sampleRate]
   * @param {number} [options.threshold]         RMS above which this is speech
   * @param {number} [options.silenceMs]         pause that ends a turn
   * @param {number} [options.minSpeechMs]       shorter than this is a cough
   * @param {number} [options.maxUtteranceMs]    hard stop, so one turn cannot run forever
   */
  constructor({
    sampleRate = TELEPHONY_SAMPLE_RATE,
    threshold = 0.02,
    silenceMs = 700,
    minSpeechMs = 250,
    maxUtteranceMs = 30_000,
  } = {}) {
    this.sampleRate = sampleRate;
    this.threshold = threshold;
    this.silenceMs = silenceMs;
    this.minSpeechMs = minSpeechMs;
    this.maxUtteranceMs = maxUtteranceMs;

    this.reset();
  }

  reset() {
    /** @type {Buffer[]} */
    this.frames = [];
    this.speechMs = 0;
    this.silentMs = 0;
    this.totalMs = 0;
    this.speaking = false;
  }

  /**
   * Feed one frame of PCM.
   *
   * @param {Buffer} pcm
   * @returns {{ speaking: boolean, utterance: Buffer|null, reason: string|null }}
   */
  push(pcm) {
    const durationMs = (pcm.length / 2 / this.sampleRate) * 1000;
    const loud = rms(pcm) >= this.threshold;

    /*
     * Silence before any speech is dropped rather than buffered.
     *
     * Otherwise a caller who waits ten seconds before speaking has ten seconds
     * of nothing prepended to their utterance — which is paid for by the
     * second at the transcription API and makes the clip harder to decode.
     */
    if (!this.speaking && !loud) {
      return { speaking: false, utterance: null, reason: null };
    }

    this.frames.push(pcm);
    this.totalMs += durationMs;

    if (loud) {
      this.speaking = true;
      this.speechMs += durationMs;
      this.silentMs = 0;
    } else {
      this.silentMs += durationMs;
    }

    if (this.silentMs >= this.silenceMs) {
      // A quarter-second of sound followed by a pause is a cough, a door, or a
      // "mm" — transcribing it wastes a call's worth of latency on nothing.
      if (this.speechMs < this.minSpeechMs) {
        this.reset();
        return { speaking: false, utterance: null, reason: null };
      }

      return this.#finish('silence');
    }

    if (this.totalMs >= this.maxUtteranceMs) {
      // Somebody in a long explanation, or a line with constant noise on it.
      // Answering half of it beats never answering at all.
      return this.#finish('too_long');
    }

    return { speaking: this.speaking, utterance: null, reason: null };
  }

  /** End the turn now — the caller hung up, or pressed a key to finish. */
  flush() {
    if (this.speechMs < this.minSpeechMs) {
      this.reset();
      return { speaking: false, utterance: null, reason: null };
    }
    return this.#finish('flushed');
  }

  #finish(reason) {
    const utterance = Buffer.concat(this.frames);
    this.reset();
    return { speaking: false, utterance, reason };
  }
}

/**
 * The µ-law decode table, generated once from the standard's own definition.
 *
 * Built rather than pasted: 256 hand-copied constants are 256 chances to
 * transpose a digit, and a single wrong entry is a faint distortion nobody
 * traces back to a table.
 */
const MULAW_TABLE = (() => {
  const table = new Int16Array(256);

  for (let byte = 0; byte < 256; byte += 1) {
    // The stored byte is the complement of the encoded value.
    const value = ~byte & 0xff;
    const sign = value & 0x80;
    const exponent = (value >> 4) & 0x07;
    const mantissa = value & 0x0f;

    let sample = ((mantissa << 3) + 0x84) << exponent;
    sample -= 0x84;

    table[byte] = sign ? -sample : sample;
  }

  return table;
})();
