import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { strategyFor } from '../../src/config/chunking.js';
import { chunkDocument } from '../../src/parsers/chunk.js';
import { makeTextPng } from '../helpers/text-image.js';

/**
 * Phase 15, module 15.08 — the media pipeline.
 *
 * ## What is stubbed, and what is not
 *
 * Speech and vision are third parties behind an API key. They are stubbed here
 * for the same reason Cashfree and Brevo are: a suite that calls them fails
 * whenever somebody else has a bad day, costs money per run, and tests their
 * accuracy rather than our handling of it.
 *
 * **Tesseract is not stubbed**, because it runs in-process with vendored data
 * and there is a specific regression worth guarding: pointing `langPath` at the
 * wrong directory does not raise an error, it makes OCR hang forever. That bug
 * existed in this phase and would come back unnoticed.
 *
 * The assertions on it are deliberately loose. The fixture font is a 5×7 bitmap
 * drawn by hand, and Tesseract — trained on real typefaces — reads `R` as `F`
 * in it. Asserting exact characters would be asserting the quality of a font
 * this codebase invented, not the behaviour of the pipeline.
 */

const stubs = vi.hoisted(() => ({
  transcript: null,
  caption: null,
  visionText: null,
  visionConfigured: false,
  transcribeError: null,
}));

/*
 * `env` is frozen in production, which is right — configuration that code can
 * reassign at runtime is configuration nobody can reason about. These tests
 * need to vary a couple of settings, so the module is replaced with a mutable
 * copy of the real one rather than the real object being thawed.
 */
vi.mock('../../src/config/env.js', async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, env: { ...actual.env } };
});

/*
 * The stub marks its error the way the real module does. A mock that omits
 * `expose` would pass while the wrapper silently replaced the message naming
 * STT_BASE_URL with a generic one about the file — which is the bug this
 * suite exists to catch.
 */
vi.mock('../../src/lib/media/speech.js', async () => {
  const { exposeMessage } = await import('../../src/parsers/parse-error.js');
  return {
    speechCapability: () =>
      stubs.transcript
        ? { available: true }
        : { available: false, reason: 'Transcription is not enabled on this deployment.' },
    transcribeAudio: vi.fn(async () => {
      if (stubs.transcribeError) throw stubs.transcribeError;
      if (!stubs.transcript) {
        throw exposeMessage(new Error('Transcription is not enabled on this deployment.'));
      }
      return stubs.transcript;
    }),
  };
});

vi.mock('../../src/lib/media/vision.js', () => ({
  isVisionConfigured: () => stubs.visionConfigured,
  captionImage: vi.fn(async () => stubs.caption),
  readImageText: vi.fn(async () => stubs.visionText ?? ''),
}));

const { parseAudio, formatTimestamp } = await import('../../src/parsers/media.parser.js');
const { parseImage } = await import('../../src/parsers/image.parser.js');
const { ocrCapability, stopOcr } = await import('../../src/lib/media/ocr.js');
const { ffmpegCapability, resetFfmpegDetection } = await import('../../src/lib/media/ffmpeg.js');

beforeEach(() => {
  stubs.transcript = null;
  stubs.caption = null;
  stubs.visionText = null;
  stubs.visionConfigured = false;
  stubs.transcribeError = null;
});

afterEach(() => {
  resetFfmpegDetection();
});

afterAll(async () => {
  // The Tesseract worker is a live WASM instance. Left running, it looks
  // exactly like a hung test at teardown.
  await stopOcr();
});

// =============================================================================
//  Timestamps
// =============================================================================

describe('formatTimestamp', () => {
  it('reads the way somebody would say it', () => {
    expect(formatTimestamp(0)).toBe('0:00');
    expect(formatTimestamp(9)).toBe('0:09');
    expect(formatTimestamp(934)).toBe('15:34');
    // An hour-long recording needs the hour, and `74:12` is not a timestamp
    // anybody can scrub to.
    expect(formatTimestamp(4212)).toBe('1:10:12');
  });

  it('does not produce something misleading from nonsense', () => {
    expect(formatTimestamp(null)).toBe('0:00');
    expect(formatTimestamp(-5)).toBe('0:00');
  });
});

// =============================================================================
//  Audio
// =============================================================================

