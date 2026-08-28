import { env } from '../../config/env.js';
import { UpstreamError } from '../errors.js';
import { createLogger } from '../logger.js';

const log = createLogger('vision');

/**
 * A vision-language model, over an OpenAI-compatible chat endpoint.
 *
 * Any provider that accepts image content parts works — the NVIDIA NIM
 * endpoint this project already uses for text, OpenAI, or anything
 * self-hosted. The image travels as a base64 data URL rather than a link,
 * because a link would have to be publicly reachable, and a customer's
 * documents are not.
 *
 * ## Two prompts, deliberately different
 *
 * Reading text and describing a picture are different jobs and a single prompt
 * does both badly: asked to "describe this image", a model summarises a page of
 * text as "a document containing pricing information" and loses every figure.
 * Asked to transcribe a photograph of a warehouse, it invents signage.
 */

const READ_PROMPT =
  'Transcribe every piece of text visible in this image, exactly as written, preserving the ' +
  'reading order and the line structure. Do not summarise, explain, translate, or add commentary. ' +
  'If the image contains no legible text at all, reply with exactly: NO_TEXT';

const CAPTION_PROMPT =
  'Describe what this image shows, in two or three plain sentences, for someone who cannot see it. ' +
  'Mention the objects, the setting, and any text on signs or labels. Do not speculate about ' +
  'anything not visible.';

/** @returns {boolean} */
export function isVisionConfigured() {
  return Boolean(env.VISION_MODEL && env.VISION_BASE_URL && env.VISION_API_KEY);
}

/**
 * Transcribe the text in an image.
 *
 * @param {Buffer} buffer
 * @param {{ mimeType?: string }} [context]
 * @returns {Promise<string>} empty when the model reports no text
 */
export async function readImageText(buffer, { mimeType } = {}) {
  const answer = await ask(READ_PROMPT, buffer, mimeType);

  // The sentinel keeps "there is no text here" distinct from "the model
  // decided to write a sentence about there being no text", which would
  // otherwise be indexed as if it were the image's content.
  return /^\s*NO_TEXT\s*$/i.test(answer) ? '' : answer.trim();
}

/**
 * Describe an image.
 *
 * @param {Buffer} buffer
 * @param {{ mimeType?: string }} [context]
 * @returns {Promise<string|null>}
 */
export async function captionImage(buffer, { mimeType } = {}) {
  const caption = (await ask(CAPTION_PROMPT, buffer, mimeType)).trim();
  return caption || null;
}

async function ask(prompt, buffer, mimeType) {
  if (!isVisionConfigured()) {
    throw new UpstreamError('vision', new Error('No vision model is configured'));
  }

  const dataUrl = `data:${mimeType || 'image/png'};base64,${buffer.toString('base64')}`;

  let response;
  try {
    response = await fetch(`${env.VISION_BASE_URL.replace(/\/+$/, '')}/chat/completions`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${env.VISION_API_KEY}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: env.VISION_MODEL,
        messages: [
          {
            role: 'user',
            content: [
              { type: 'text', text: prompt },
              { type: 'image_url', image_url: { url: dataUrl } },
            ],
          },
        ],
        // Low, because both jobs are reporting rather than composing. A
        // creative transcription is a wrong one.
        temperature: 0.1,
        max_tokens: 2048,
      }),
      signal: AbortSignal.timeout(120_000),
    });
  } catch (cause) {
    throw new UpstreamError('vision', cause);
  }

  if (!response.ok) {
    const body = await response.text().catch(() => '');
    log.error({ status: response.status, body: body.slice(0, 400) }, 'Vision model rejected a request');
    throw new UpstreamError('vision', new Error(`Vision model returned ${response.status}`));
  }

  const payload = await response.json();
  const content = payload?.choices?.[0]?.message?.content;

  // Some providers return the content as an array of parts even for text.
  if (Array.isArray(content)) {
    return content
      .map((part) => (typeof part === 'string' ? part : (part?.text ?? '')))
      .join('')
      .trim();
  }

  return String(content ?? '').trim();
}
