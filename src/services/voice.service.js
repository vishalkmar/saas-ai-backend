import { randomUUID } from 'node:crypto';

import { env } from '../config/env.js';
import { ConflictError, NotFoundError, ValidationError } from '../lib/errors.js';
import { createLogger } from '../lib/logger.js';
import { transcribeAudio, speechCapability } from '../lib/media/speech.js';
import { synthesise, toSpokenChunks, ttsCapability } from '../lib/media/tts.js';
import { prisma } from '../lib/prisma.js';
import { storage } from '../lib/storage.js';
import { runAsSystem } from '../lib/tenant-scope.js';
import { ask } from './conversation.service.js';
import { emitEvent } from './notification.service.js';
import { recordUsage } from './usage.service.js';
import { trackObject } from './storage-inventory.service.js';

const log = createLogger('voice');

/**
 * A spoken conversation (modules 21.02–21.06, 21.08).
 *
 * ## One engine, two ways in
 *
 * A browser and a telephone deliver audio completely differently — one produces
 * a complete container per utterance, the other a bare stream of 8 kHz µ-law
 * frames — but they converge here, at `handleUtterance`, which takes a complete
 * clip of one person speaking. Everything above that line is transport; nothing
 * below it knows or cares which one it was.
 *
 * That is why the telephony adapter is thin. It turns frames into utterances
 * (`UtteranceDetector`) and calls the same function the browser does.
 *
 * ## The agent is the Phase 18 agent
 *
 * Not a voice-specific variant. A transcript is a question, `ask` answers it
 * with the same retrieval, the same persona, the same guardrails and the same
 * refusal, and the answer is then spoken. An agent that behaves differently on
 * the phone is an agent nobody can reason about — and it would be the voice
 * version that quietly lost the guardrails.
 *
 * ## Sessions are in memory, transcripts are in the database
 *
 * A live call is ephemeral: it belongs to one process for a few minutes and
 * ends. Persisting per-frame state would write thousands of rows for something
 * that is meaningless the moment the call drops. What matters afterwards — the
 * transcript, the recording, the duration, the minutes billed — is in Postgres
 * from the first turn.
 *
 * The cost is that a live call does not survive a deploy. That is honest and
 * unavoidable without a media server; the call ends, and the transcript of what
 * was said up to that point is intact.
 */

/** Live sessions, by id. See the note above about why this is memory. */
const sessions = new Map();

/**
 * The same sessions, by the provider's own call id.
 *
 * A telephony webhook knows the call by *its* identifier and has never seen
 * ours — the "call ended" callback carries a `CallSid` and nothing else. Without
 * this, every telephone call would be swept out on a timeout instead of closed
 * when it ended, and billed for the wrong number of minutes.
 */
const byExternalId = new Map();

/** @returns {{ transcription: object, speech: object, recording: boolean }} */
export function voiceCapability() {
  const transcription = speechCapability();
  const speech = ttsCapability();

  return {
    transcription,
    speech,
    /*
     * A call needs to *hear*. Speaking is optional — the transcript is shown
     * either way, and a written answer beats an error.
     */
    available: transcription.available,
    reason: transcription.available ? null : transcription.reason,
    recording: env.VOICE_RECORDING_ENABLED,
  };
}

/**
 * Open a call (module 21.01, browser side).
 *
 * @param {object} params
 * @param {string} params.tenantId
 * @param {string} params.agentId
 * @param {string} [params.channel]
 * @param {string} [params.externalId]   the provider's own call id, for telephony
 * @param {object} [params.endUser]
 * @param {object} [params.config]       a persona override — the playground's draft mode
 * @param {boolean} [params.record]
 */
export async function openSession({
  tenantId,
  agentId,
  channel = 'VOICE',
  externalId,
  endUser,
  config,
  record,
}) {
  const agent = await prisma.agent.findFirst({
    where: { id: agentId, tenantId, deletedAt: null },
    select: { id: true, name: true },
  });
  if (!agent) throw new NotFoundError('Agent');

  const capability = voiceCapability();
  if (!capability.available) {
    const error = new ValidationError(
      [{ field: 'voice', message: capability.reason }],
      'This deployment cannot take calls yet.',
    );
    error.status = 503;
    throw error;
  }

  /*
   * Recording needs both the deployment to allow it and the caller to be told.
   *
   * Never silently: a recording nobody was told about is illegal in much of the
   * world and a betrayal everywhere else. `consentAnnouncement` is what the
   * caller hears first, and nothing is kept before it has been played.
   */
  const recording = Boolean(record) && env.VOICE_RECORDING_ENABLED;

  const session = {
    id: randomUUID(),
    tenantId,
    agentId,
    channel,
    externalId: externalId ?? null,
    endUser: endUser ?? null,
    config: config ?? null,
    conversationId: null,
    startedAt: Date.now(),
    lastActivityAt: Date.now(),
    turns: 0,
    /** Utterances kept for the recording, in order. */
    recording: recording ? [] : null,
    recordingConsented: false,
    transferredTo: null,
    /** Consecutive turns the agent could not answer. See `shouldTransfer`. */
    unanswered: 0,
    closed: false,
  };

  sessions.set(session.id, session);
  if (session.externalId) byExternalId.set(session.externalId, session.id);
  sweepExpired();

  log.info({ sessionId: session.id, tenantId, agentId, channel, recording }, 'Opened a call');

  return {
    sessionId: session.id,
    agent: { id: agent.id, name: agent.name },
    capability,
    recording,
    consentAnnouncement: recording ? consentAnnouncement() : null,
    /*
     * The greeting is spoken before the caller says anything. A call that opens
     * in silence is one the caller assumes has not connected.
     */
    greeting: `Hello, you're through to ${agent.name}. How can I help?`,
  };
}