describe('audio transcripts', () => {
  const segments = (count, secondsEach = 10) =>
    Array.from({ length: count }, (_, i) => ({
      start: i * secondsEach,
      end: (i + 1) * secondsEach,
      text: `Sentence number ${i} about refunds and delivery windows.`,
    }));

  it('groups the provider’s segments into paragraphs and keeps their start time', async () => {
    stubs.transcript = {
      text: 'ignored, the segments are what matter',
      segments: segments(12),
      language: 'en',
      durationSeconds: 120,
      engine: 'test-stt',
    };

    const parsed = await parseAudio(Buffer.from('audio'), { filename: 'standup.mp3' });
    const paragraphs = parsed.blocks.filter((block) => block.kind === 'paragraph');

    // Twelve ten-second segments is far too granular to be twelve chunks.
    expect(paragraphs.length).toBeGreaterThan(1);
    expect(paragraphs.length).toBeLessThan(12);

    /*
     * The timestamp is in the text, not only in metadata. That is what the
     * model reads when it composes a citation — "your standup recording, at
     * 1:30" — and metadata never reaches it.
     */
    expect(paragraphs[0].text).toMatch(/^\[0:00\] /);
    expect(paragraphs[1].text).toMatch(/^\[\d+:\d\d\] /);
  });

  it('falls back to the whole text when the provider returns no segments', async () => {
    stubs.transcript = {
      text: 'A provider that only returns plain text.',
      segments: [],
      language: null,
      durationSeconds: null,
      engine: 'test-stt',
    };

    const parsed = await parseAudio(Buffer.from('audio'), { filename: 'a.mp3' });
    expect(parsed.blocks.some((b) => b.text.includes('only returns plain text'))).toBe(true);
  });

  it('marks the transcript as machine-generated', async () => {
    stubs.transcript = {
      text: 'x',
      segments: segments(1),
      language: 'en',
      durationSeconds: 10,
      engine: 'test-stt',
    };

    const parsed = await parseAudio(Buffer.from('audio'), { filename: 'a.mp3' });

    // The review screen reads this. A transcript presented as if a person
    // typed it is a transcript nobody thinks to check.
    expect(parsed.meta.generated).toBe('transcript');
    expect(parsed.meta.sttEngine).toBe('test-stt');
  });

  it('fails with what to configure when transcription is not set up', async () => {
    await expect(parseAudio(Buffer.from('audio'), { filename: 'a.mp3' })).rejects.toThrow(
      /not enabled on this deployment/i,
    );
  });

  it('treats a missing provider as permanent, so it is not retried three times', async () => {
    await expect(parseAudio(Buffer.from('audio'), { filename: 'a.mp3' })).rejects.toMatchObject({
      permanent: true,
    });
  });
});

// =============================================================================
//  Images
// =============================================================================

describe('images', () => {
  it('quotes the text in a screenshot rather than summarising it', async () => {
    stubs.visionConfigured = true;
    stubs.visionText = 'Starter 999\nGrowth 2999\nEnterprise 9999';

    const parsed = await parseImage(Buffer.from('png'), {
      filename: 'pricing.png',
      mimeType: 'image/png',
    });

    // A summary would be "a table of prices" and would lose every figure.
    expect(parsed.blocks.some((b) => b.text.includes('Enterprise 9999'))).toBe(true);
    expect(parsed.meta.transcribed).toBe(true);
    expect(parsed.meta.described).toBe(false);
  });

  it('describes a photograph that has no text in it', async () => {
    stubs.visionConfigured = true;
    stubs.visionText = '';
    stubs.caption = 'A warehouse aisle with blue racking stacked to the ceiling.';

    const parsed = await parseImage(Buffer.from('png'), { filename: 'site.jpg', mimeType: 'image/jpeg' });

    expect(parsed.meta.described).toBe(true);
    /*
     * Labelled, so a passage cannot be mistaken for something the customer
     * wrote. An unlabelled description read back as documentation is a small
     * lie the agent repeats confidently.
     */
    expect(parsed.blocks.some((b) => b.text.startsWith('Image description:'))).toBe(true);
  });

  it('keeps both when a photograph also has a sign in it', async () => {
    stubs.visionConfigured = true;
    // Under OCR_MIN_CHARS, so it is treated as an image rather than a document
    // — but the words that are there are still worth keeping.
    stubs.visionText = 'OPEN 9-5';
    stubs.caption = 'A shopfront with an open sign.';

    const parsed = await parseImage(Buffer.from('png'), { filename: 'shop.jpg' });

    expect(parsed.blocks.some((b) => b.text.includes('OPEN 9-5'))).toBe(true);
    expect(parsed.blocks.some((b) => b.text.includes('shopfront'))).toBe(true);
  });

  it('fails rather than storing an empty document when nothing can be read', async () => {
    stubs.visionConfigured = true;
    stubs.visionText = '';
    stubs.caption = null;

    // Storing nothing and reporting success would tell the customer their file
    // is ready when the agent learned nothing from it.
    await expect(parseImage(Buffer.from('png'), { filename: 'blank.png' })).rejects.toThrow(
      /Nothing could be read/i,
    );
  });

  it('reports progress, because OCR on a large scan is not instant', async () => {
    stubs.visionConfigured = true;
    stubs.visionText = 'Some readable text in the image.';

    const seen = [];
    await parseImage(Buffer.from('png'), {
      filename: 'x.png',
      onProgress: (percent, note) => seen.push({ percent, note }),
    });

    expect(seen.at(-1).percent).toBe(100);
    expect(seen.every((step) => step.percent >= 0 && step.percent <= 100)).toBe(true);
  });
});

