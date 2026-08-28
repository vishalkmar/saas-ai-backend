import path from 'node:path';

import { env } from '../config/env.js';
import { extractAudio, extractKeyframes, ffmpegCapability, probeDuration } from '../lib/media/ffmpeg.js';
import { captionImage, isVisionConfigured } from '../lib/media/vision.js';
import { transcribeAudio } from '../lib/media/speech.js';
import { DocumentBuilder } from './parsed-document.js';
import { ParseError } from './parse-error.js';

/**
 * Audio and video (modules 15.03, 15.04).
 *
 * ## Timestamps are the point
 *
 * A transcript stored as one string is a wall of text that retrieves badly and
 * cites nothing. Stored as timestamped blocks, a passage can say **"at 14:32"**
 * — which turns "your onboarding video says X" into something a customer can
 * scrub to and check, and gives chunking a boundary that is not arithmetic.
 *
 * Segments arrive from the provider a sentence or two at a time, which is far
 * too small to be a chunk on its own. They are grouped into roughly
 * paragraph-length spans here, keeping the start time of the first segment in
 * each.
 *
 * ## Video is audio plus a few stills
 *
 * The audio track carries nearly all of the meaning; the frames catch what was
 * shown and not said — a slide, a diagram, a screen. Four stills spread across
 * the recording is a deliberate compromise: enough to notice a deck, few enough
 * that a one-hour video does not cost a hundred vision calls.
 */

/** Roughly a paragraph. Long enough to retrieve on, short enough to cite. */
const SEGMENT_GROUP_SECONDS = 45;
const SEGMENT_GROUP_CHARS = 600;

/**
 * @param {Buffer} buffer
 * @param {{ filename?: string, mimeType?: string, durationSeconds?: number|null,
 *          onProgress?: (percent: number, note: string) => void }} [context]
 */
export async function parseAudio(buffer, { filename, mimeType, onProgress } = {}) {
  const builder = new DocumentBuilder('AUDIO');

  onProgress?.(10, 'Sending the audio for transcription');

  const transcript = await transcribeAudio(buffer, { filename, mimeType });

  onProgress?.(85, 'Writing up the transcript');

  const title = stripExtension(filename);
  if (title) builder.add({ kind: 'heading', level: 1, text: title });

  addTranscript(builder, transcript);

  onProgress?.(100, 'Done');

  return builder
    .withMeta({
      durationSeconds: transcript.durationSeconds,
      language: transcript.language,
      sttEngine: transcript.engine,
      segmentCount: transcript.segments.length,
      /*
       * Marked as machine-generated so the review screen can say so, and so a
       * customer reading a strange sentence knows where it came from. A
       * transcript presented as if somebody typed it is a transcript nobody
       * thinks to check.
       */
      generated: 'transcript',
    })
    .build();
}

/**
 * @param {Buffer} buffer
 * @param {{ filename?: string, onProgress?: (percent: number, note: string) => void }} [context]
 */
export async function parseVideo(buffer, { filename, onProgress } = {}) {
  const capability = await ffmpegCapability();
  if (!capability.available) throw new ParseError(capability.reason);

  const builder = new DocumentBuilder('VIDEO');
  const extension = path.extname(filename ?? '') || '.mp4';

  onProgress?.(5, 'Inspecting the video');
  const durationSeconds = await probeDuration(buffer, extension);

  onProgress?.(15, 'Separating the audio track');
  const audio = await extractAudio(buffer, extension);

  onProgress?.(30, 'Sending the audio for transcription');
  const transcript = await transcribeAudio(audio, {
    filename: `${stripExtension(filename) ?? 'video'}.mp3`,
    mimeType: 'audio/mpeg',
  });

  const title = stripExtension(filename);
  if (title) builder.add({ kind: 'heading', level: 1, text: title });

  addTranscript(builder, transcript);

  /*
   * Frames are described only when a vision model is configured, and their
   * absence is not a failure. A video is overwhelmingly its audio; refusing
   * the whole file because we cannot describe four stills would throw away
   * everything that was said in it.
   */
  let described = 0;

  if (isVisionConfigured() && env.VIDEO_KEYFRAMES > 0) {
    onProgress?.(75, 'Looking at what was on screen');

    const frames = await extractKeyframes(buffer, extension, { durationSeconds });

    for (const [index, frame] of frames.entries()) {
      onProgress?.(75 + Math.round((15 * (index + 1)) / Math.max(1, frames.length)), 'Describing a frame');

      try {
        const caption = await captionImage(frame.image, { mimeType: 'image/jpeg' });
        if (!caption) continue;

        builder.add({
          kind: 'paragraph',
          text: `On screen at ${formatTimestamp(frame.atSeconds)}: ${caption}`,
        });
        described += 1;
      } catch (error) {
        // One frame failing is not worth losing the transcript over.
        builder.warn('Some frames of this video could not be described.');
        void error;
      }
    }
  } else if (env.VIDEO_KEYFRAMES > 0) {
    builder.warn(
      'Only the audio of this video was read. Describing what is on screen needs a vision model, ' +
        'which is not enabled on this deployment.',
    );
  }

  onProgress?.(100, 'Done');

  return builder
    .withMeta({
      durationSeconds: durationSeconds ?? transcript.durationSeconds,
      language: transcript.language,
      sttEngine: transcript.engine,
      segmentCount: transcript.segments.length,
      framesDescribed: described,
      generated: 'transcript',
    })
    .build();
}

/**
 * Group the provider's segments into paragraph-length blocks.
 *
 * Each block is prefixed with its start time, in the transcript itself rather
 * than only in metadata: the timestamp has to survive into the chunk's text,
 * because that is what the model reads when it composes a citation.
 */
function addTranscript(builder, transcript) {
  if (transcript.segments.length === 0) {
    builder.add({ kind: 'paragraph', text: transcript.text });
    return;
  }

  let group = [];
  let groupStart = transcript.segments[0].start;

  const flush = () => {
    if (group.length === 0) return;
    builder.add({
      kind: 'paragraph',
      text: `[${formatTimestamp(groupStart)}] ${group.join(' ')}`,
    });
    group = [];
  };

  for (const segment of transcript.segments) {
    if (group.length === 0) groupStart = segment.start;

    group.push(segment.text);

    const spanSeconds = segment.end - groupStart;
    const spanChars = group.join(' ').length;

    if (spanSeconds >= SEGMENT_GROUP_SECONDS || spanChars >= SEGMENT_GROUP_CHARS) flush();
  }

  flush();
}

/** `934` → `15:34`; `4212` → `1:10:12`. */
export function formatTimestamp(seconds) {
  const total = Math.max(0, Math.round(Number(seconds) || 0));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const secs = total % 60;

  const pad = (n) => String(n).padStart(2, '0');
  return hours > 0 ? `${hours}:${pad(minutes)}:${pad(secs)}` : `${minutes}:${pad(secs)}`;
}

function stripExtension(filename) {
  return filename ? filename.replace(/\.[^.]+$/, '') : null;
}
