import { createHmac, timingSafeEqual } from 'node:crypto';

import { env } from '../config/env.js';
import { createLogger } from '../lib/logger.js';
import {
  TELEPHONY_SAMPLE_RATE,
  UtteranceDetector,
  mulawToPcm16,
  pcm16ToMulaw,
  pcmToWav,
} from '../lib/voice/audio.js';

const log = createLogger('telephony');

/**
 * Real phone calls (module 21.01).
 *
 * ## What is here, and what is honestly not
 *
 * Everything in this file that can be verified without a telephone account is
 * real and tested: the webhook signature check, the call-control markup, the
 * media-frame protocol, the µ-law conversion, and the turn detection that
 * decides when a caller has finished speaking. That is the majority of a
 * telephony integration and all of the parts where a mistake is silent.
 *
 * What cannot be exercised here is a call actually arriving. That needs a
 * provider account, a purchased number and — in India — completed business KYC.
 * Until `TELEPHONY_PROVIDER` is set, `capability()` says so plainly and nothing
 * pretends to be listening.
 *
 * ## Why the shape is Twilio's
 *
 * Not favouritism: Twilio's webhook-plus-media-stream protocol is the one
 * Exotel, Plivo and Vonage all copied, so this shape is the closest thing to a
 * standard. `provider` is an enum rather than a boolean for that reason — the
 * second provider is a different `buildAnswer` and a different signature check,
 * not a different architecture.
 *
 * ## The browser path does not come through here
 *
 * A browser sends complete, decodable clips over ordinary HTTP; a telephone
 * sends bare µ-law frames over a socket, forever. Those genuinely differ, and
 * pretending otherwise would mean a worse abstraction for both. They meet at
 * `voice.service.handleUtterance`, which takes one finished utterance.
 */

/** @returns {{ available: boolean, provider: string, reason?: string, number?: string }} */
export function telephonyCapability() {
  if (env.TELEPHONY_PROVIDER === 'none') {
    return {
      available: false,
      provider: 'none',
      reason:
        'No telephone provider is connected. Calls work in the browser; a real phone number ' +
        'needs TELEPHONY_PROVIDER, TELEPHONY_ACCOUNT_SID, TELEPHONY_AUTH_TOKEN and ' +
        'TELEPHONY_NUMBER.',
    };
  }

  if (!env.TELEPHONY_ACCOUNT_SID || !env.TELEPHONY_AUTH_TOKEN || !env.TELEPHONY_NUMBER) {
    return {
      available: false,
      provider: env.TELEPHONY_PROVIDER,
      reason: `${env.TELEPHONY_PROVIDER} is selected but its credentials are missing.`,
    };
  }

  return { available: true, provider: env.TELEPHONY_PROVIDER, number: env.TELEPHONY_NUMBER };
}

/**
 * Verify that a webhook really came from the provider (Twilio's scheme).
 *
 * The signature covers the full URL and every POST field, sorted by name and
 * concatenated — so changing a parameter invalidates it, which is the point.
 *
 * ## Why this is not optional
 *
 * The webhook URL is public and its shape is documented. Without the check,
 * anyone who guesses it can make this server open calls, run transcription and
 * bill a tenant for minutes nobody spoke. It is compared in constant time,
 * because a byte-by-byte comparison leaks the signature one character at a
 * time to anybody willing to make enough requests.
 *
 * @param {object} params
 * @param {string} params.url        the exact URL the provider was configured with
 * @param {object} params.body       the POST fields
 * @param {string} params.signature  the `X-Twilio-Signature` header
 * @returns {boolean}
 */
export function verifyWebhook({ url, body = {}, signature }) {
  return signedByProvider({ url, body, signature, token: env.TELEPHONY_AUTH_TOKEN });
}

