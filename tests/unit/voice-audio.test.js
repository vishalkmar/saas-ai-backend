import { describe, expect, it } from 'vitest';

import {
  TELEPHONY_SAMPLE_RATE,
  UtteranceDetector,
  mulawToPcm16,
  mulawToWav,
  pcm16ToMulaw,
  pcmToWav,
  rms,
} from '../../src/lib/voice/audio.js';
import { toSpokenChunks } from '../../src/lib/media/tts.js';

/**
 * Phase 21, module 21.09 — the audio layer, on generated sample audio.
 *
 * ## Why this is the file that matters most for voice
 *
 * Every mistake here is silent. A µ-law table with one wrong entry is a faint
 * distortion; a WAV header with the wrong sample rate produces a transcript
 * that reads like a different language but arrives with no error at all; a turn
 * detector measuring the wrong thing ends every sentence in the wrong place and
 * still looks like a working call.
 *
 * None of it needs a telephone account, so all of it is tested properly.
 *
 * The audio is generated rather than committed: a sine wave at a known
 * amplitude is a *better* fixture than a recording, because the expected
 * numbers are arithmetic rather than "whatever that file happens to contain".
 */

/** 16-bit PCM: `seconds` of a tone at `amplitude` (0–1), or silence at 0. */
function tone(seconds, amplitude = 0.3, frequency = 440, sampleRate = TELEPHONY_SAMPLE_RATE) {
  const samples = Math.round(seconds * sampleRate);
  const pcm = Buffer.alloc(samples * 2);

  for (let index = 0; index < samples; index += 1) {
    const value = Math.sin((2 * Math.PI * frequency * index) / sampleRate) * amplitude * 32767;
    pcm.writeInt16LE(Math.round(value), index * 2);
  }

  return pcm;
}

const silence = (seconds) => tone(seconds, 0);

/** One 20ms frame, the size a telephone line actually delivers. */
const FRAME_MS = 20;
const frameOf = (pcm, index) => {
  const bytes = ((TELEPHONY_SAMPLE_RATE * FRAME_MS) / 1000) * 2;
  return pcm.subarray(index * bytes, (index + 1) * bytes);
};

const framesIn = (pcm) => Math.floor(pcm.length / (((TELEPHONY_SAMPLE_RATE * FRAME_MS) / 1000) * 2));

/** Feed a whole clip through a detector, 20ms at a time. */
function feed(detector, pcm) {
  const results = [];
  for (let index = 0; index < framesIn(pcm); index += 1) {
    results.push(detector.push(frameOf(pcm, index)));
  }
  return results;
}

// =============================================================================

describe('µ-law', () => {
  it('round-trips loud audio closely', () => {
    const original = tone(0.05, 0.5);
    const back = mulawToPcm16(pcm16ToMulaw(original));

    expect(back.length).toBe(original.length);

    /*
     * µ-law is lossy by design — eight bits carrying fourteen bits of range —
     * so this asserts the error stays small, not that it is zero. Two per cent
     * of full scale is inaudible; ten would be a broken table.
     */
    let worst = 0;
    for (let index = 0; index < original.length / 2; index += 1) {
      const error = Math.abs(original.readInt16LE(index * 2) - back.readInt16LE(index * 2));
      worst = Math.max(worst, error);
    }

    expect(worst).toBeLessThan(32768 * 0.02);
  });

  it('keeps quiet audio accurate, which is the whole point of the encoding', () => {
    // µ-law spends its precision on quiet sounds, where an ear notices. A
    // linear 8-bit encoding would destroy this clip.
    const quiet = tone(0.05, 0.01);
    const back = mulawToPcm16(pcm16ToMulaw(quiet));

    let worst = 0;
    for (let index = 0; index < quiet.length / 2; index += 1) {
      worst = Math.max(worst, Math.abs(quiet.readInt16LE(index * 2) - back.readInt16LE(index * 2)));
    }

    expect(worst).toBeLessThan(32768 * 0.002);
  });

  it('encodes silence as silence', () => {
    const back = mulawToPcm16(pcm16ToMulaw(silence(0.02)));
    expect(rms(back)).toBeLessThan(0.001);
  });

  it('produces one byte per sample', () => {
    expect(pcm16ToMulaw(tone(0.1)).length).toBe(tone(0.1).length / 2);
  });

  it('does not clip loud audio into noise', () => {
    // A sine at full scale must still come back as a sine, not as a square.
    const loud = tone(0.05, 0.99);
    const back = mulawToPcm16(pcm16ToMulaw(loud));

    expect(rms(back)).toBeGreaterThan(rms(loud) * 0.9);
    expect(rms(back)).toBeLessThan(rms(loud) * 1.1);
  });
});

