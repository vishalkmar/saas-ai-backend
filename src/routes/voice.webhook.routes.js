import express, { Router } from 'express';

import { env } from '../config/env.js';
import { asyncHandler } from '../lib/async-handler.js';
import { createLogger } from '../lib/logger.js';
import { prisma } from '../lib/prisma.js';
import { runAsSystem } from '../lib/tenant-scope.js';
import {
  buildAnswer,
  buildHangup,
  telephonyCapability,
  verifyWebhook,
} from '../services/telephony.service.js';
import { closeSession, consentAnnouncement, openSession } from '../services/voice.service.js';

const log = createLogger('voice-webhook');

const router = Router();

/**
 * Inbound telephone calls (module 21.01).
 *
 * ## Unauthenticated, but not unauthorised
 *
 * There is no bearer token — a telephone network has nowhere to put one — so
 * every request must carry a valid signature over its URL and fields. Without
 * that check, anybody who learns this URL can make this server open calls, run
 * transcription and bill a tenant for minutes nobody spoke.
 *
 * ## Why the reply is XML
 *
 * The provider's call-control language is what actually plays the greeting,
 * announces the recording and connects the media stream. It is a response to a
 * webhook, not an API call, which is why this route returns markup rather than
 * JSON like everything else in this codebase.
 *
 * ## The number decides the tenant
 *
 * A caller dials a number, not a workspace. `TELEPHONY_NUMBER` maps to one
 * agent for now, resolved below; a per-tenant number pool is what a real
 * multi-tenant deployment needs and is not something to invent before anybody
 * has bought a second number.
 */

// The provider posts `application/x-www-form-urlencoded`, and the signature
// covers those fields — so they have to be parsed here rather than by the JSON
// body parser mounted globally.
router.use(express.urlencoded({ extended: false }));

/** Guard every route below: the right provider, configured, and a real signature. */
router.use((req, res, next) => {
  const capability = telephonyCapability();

  if (!capability.available) {
    log.warn({ path: req.path, reason: capability.reason }, 'Telephone call to a deployment with no provider');
    // 503 rather than 404: the endpoint exists, the deployment is not set up.
    // A provider retrying against a 404 gives up; against a 503 it does not.
    return res.status(503).type('text/xml').send(buildHangup('This service is not taking calls yet.'));
  }

  /*
   * The URL must be exactly what the provider was configured with, because it
   * is part of what was signed. Reconstructing it from the request means
   * trusting the Host header, so the configured public URL is used instead.
   */
  const url = `${env.API_PUBLIC_URL}/v1/voice/telephony${req.path}`;

  if (!verifyWebhook({ url, body: req.body, signature: req.get('x-twilio-signature') })) {
    log.error({ path: req.path, from: req.body?.From }, 'Rejected an unsigned telephony webhook');
    return res.status(403).type('text/xml').send(buildHangup('This call could not be verified.'));
  }

  return next();
});

/**
 * A call has arrived.
 *
 * Answers with the consent announcement (when recording), the greeting, and the
 * media-stream connection — in that order, because nothing may be kept before
 * the caller has been told.
 */
router.post(
  '/incoming',
  asyncHandler(async (req, res) => {
    const callSid = req.body.CallSid;
    const from = req.body.From;

    const agent = await resolveAgentForNumber(req.body.To);

    if (!agent) {
      log.error({ to: req.body.To }, 'A call arrived for a number with no agent behind it');
      return res
        .type('text/xml')
        .send(buildHangup('Sorry, this number is not connected to anything just now.'));
    }

    const session = await openSession({
      tenantId: agent.tenantId,
      agentId: agent.id,
      channel: 'VOICE',
      externalId: callSid,
      endUser: { identifier: from, meta: { callSid, provider: env.TELEPHONY_PROVIDER } },
      record: env.VOICE_RECORDING_ENABLED,
    });

    log.info({ callSid, from, agentId: agent.id, sessionId: session.sessionId }, 'Answered a call');

    const streamUrl = `${env.API_PUBLIC_URL.replace(/^http/, 'ws')}/v1/voice/telephony/stream/${session.sessionId}`;

    return res.type('text/xml').send(
      buildAnswer({
        streamUrl,
        greeting: session.greeting,
        consentAnnouncement: session.recording ? consentAnnouncement() : null,
      }),
    );
  }),
);

/**
 * The call ended.
 *
 * The provider sends this whether the caller hung up, the line dropped or the
 * agent finished — so it is the one place a call is reliably closed, billed and
 * its recording stored.
 */
router.post(
  '/status',
  asyncHandler(async (req, res) => {
    const { CallSid: callSid, CallStatus: status } = req.body;

    if (!['completed', 'failed', 'busy', 'no-answer', 'canceled'].includes(status)) {
      // Ringing, in progress: nothing to do, and acknowledging keeps the
      // provider from retrying.
      return res.status(204).end();
    }

    const conversation = await runAsSystem('find a call by its provider id', () =>
      prisma.conversation.findFirst({
        where: { channel: 'VOICE', externalId: callSid },
        select: { id: true, tenantId: true },
      }),
    );

    if (conversation) {
      /*
       * The session id is not in this payload, so the conversation is what ties
       * the two together. A call that has already been closed by a hang-up on
       * our side simply is not in the map any more, and that is not an error.
       */
      await closeSession(callSid, { reason: status }).catch(() => {});
    }

    log.info({ callSid, status }, 'A telephone call ended');
    return res.status(204).end();
  }),
);

/**
 * Which agent answers a given number.
 *
 * ## Why this is an explicit mapping and not a lookup
 *
 * A caller dials a number, not a workspace. With one number and many tenants
 * there is genuinely no information in the request that says whose agent should
 * answer — so anything clever here ("the default agent", "the first active
 * tenant") would connect one company's caller to another company's agent,
 * trained on another company's documents. That is the worst failure this
 * product can have, and it would look like a working phone line.
 *
 * So the number maps to one agent, named in `TELEPHONY_AGENT_ID`, and a call to
 * a number with nothing behind it is refused. A per-tenant number pool is the
 * right answer and is a schema change, not a guess to make here.
 */
async function resolveAgentForNumber(to) {
  if (!to || to !== env.TELEPHONY_NUMBER) return null;

  if (!env.TELEPHONY_AGENT_ID) {
    log.error('TELEPHONY_NUMBER is configured but TELEPHONY_AGENT_ID is not — refusing the call');
    return null;
  }

  return runAsSystem('resolve the agent behind the phone number', () =>
    prisma.agent.findFirst({
      where: { id: env.TELEPHONY_AGENT_ID, deletedAt: null, tenant: { status: 'ACTIVE' } },
      select: { id: true, tenantId: true, name: true },
    }),
  );
}

export default router;