/** The same check with a given account's token (2026-12-21): a workspace may bring its own. */
export function signedByProvider({ url, body = {}, signature, token }) {
  if (!token) {
    // Never "allowed because unconfigured". An unverifiable webhook on a
    // deployment with no telephony is a request that should not be there.
    log.error('A telephony webhook arrived but no auth token is configured');
    return false;
  }
  if (!signature) return false;

  const payload = Object.keys(body)
    .sort()
    .reduce((accumulator, key) => accumulator + key + String(body[key]), url);

  const expected = createHmac('sha1', token).update(payload, 'utf8').digest();

  let given;
  try {
    given = Buffer.from(signature, 'base64');
  } catch {
    return false;
  }

  // `timingSafeEqual` throws on a length mismatch, which is itself an answer.
  if (given.length !== expected.length) return false;
  return timingSafeEqual(given, expected);
}

/**
 * The call-control markup that answers an inbound call.
 *
 * Three things happen in order, and the order is the design:
 *
 * 1. the consent announcement, if this deployment records — **before** a single
 *    second is kept, which is the only order that is lawful in most places;
 * 2. the greeting, so the line is not silent while the socket connects;
 * 3. the media stream, which is where the conversation actually happens.
 *
 * @param {object} params
 * @param {string} params.streamUrl        wss:// endpoint for the media stream
 * @param {string} params.greeting
 * @param {string} [params.consentAnnouncement]
 * @returns {string} XML
 */
export function buildAnswer({ streamUrl, greeting, consentAnnouncement }) {
  const lines = ['<?xml version="1.0" encoding="UTF-8"?>', '<Response>'];

  if (consentAnnouncement) lines.push(`  <Say>${escapeXml(consentAnnouncement)}</Say>`);
  lines.push(`  <Say>${escapeXml(greeting)}</Say>`);

  /*
   * `<Connect><Stream>` rather than `<Start><Stream>`: the connected form is
   * bidirectional, which is what lets the agent speak back down the same
   * socket. The started form only listens, and an agent that cannot be heard
   * is not a voice agent.
   */
  lines.push('  <Connect>');
  lines.push(`    <Stream url="${escapeXml(streamUrl)}" />`);
  lines.push('  </Connect>');
  lines.push('</Response>');

  return lines.join('\n');
}

/** Hang up, saying why. */
export function buildHangup(message) {
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<Response>',
    `  <Say>${escapeXml(message)}</Say>`,
    '  <Hangup />',
    '</Response>',
  ].join('\n');
}

/**
 * Hand the call to a person (module 21.06).
 *
 * @param {string} number  E.164
 * @param {string} message what the caller hears while it rings
 */
export function buildTransfer(number, message) {
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<Response>',
    `  <Say>${escapeXml(message)}</Say>`,
    // The caller ID stays as the number they dialled, so the person picking up
    // sees their own business, not a stranger.
    `  <Dial callerId="${escapeXml(env.TELEPHONY_NUMBER ?? '')}">${escapeXml(number)}</Dial>`,
    '</Response>',
  ].join('\n');
}

function escapeXml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

// =============================================================================
//  The media stream
// =============================================================================

/**
 * One live phone call's audio.
 *
 * The provider sends JSON frames over a WebSocket: `start` once, then `media`
 * every twenty milliseconds carrying base64 µ-law, then `stop`. This turns that
 * into complete utterances and hands each to a callback — which is the same
 * callback the browser path ends up at.
 *
 * ## Frames are decoded before they are measured
 *
 * The turn detector works on PCM, not µ-law. µ-law is logarithmic, so its byte
 * values have no linear relationship to loudness: measuring energy on the raw
 * bytes reports near-silence as loud and would end every turn in the wrong
 * place. It is a mistake that produces a working-looking call with unusable
 * transcripts.
 */
export class MediaStream {
  /**
   * @param {object} params
   * @param {(utterance: { audio: Buffer, mimeType: string, filename: string, reason: string }) => Promise<void>} params.onUtterance
   * @param {(event: object) => void} [params.onEvent]
   * @param {(frame: object) => void} params.send  writes a frame back to the provider
   */
  constructor({ onUtterance, onEvent, send }) {
    this.onUtterance = onUtterance;
    this.onEvent = onEvent ?? (() => {});
    this.send = send;

    this.detector = new UtteranceDetector();
    this.streamSid = null;
    this.callSid = null;
    this.closed = false;
    /** Set while the agent is talking. See `handleFrame`. */
    this.speaking = false;
  }

