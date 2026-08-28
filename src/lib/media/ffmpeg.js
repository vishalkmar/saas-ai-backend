import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

import { env } from '../../config/env.js';
import { exposeMessage } from '../../parsers/parse-error.js';
import { createLogger } from '../logger.js';

const log = createLogger('ffmpeg');
const run = promisify(execFile);

/**
 * Video, via ffmpeg (module 15.04).
 *
 * ## Why a system binary rather than a bundled one
 *
 * `ffmpeg-static` would remove the dependency on the host, at the cost of an
 * 80MB platform-specific binary in `node_modules` — downloaded by every
 * developer and every build, for a capability most deployments will not use.
 * Every Linux distribution already packages ffmpeg, so this detects it the way
 * ClamAV is detected in Phase 13: present and video works, absent and video
 * uploads fail with a message naming exactly what to install.
 *
 * ## Files on disk, not buffers
 *
 * ffmpeg reads and writes files. It can be driven through pipes, but not for
 * formats that need to seek — and MP4 keeps its index at the end, so a piped
 * MP4 is unreadable. Everything therefore goes through a temporary directory
 * that is removed whether the work succeeds or throws.
 */

/**
 * The *promise* is cached, not the answer.
 *
 * Assigning a promise happens synchronously, before anything is awaited, so
 * there is no window in which two callers each start their own probe and one
 * overwrites the other's result. It also means concurrent jobs share a single
 * `ffmpeg -version` rather than spawning one process each.
 *
 * @type {Promise<{ available: boolean, path?: string, reason?: string }>|null}
 */
let detection = null;

/** @returns {Promise<{ available: boolean, path?: string, reason?: string }>} */
export function ffmpegCapability() {
  detection ??= (async () => {
    const candidate = env.FFMPEG_PATH || 'ffmpeg';

    try {
      await run(candidate, ['-version'], { timeout: 10_000 });
      return { available: true, path: candidate };
    } catch {
      return {
        available: false,
        reason:
          'Reading video needs ffmpeg, which is not installed on this deployment. Install it, or ' +
          'set FFMPEG_PATH to point at it.',
      };
    }
  })();

  return detection;
}

/** Test seam, and a way to re-detect after installing it. */
export function resetFfmpegDetection() {
  detection = null;
}

async function requireFfmpeg() {
  const capability = await ffmpegCapability();
  if (!capability.available) {
    // Installing ffmpeg is a deployment change, not something a retry fixes.
    throw exposeMessage(new Error(capability.reason));
  }
  return capability.path;
}

/**
 * Work in a temporary directory that is always cleaned up.
 *
 * @template T
 * @param {(dir: string) => Promise<T>} fn
 * @returns {Promise<T>}
 */
async function inTempDir(fn) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-media-'));
  try {
    return await fn(dir);
  } finally {
    // A failed cleanup must not mask the real error, and must not fail a job
    // whose actual work succeeded.
    await fs.rm(dir, { recursive: true, force: true }).catch((error) => {
      log.warn({ err: error, dir }, 'Could not remove a temporary media directory');
    });
  }
}

/**
 * How long a media file runs, in seconds.
 *
 * Read before anything else, because the plan's duration limit has to be
 * enforced *before* an hour of audio is sent to a provider that charges by the
 * minute.
 *
 * @param {Buffer} buffer
 * @param {string} extension  e.g. `.mp4`
 * @returns {Promise<number|null>}
 */
export async function probeDuration(buffer, extension = '.bin') {
  const ffmpeg = await requireFfmpeg();
  const ffprobe = env.FFPROBE_PATH || ffmpeg.replace(/ffmpeg(\.exe)?$/i, 'ffprobe$1');

  return inTempDir(async (dir) => {
    const input = path.join(dir, `in${extension}`);
    await fs.writeFile(input, buffer);

    try {
      const { stdout } = await run(
        ffprobe,
        ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', input],
        { timeout: 60_000 },
      );
      const seconds = Number(String(stdout).trim());
      return Number.isFinite(seconds) && seconds > 0 ? Math.round(seconds) : null;
    } catch (error) {
      // Not fatal: a duration we cannot read means the per-plan limit falls
      // back to the file-size limit, which has already been applied.
      log.warn({ err: error }, 'Could not read a media duration');
      return null;
    }
  });
}