/** What a caller is told before a single second is kept. */
export function consentAnnouncement() {
  return (
    'This call may be recorded so we can improve how we answer. ' +
    'If you would rather it was not, say so now and we will stop recording.'
  );
}

/**
 * The caller's answer to the consent announcement (module 21.05).
 *
 * Refusal is honoured immediately and irreversibly for this call: what has been
 * buffered is discarded rather than kept "just this once".
 */
export function setRecordingConsent(sessionId, consented, tenantId) {
  const session = requireSession(sessionId, tenantId);

  if (!consented) {
    session.recording = null;
    session.recordingConsented = false;
    log.info({ sessionId }, 'Caller declined recording; buffered audio discarded');
  } else {
    session.recordingConsented = true;
  }

  return { recording: Boolean(session.recording) && session.recordingConsented };
}

/**
 * One turn: audio in, an answer out (modules 21.02–21.04).
 *
 * @param {object} params
 * @param {string} params.sessionId
 * @param {Buffer} params.audio       one complete utterance
 * @param {string} [params.mimeType]
 * @param {string} [params.filename]
 * @param {boolean} [params.interim]  transcribe only; do not ask the agent
 * @param {boolean} [params.speak]    synthesise the reply
 * @param {AbortSignal} [params.signal]
 */
export async function handleUtterance({
  sessionId,
  audio,
  mimeType = 'audio/wav',
  filename = 'utterance.wav',
  interim = false,
  speak = true,
  signal,
  tenantId,
}) {
  const session = requireSession(sessionId, tenantId);
  session.lastActivityAt = Date.now();

  const startedAt = Date.now();

  const transcript = await transcribeAudio(audio, { filename, mimeType });
  const said = transcript.text.trim();

  /*
   * An interim segment is transcribed and returned without asking anything.
   *
   * This is what makes the transcript appear as somebody speaks rather than
   * after they finish, and it must never reach the agent — answering half a
   * sentence is worse than waiting for the whole one.
   */
  if (interim) {
    return { interim: true, transcript: said, sttMs: Date.now() - startedAt };
  }

  if (session.recording && session.recordingConsented) {
    session.recording.push({ audio, mimeType, at: Date.now() - session.startedAt });
  }

  if (!said) {
    /*
     * Silence, or speech the transcriber could not make out. Asking the agent
     * about an empty string retrieves nothing and answers with the fallback,
     * which sounds to the caller like the agent ignored them.
     */
    return {
      transcript: '',
      answer: null,
      reply: "Sorry, I didn't catch that — could you say it again?",
      answered: false,
      reason: 'inaudible',
      speech: null,
      sttMs: Date.now() - startedAt,
    };
  }

  const result = await ask({
    tenantId: session.tenantId,
    agentId: session.agentId,
    question: said,
    conversationId: session.conversationId ?? undefined,
    channel: session.channel,
    externalId: session.externalId ?? undefined,
    endUser: session.endUser ?? undefined,
    config: session.config ?? undefined,
    signal,
  });

  session.conversationId = result.conversationId;
  session.turns += 1;
  session.unanswered = result.answered ? 0 : session.unanswered + 1;

  const transfer = shouldTransfer(session, said);

  /*
   * A transferring agent says the handover line, not its own answer. Reading a
   * fallback out and *then* saying "let me put you through" is the phone
   * equivalent of being told twice that nobody can help.
   */
  const reply = transfer ? transfer.message : result.answer;

  /*
   * Spoken from the cleaned text, not the written reply.
   *
   * A voice reads "[1]" aloud as "bracket one" and "**thirty days**" as
   * "asterisk asterisk". Citation markers are for a screen; on a call they are
   * noise the listener cannot skip past.
   */
  const spokenAs = toSpokenChunks(reply);

  let speech = null;
  if (speak && spokenAs.length > 0 && ttsCapability().available) {
    try {
      speech = await synthesise(spokenAs.join(' '), { signal });
    } catch (error) {
      // Audio is the optional half. A turn with a transcript and no sound is a
      // usable conversation; a failed turn is not.
      log.warn({ err: error, sessionId }, 'Could not speak the reply; sending text only');
    }
  }

  if (transfer) await beginTransfer(session, transfer);

  return {
    transcript: said,
    answer: result.answer,
    reply,
    answered: result.answered,
    reason: result.reason,
    citations: result.citations,
    conversationId: result.conversationId,
    messageId: result.messageId,
    transfer: transfer ?? null,
    speech: speech
      ? { audio: speech.audio, mimeType: speech.mimeType, ttsMs: speech.latencyMs }
      : null,
    /** What the caller will hear, split the way it will be spoken. */
    spokenAs,
    sttMs: Date.now() - startedAt,
  };
}