describe('the WAV container', () => {
  it('states the sample rate the audio actually is', () => {
    /*
     * The failure this prevents: 8 kHz audio labelled 16 kHz. The file plays,
     * the API accepts it, and every word comes back wrong but confident.
     */
    const wav = pcmToWav(tone(0.1), { sampleRate: 8000 });

    expect(wav.subarray(0, 4).toString('ascii')).toBe('RIFF');
    expect(wav.subarray(8, 12).toString('ascii')).toBe('WAVE');
    expect(wav.readUInt32LE(24)).toBe(8000);
    expect(wav.readUInt16LE(22)).toBe(1); // mono
    expect(wav.readUInt16LE(34)).toBe(16); // bits per sample
  });

  it('declares its own length correctly', () => {
    const pcm = tone(0.1);
    const wav = pcmToWav(pcm);

    // A wrong length here truncates the audio in some decoders and appends
    // garbage in others.
    expect(wav.readUInt32LE(4)).toBe(wav.length - 8);
    expect(wav.readUInt32LE(40)).toBe(pcm.length);
    expect(wav.length).toBe(44 + pcm.length);
  });

  it('derives the byte rate from the other fields', () => {
    const wav = pcmToWav(tone(0.05), { sampleRate: 8000 });
    expect(wav.readUInt32LE(28)).toBe(8000 * 1 * 2);
    expect(wav.readUInt16LE(32)).toBe(2);
  });

  it('goes straight from telephone frames to a decodable clip', () => {
    const wav = mulawToWav(pcm16ToMulaw(tone(0.1, 0.4)));

    expect(wav.subarray(0, 4).toString('ascii')).toBe('RIFF');
    expect(wav.readUInt32LE(24)).toBe(TELEPHONY_SAMPLE_RATE);
    expect(wav.length).toBeGreaterThan(44);
  });
});

describe('loudness', () => {
  it('is zero for silence and rises with amplitude', () => {
    expect(rms(silence(0.02))).toBe(0);
    expect(rms(tone(0.02, 0.1))).toBeLessThan(rms(tone(0.02, 0.5)));
  });

  it('ranks a click far below sustained sound of the same peak', () => {
    /*
     * Why RMS and not peak. A one-sample spike is as loud as anything gets and
     * means nothing; a detector keyed on peaks would treat every crackle on the
     * line as somebody speaking.
     *
     * RMS does not make a click vanish — a full-scale sample in a short frame
     * still registers — so this asserts the ordering, which is the property the
     * detector relies on. Discarding the click itself is `minSpeechMs`'s job,
     * covered by the cough test below.
     */
    const clip = silence(0.05);
    clip.writeInt16LE(32767, 100);

    expect(rms(clip)).toBeLessThan(rms(tone(0.05, 0.3)) / 4);
  });

  it('is safe on an empty buffer', () => {
    expect(rms(Buffer.alloc(0))).toBe(0);
  });
});