/**
 * Pull the audio track out of a video as mono 16kHz MP3.
 *
 * Mono and 16kHz because that is what every speech model resamples to anyway,
 * and sending stereo 48kHz means uploading four times the bytes for identical
 * output. On a long recording that is the difference between an upload that
 * completes and one that times out.
 *
 * @param {Buffer} buffer
 * @param {string} extension
 * @returns {Promise<Buffer>}
 */
export async function extractAudio(buffer, extension = '.mp4') {
  const ffmpeg = await requireFfmpeg();

  return inTempDir(async (dir) => {
    const input = path.join(dir, `in${extension}`);
    const output = path.join(dir, 'audio.mp3');
    await fs.writeFile(input, buffer);

    try {
      await run(
        ffmpeg,
        // prettier-ignore
        [
          '-hide_banner', '-loglevel', 'error',
          '-i', input,
          '-vn',                    // drop the video stream entirely
          '-ac', '1',               // mono
          '-ar', '16000',           // 16kHz
          '-b:a', '64k',
          '-y', output,
        ],
        { timeout: 15 * 60_000, maxBuffer: 10 * 1024 * 1024 },
      );
    } catch (error) {
      const message = String(error.stderr ?? error.message ?? '');

      // A video with no audio track is a real thing — a screen recording with
      // the microphone off — and it is the customer's file, not our failure.
      if (/does not contain any stream|Output file .* does not contain/i.test(message)) {
        throw exposeMessage(new Error('This video has no audio track to transcribe.'));
      }

      log.error({ err: error, stderr: message.slice(0, 500) }, 'Audio extraction failed');
      throw exposeMessage(new Error('The audio could not be read out of this video. It may be corrupt.'));
    }

    return fs.readFile(output);
  });
}

/**
 * Stills from across a video.
 *
 * Spread evenly by timestamp rather than taken as "scene changes": scene
 * detection on a talking-head recording returns either one frame or four
 * hundred, and the point here is a handful of representative images, not an
 * edit list.
 *
 * @param {Buffer} buffer
 * @param {string} extension
 * @param {{ count?: number, durationSeconds?: number|null }} [options]
 * @returns {Promise<Array<{ atSeconds: number, image: Buffer }>>}
 */
export async function extractKeyframes(buffer, extension = '.mp4', { count, durationSeconds } = {}) {
  const wanted = count ?? env.VIDEO_KEYFRAMES;
  if (wanted <= 0) return [];

  const ffmpeg = await requireFfmpeg();
  const duration = durationSeconds ?? (await probeDuration(buffer, extension));
  if (!duration) return [];

  return inTempDir(async (dir) => {
    const input = path.join(dir, `in${extension}`);
    await fs.writeFile(input, buffer);

    const frames = [];

    for (let i = 0; i < wanted; i += 1) {
      // Offset into the middle of each slice, so the first frame is not the
      // black leader every video starts with.
      const at = Math.floor((duration * (i + 0.5)) / wanted);
      const output = path.join(dir, `frame-${randomUUID().slice(0, 8)}.jpg`);

      try {
        await run(
          ffmpeg,
          // prettier-ignore
          [
            '-hide_banner', '-loglevel', 'error',
            '-ss', String(at),       // before -i, so ffmpeg seeks instead of decoding
            '-i', input,
            '-frames:v', '1',
            '-vf', 'scale=1024:-2',  // enough for a model to read a slide
            '-q:v', '4',
            '-y', output,
          ],
          { timeout: 120_000 },
        );

        frames.push({ atSeconds: at, image: await fs.readFile(output) });
      } catch (error) {
        // One unreadable frame is not a reason to lose the other three.
        log.warn({ err: error, at }, 'Could not extract a keyframe');
      }
    }

    return frames;
  });
}