  /**
   * Handle one frame from the provider.
   *
   * @param {string|Buffer} raw
   */
  async handleFrame(raw) {
    if (this.closed) return;

    let frame;
    try {
      frame = JSON.parse(typeof raw === 'string' ? raw : raw.toString('utf8'));
    } catch {
      log.warn('Skipped an unparseable media frame');
      return;
    }

    if (frame.event === 'start') {
      this.streamSid = frame.streamSid ?? frame.start?.streamSid ?? null;
      this.callSid = frame.start?.callSid ?? null;
      this.onEvent({ type: 'start', callSid: this.callSid, streamSid: this.streamSid });
      return;
    }

    if (frame.event === 'stop') {
      this.closed = true;
      // Whatever was mid-sentence when they hung up is still worth answering
      // for the transcript, even though nobody will hear the reply.
      const { utterance } = this.detector.flush();
      if (utterance) await this.#emit(utterance, 'hangup');
      this.onEvent({ type: 'stop', callSid: this.callSid });
      return;
    }

    if (frame.event !== 'media' || !frame.media?.payload) return;

    /*
     * Frames that arrive while the agent is talking are discarded.
     *
     * A telephone line is one channel: the agent's own voice comes straight
     * back down it, and without this the agent transcribes itself, answers its
     * own answer, and the call runs away. Barge-in — letting a caller interrupt
     * — needs echo cancellation and belongs with a real provider account to
     * test against.
     */
    if (this.speaking) return;

    const mulaw = Buffer.from(frame.media.payload, 'base64');
    const pcm = mulawToPcm16(mulaw);

    const { utterance, reason } = this.detector.push(pcm);
    if (utterance) await this.#emit(utterance, reason);
  }

  async #emit(pcm, reason) {
    this.onEvent({ type: 'utterance', reason, samples: pcm.length / 2 });

    await this.onUtterance({
      // Wrapped in a container, because a transcription API has no other way to
      // know this is 8 kHz mono.
      audio: wavFromPcm(pcm),
      mimeType: 'audio/wav',
      filename: 'call.wav',
      reason,
    });
  }

  /**
   * Play audio down the line.
   *
   * @param {Buffer} pcm  16-bit PCM at the line's sample rate
   */
  async play(pcm) {
    if (this.closed || !this.streamSid) return;

    this.speaking = true;

    try {
      const mulaw = pcm16ToMulaw(pcm);

      /*
       * Sent in 20ms frames — 160 bytes at 8 kHz — because that is what the
       * protocol expects. One large payload is accepted by some providers and
       * silently truncated by others.
       */
      for (let offset = 0; offset < mulaw.length; offset += 160) {
        this.send({
          event: 'media',
          streamSid: this.streamSid,
          media: { payload: mulaw.subarray(offset, offset + 160).toString('base64') },
        });
      }

      // A mark comes back when the audio has finished playing, which is how the
      // line knows the agent's turn is over.
      this.send({ event: 'mark', streamSid: this.streamSid, mark: { name: 'reply-done' } });
    } finally {
      this.speaking = false;
    }
  }

  /** Discard anything queued — the caller started talking over the agent. */
  clear() {
    if (this.streamSid) this.send({ event: 'clear', streamSid: this.streamSid });
  }
}

/**
 * PCM in a WAV container, at the line's sample rate.
 *
 * A one-line re-export so the media stream and its tests cannot disagree about
 * what a telephone utterance looks like, and so the sample rate is stated in
 * exactly one place.
 */
export function wavFromPcm(pcm) {
  return pcmToWav(pcm, { sampleRate: TELEPHONY_SAMPLE_RATE });
}