describe('OCR engine selection', () => {
  const withEnv = async (values, fn) => {
    const { env } = await import('../../src/config/env.js');
    const previous = {};
    for (const [key, value] of Object.entries(values)) {
      previous[key] = env[key];
      env[key] = value;
    }
    try {
      return fn();
    } finally {
      for (const [key, value] of Object.entries(previous)) env[key] = value;
    }
  };

  it('uses Tesseract when no vision model is configured', async () => {
    stubs.visionConfigured = false;
    await withEnv({ OCR_DRIVER: 'auto' }, () => {
      expect(ocrCapability()).toEqual({ available: true, engine: 'tesseract' });
    });
  });

  it('prefers the vision model when there is one', async () => {
    stubs.visionConfigured = true;
    await withEnv({ OCR_DRIVER: 'auto' }, () => {
      expect(ocrCapability().engine).toBe('vision');
    });
  });

  it('says so plainly when the vision driver is demanded but unconfigured', async () => {
    stubs.visionConfigured = false;
    await withEnv({ OCR_DRIVER: 'vision' }, () => {
      const capability = ocrCapability();
      expect(capability.available).toBe(false);
      expect(capability.reason).toMatch(/no vision model is configured/i);
    });
  });

  it('can be switched off entirely', async () => {
    await withEnv({ OCR_DRIVER: 'off' }, () => {
      expect(ocrCapability().available).toBe(false);
    });
  });
});

describe('Tesseract, for real', () => {
  it('reads a generated image without hanging', async () => {
    /*
     * The regression this guards: `langPath` pointed at the package root
     * instead of its version subdirectory. Tesseract then requests a file
     * that is not there and never finishes initialising — no error, no
     * timeout, just a job that runs forever.
     *
     * The assertions are loose on purpose; see the note at the top of this
     * file about the fixture font.
     */
    stubs.visionConfigured = false;

    const png = makeTextPng(['REFUND POLICY', 'RETURNS WITHIN 30 DAYS'], { scale: 8 });
    const parsed = await parseImage(png, { filename: 'policy.png', mimeType: 'image/png' });

    expect(parsed.meta.ocrEngine).toBe('tesseract');
    expect(parsed.meta.transcribed).toBe(true);
    expect(parsed.meta.ocrConfidence).toBeGreaterThan(0);

    const body = parsed.blocks
      .filter((block) => block.kind === 'paragraph')
      .map((block) => block.text)
      .join(' ');

    expect(body.length).toBeGreaterThan(10);
    // "30" is two digits Tesseract gets right in this font even where it
    // confuses letters, and it is the one substantive fact in the image.
    expect(body).toMatch(/\d/);
  }, // Generous: a cold worker instantiates WASM and loads the language data.
  60_000);
});

// =============================================================================
//  ffmpeg
// =============================================================================

describe('video without ffmpeg', () => {
  it('reports what to install rather than failing generically', async () => {
    const { env } = await import('../../src/config/env.js');
    const previous = env.FFMPEG_PATH;
    env.FFMPEG_PATH = 'definitely-not-a-real-binary-name';
    resetFfmpegDetection();

    try {
      const capability = await ffmpegCapability();
      expect(capability.available).toBe(false);
      expect(capability.reason).toMatch(/ffmpeg/i);
      expect(capability.reason).toMatch(/FFMPEG_PATH/);
    } finally {
      env.FFMPEG_PATH = previous;
      resetFfmpegDetection();
    }
  });

  it('detects once and reuses the answer', async () => {
    const first = await ffmpegCapability();
    const second = await ffmpegCapability();
    // The promise is cached, not the value, so concurrent jobs share one probe
    // rather than spawning a process each.
    expect(second).toBe(first);
  });
});

// =============================================================================
//  Chunking media
// =============================================================================

describe('chunking a transcript', () => {
  it('groups speech more generously than writing', () => {
    // A minute of talking carries far fewer useful words than a minute of
    // reading. Document-sized chunks would each cover twenty seconds of audio
    // and retrieve fragments of sentences.
    expect(strategyFor('AUDIO').targetChars).toBeGreaterThan(strategyFor('DOCX').targetChars);
    expect(strategyFor('AUDIO').overlapChars).toBeGreaterThan(0);
  });

  it('keeps a whole image in one passage', () => {
    expect(strategyFor('IMAGE').targetChars).toBeGreaterThanOrEqual(2000);
    expect(strategyFor('IMAGE').splitOnHeadings).toBe(false);
  });

  it('carries the timestamp into the stored passage', async () => {
    stubs.transcript = {
      text: 'x',
      segments: Array.from({ length: 30 }, (_, i) => ({
        start: i * 20,
        end: (i + 1) * 20,
        text: `A sentence of transcript number ${i} that is reasonably long so chunks fill up.`,
      })),
      language: 'en',
      durationSeconds: 600,
      engine: 'test-stt',
    };

    const parsed = await parseAudio(Buffer.from('audio'), { filename: 'long.mp3' });
    const chunks = chunkDocument(parsed);

    expect(chunks.length).toBeGreaterThan(1);
    // Every chunk has to be citable on its own; one without a timestamp is a
    // passage the agent can quote but nobody can find.
    for (const chunk of chunks) expect(chunk.content).toMatch(/\[\d+:\d\d(:\d\d)?\]/);
  });
});