describe('deciding when somebody has stopped speaking', () => {
  it('returns the utterance after a pause', () => {
    const detector = new UtteranceDetector({ silenceMs: 400, minSpeechMs: 200 });

    const results = feed(detector, Buffer.concat([tone(1, 0.3), silence(0.6)]));
    const finished = results.filter((result) => result.utterance);

    expect(finished).toHaveLength(1);
    expect(finished[0].reason).toBe('silence');
    // Roughly the speech plus the pause that ended it — never less than what
    // was said, or the transcript loses the end of the sentence.
    expect(finished[0].utterance.length / 2 / TELEPHONY_SAMPLE_RATE).toBeGreaterThan(0.9);
  });

  it('does not end a turn on a pause for thought', () => {
    /*
     * The single most irritating thing a voice agent does is answer while the
     * caller is mid-thought. A 300ms gap inside a sentence must not end a turn.
     */
    const detector = new UtteranceDetector({ silenceMs: 700, minSpeechMs: 200 });

    const results = feed(
      detector,
      Buffer.concat([tone(0.6, 0.3), silence(0.3), tone(0.6, 0.3)]),
    );

    expect(results.filter((result) => result.utterance)).toHaveLength(0);
  });

  it('throws away a cough', () => {
    // A tenth of a second of sound followed by a pause is a cough, a door or an
    // "mm". Transcribing it spends a call's worth of latency on nothing.
    const detector = new UtteranceDetector({ silenceMs: 400, minSpeechMs: 250 });

    const results = feed(detector, Buffer.concat([tone(0.1, 0.4), silence(0.6)]));

    expect(results.filter((result) => result.utterance)).toHaveLength(0);
  });

  it('does not buffer the silence before somebody speaks', () => {
    /*
     * A caller who waits before speaking would otherwise have that wait
     * prepended to their utterance — paid for by the second at the
     * transcription API, and harder to decode.
     */
    const detector = new UtteranceDetector({ silenceMs: 400, minSpeechMs: 200 });

    const results = feed(
      detector,
      Buffer.concat([silence(2), tone(0.8, 0.3), silence(0.6)]),
    );
    const finished = results.find((result) => result.utterance);

    expect(finished).toBeTruthy();
    expect(finished.utterance.length / 2 / TELEPHONY_SAMPLE_RATE).toBeLessThan(1.6);
  });

  it('cuts off a turn that runs forever', () => {
    // Somebody in a long explanation, or a line with constant noise on it.
    // Answering half of it beats never answering at all.
    const detector = new UtteranceDetector({ maxUtteranceMs: 1000, minSpeechMs: 100 });

    const finished = feed(detector, tone(3, 0.3)).find((result) => result.utterance);

    expect(finished).toBeTruthy();
    expect(finished.reason).toBe('too_long');
  });

  it('starts clean after each utterance', () => {
    const detector = new UtteranceDetector({ silenceMs: 400, minSpeechMs: 200 });
    const clip = Buffer.concat([tone(0.8, 0.3), silence(0.6)]);

    const first = feed(detector, clip).find((result) => result.utterance);
    const second = feed(detector, clip).find((result) => result.utterance);

    // A detector that kept its buffer would send the first turn again inside
    // the second, and the agent would answer a question twice.
    expect(second.utterance.length).toBe(first.utterance.length);
  });

  it('hands back what was said when the caller hangs up mid-sentence', () => {
    const detector = new UtteranceDetector({ minSpeechMs: 200 });
    feed(detector, tone(0.8, 0.3));

    const { utterance, reason } = detector.flush();

    expect(reason).toBe('flushed');
    expect(utterance.length).toBeGreaterThan(0);
  });

  it('has nothing to flush when nobody spoke', () => {
    const detector = new UtteranceDetector({ minSpeechMs: 200 });
    feed(detector, silence(1));

    expect(detector.flush().utterance).toBeNull();
  });

  it('ignores line noise', () => {
    // Noise on a mobile call sits well under the threshold; speech is an order
    // of magnitude above it.
    const detector = new UtteranceDetector({ threshold: 0.02, silenceMs: 400 });

    const results = feed(detector, tone(3, 0.005));
    expect(results.filter((result) => result.utterance)).toHaveLength(0);
  });
});

describe('splitting an answer into things to say', () => {
  it('keeps whole sentences together', () => {
    const chunks = toSpokenChunks('Refunds take thirty days. Damaged goods have no deadline.');
    expect(chunks).toEqual([
      'Refunds take thirty days. Damaged goods have no deadline.',
    ]);
  });

  it('does not split a price in half', () => {
    /*
     * A naive split on every full stop turns "₹1.50" into two sentences, and
     * the listener hears a pause mid-price.
     */
    const chunks = toSpokenChunks('The fee is ₹1.50 per item.');
    expect(chunks).toHaveLength(1);
    expect(chunks[0]).toContain('₹1.50');
  });

  it('removes what a reader skims and a voice would read aloud', () => {
    const chunks = toSpokenChunks('Refunds take **thirty days** [1]. See the `policy` doc.');

    expect(chunks.join(' ')).not.toContain('[1]');
    expect(chunks.join(' ')).not.toContain('*');
    expect(chunks.join(' ')).not.toContain('`');
    expect(chunks.join(' ')).toContain('thirty days');
  });

  it('breaks a long answer into clips short enough to start playing quickly', () => {
    const long = Array.from({ length: 12 }, (_, index) => `This is sentence number ${index}.`).join(' ');
    const chunks = toSpokenChunks(long, 100);

    expect(chunks.length).toBeGreaterThan(1);
    expect(Math.max(...chunks.map((chunk) => chunk.length))).toBeLessThanOrEqual(100);
    // Nothing may be lost: every sentence has to be said.
    expect(chunks.join(' ').replace(/\s+/g, ' ')).toBe(long);
  });

  it('splits an over-long sentence on its commas', () => {
    const sentence = `We accept ${Array.from({ length: 20 }, (_, i) => `option ${i}`).join(', ')}.`;
    const chunks = toSpokenChunks(sentence, 80);

    expect(chunks.length).toBeGreaterThan(1);
    // Split at a natural pause, not mid-word.
    expect(chunks.every((chunk) => !/\boptio$|\bopti$/.test(chunk))).toBe(true);
  });

  it('has nothing to say about nothing', () => {
    expect(toSpokenChunks('')).toEqual([]);
    expect(toSpokenChunks('   ')).toEqual([]);
    expect(toSpokenChunks(null)).toEqual([]);
  });
});