/**
 * Should this call go to a person? (module 21.06)
 *
 * Three triggers, and the order matters:
 *
 * 1. **The caller asked.** Non-negotiable, and checked first. Somebody who says
 *    "put me through to a human" and is answered by the agent again will not
 *    ask a third time; they will hang up and tell somebody.
 * 2. **Two unanswered turns in a row.** One is a bad question or a gap in the
 *    documents. Two is the agent going in a circle, and the caller already
 *    knows it before the system does.
 * 3. **The conversation is long and going nowhere.** A guard against a loop
 *    neither party can break.
 */
export function shouldTransfer(session, said) {
  const text = String(said ?? '').toLowerCase();

  if (/\b(human|person|agent|someone|somebody|representative|operator|manager)\b/.test(text) &&
      /\b(speak|talk|transfer|connect|put me|get me|want|need)\b/.test(text)) {
    return {
      reason: 'requested',
      message: 'Of course — let me put you through to someone who can help.',
    };
  }

  if (session.unanswered >= 2) {
    return {
      reason: 'repeated_no_answer',
      message:
        'I am not finding that in what I have. Let me pass you to someone who can look properly.',
    };
  }

  if (session.turns >= 12 && session.unanswered > 0) {
    return {
      reason: 'long_conversation',
      message: 'We seem to be going in circles — let me get a person on to this.',
    };
  }

  return null;
}

/**
 * Hand the call over.
 *
 * What "over" means depends on the channel: a telephony provider dials a real
 * number, and the browser path cannot, so it records the handover and notifies
 * the workspace. Either way the *record* is the same, because the thing the
 * customer needs is to know a caller wanted a person and did not get one
 * instantly.
 */
async function beginTransfer(session, transfer) {
  session.transferredTo = transfer.reason;

  await runAsSystem('record a call transfer', async () => {
    if (session.conversationId) {
      await prisma.conversation.update({
        where: { id: session.conversationId },
        data: { status: 'ESCALATED' },
      });
    }
  });

  await emitEvent(
    'voice.transfer_requested',
    {
      sessionId: session.id,
      conversationId: session.conversationId,
      agentId: session.agentId,
      reason: transfer.reason,
      turns: session.turns,
    },
    { tenantId: session.tenantId },
  );

  log.warn({ sessionId: session.id, reason: transfer.reason }, 'Call escalated to a human');
}

/**
 * End the call: store the recording, bill the minutes, close the conversation
 * (modules 21.05, 21.08).
 *
 * @param {string} sessionId
 * @param {{ reason?: string }} [options]
 */
export async function closeSession(sessionId, { reason = 'hangup', tenantId } = {}) {
  // Accepts either identifier, so a telephony callback that only knows the
  // provider's call id does not need to carry ours.
  const id = sessions.has(sessionId) ? sessionId : byExternalId.get(sessionId);
  const session = id ? sessions.get(id) : undefined;

  if (!session) throw new NotFoundError('Call');
  if (tenantId !== undefined && session.tenantId !== tenantId) throw new NotFoundError('Call');
  if (session.closed) return session.summary;

  session.closed = true;
  sessions.delete(session.id);
  if (session.externalId) byExternalId.delete(session.externalId);

  const durationSeconds = Math.max(1, Math.round((Date.now() - session.startedAt) / 1000));

  let recordingUrl = null;
  if (session.recording?.length > 0 && session.recordingConsented) {
    recordingUrl = await storeRecording(session).catch((error) => {
      // A lost recording must not lose the transcript, the duration or the bill.
      log.error({ err: error, sessionId }, 'Could not store the call recording');
      return null;
    });
  }

  if (session.conversationId) {
    await runAsSystem('close a call', () =>
      prisma.conversation.update({
        where: { id: session.conversationId },
        data: {
          status: session.transferredTo ? 'ESCALATED' : 'CLOSED',
          endedAt: new Date(),
          callDurationSeconds: durationSeconds,
          recordingUrl,
        },
      }),
    );
  }

  /*
   * Billed in whole minutes, rounded up, which is how every telco on earth
   * bills and therefore what a customer expects to see. A call is metered even
   * when the agent could not answer — the line was open and the minutes were
   * genuinely used.
   */
  const minutes = Math.ceil(durationSeconds / 60);

  await recordUsage({
    tenantId: session.tenantId,
    agentId: session.agentId,
    conversationId: session.conversationId,
    metric: 'CALL_MINUTES',
    quantity: minutes,
    unit: 'minutes',
    feature: 'CALLING',
    channel: 'voice',
    actorType: 'END_USER',
    resourceType: 'conversation',
    resourceId: session.conversationId,
    idempotencyKey: `voice:${session.id}`,
    meta: { turns: session.turns, reason, transferred: session.transferredTo },
  });

  const summary = {
    sessionId: session.id,
    conversationId: session.conversationId,
    durationSeconds,
    minutesBilled: minutes,
    turns: session.turns,
    transferred: session.transferredTo,
    recordingUrl,
    reason,
  };

  session.summary = summary;
  log.info(summary, 'Closed a call');

  return summary;
}

/**
 * Keep the recording.
 *
 * The utterances are stored as they arrived rather than mixed into one track.
 * Mixing needs ffmpeg, which is optional on this deployment, and a customer
 * listening back wants the caller's own words — which is exactly what these
 * are. The agent's side is in the transcript.
 */
async function storeRecording(session) {
  const parts = session.recording;
  const combined = Buffer.concat(parts.map((part) => part.audio));
  const extension = parts[0].mimeType.includes('webm') ? 'webm' : 'wav';
  const key = `tenants/${session.tenantId}/calls/${session.id}.${extension}`;

  const stored = await storage().put(key, combined, { contentType: parts[0].mimeType });
  // Phase 48.2: call recordings, in the storage inventory.
  if (session.conversationId) {
    await trackObject({
      tenantId: session.tenantId,
      agentId: session.agentId,
      category: 'CALL_RECORDING',
      contentClass: 'AUDIO',
      bytes: combined.length,
      ownerType: 'conversation',
      ownerId: session.conversationId,
      name: `Call recording ${new Date().toISOString().slice(0, 10)}`,
      storageKey: key,
      createdByType: 'END_USER',
    });
  }

  log.info({ sessionId: session.id, sizeBytes: combined.length }, 'Stored a call recording');
  return stored.url;
}

/** A live call's state, for the UI. */
export function getSession(sessionId, tenantId) {
  const session = sessions.get(sessionId);
  if (!session || session.tenantId !== tenantId) throw new NotFoundError('Call');

  return {
    sessionId: session.id,
    conversationId: session.conversationId,
    agentId: session.agentId,
    turns: session.turns,
    transferred: session.transferredTo,
    recording: Boolean(session.recording) && session.recordingConsented,
    elapsedSeconds: Math.round((Date.now() - session.startedAt) / 1000),
  };
}

/**
 * Security phase: a call belongs to its workspace. Routes pass the caller's
 * tenant and a call of another workspace is a 404 — before, anybody who had a
 * call id could talk into it, turn its recording off or hang it up (billing
 * the minutes to its owner). Internal callers (timeouts, the telephony
 * provider, already authenticated by signature) pass no tenant.
 */
function requireSession(sessionId, tenantId) {
  const session = sessions.get(sessionId);
  if (!session) throw new NotFoundError('Call');
  if (tenantId !== undefined && session.tenantId !== tenantId) throw new NotFoundError('Call');
  if (session.closed) throw new ConflictError('That call has already ended.');
  return session;
}

/**
 * Drop sessions nobody is on any more.
 *
 * A browser that crashes never sends a hang-up, and a session left in the map
 * is a slow leak plus a call that is never billed. Swept on each new call
 * rather than on a timer, so an idle process does no work.
 */
function sweepExpired() {
  const cutoff = Date.now() - env.VOICE_SESSION_TTL_MS;

  for (const [id, session] of sessions) {
    if (session.lastActivityAt < cutoff) {
      log.warn({ sessionId: id }, 'Call went quiet; closing it');
      // Deliberately not awaited: sweeping runs on the path of a *new* call and
      // must not make that caller wait for an old one's paperwork.
      void closeSession(id, { reason: 'timeout' }).catch((error) =>
        log.error({ err: error, sessionId: id }, 'Failed to close an expired call'),
      );
    }
  }
}

/** Test seam: how many calls this process thinks are live. */
export function liveSessionCount() {
  return sessions.size;
}
