import express, { Router } from 'express';

import { env } from '../config/env.js';
import { asyncHandler } from '../lib/async-handler.js';
import { createLogger } from '../lib/logger.js';
import { endMarkup } from '../lib/twilio-calls.js';
import { validate } from '../middleware/validate.middleware.js';
import { callIdParam } from '../schemas/calling.schemas.js';
import {
  agentForNumber,
  callForWebhook,
  callIdFor,
  dialSoon,
  onAnswer,
  onIncoming,
  onStatus,
  onTurn,
} from '../services/calling-line.service.js';
import { signedByProvider } from '../services/telephony.service.js';

const log = createLogger('calling-webhook');

/**
 * What the phone network tells the calling agent (2026-12-21),
 * `/v1/voice/agent`.
 *
 * No bearer token: a phone network has nowhere to put one. Every request must
 * be signed with the auth token of the account that *this call* was made
 * with — each workspace may bring its own — so a signature from one workspace's
 * account is worthless against another's call.
 */
const router = Router();
router.use(express.urlencoded({ extended: false, limit: '64kb' }));

const xml = (res, markup) => res.type('text/xml').send(markup);

function signed(req, account) {
  return Boolean(
    account &&
      signedByProvider({
        // The address we gave the provider, never the Host header.
        url: `${env.API_PUBLIC_URL}/v1/voice/agent${req.path}`,
        body: req.body,
        signature: req.get('x-twilio-signature'),
        token: account.authToken,
      }),
  );
}

/** Load the call, prove the sender, or refuse without saying which failed. */
const withCall = (handler) =>
  asyncHandler(async (req, res) => {
    const found = await callForWebhook(req.params.callId);
    if (!found || !signed(req, found.account)) {
      log.warn({ callId: req.params.callId, known: Boolean(found) }, 'Refused a call webhook');
      return res.status(403).type('text/xml').send(endMarkup());
    }
    return handler(found, req, res);
  });

router.post('/calls/:callId/answer', validate({ params: callIdParam }), withCall(async (found, req, res) => xml(res, await onAnswer(found, req.body))));
router.post('/calls/:callId/turn', validate({ params: callIdParam }), withCall(async (found, req, res) => xml(res, await onTurn(found, req.body))));

async function closeCall(found, req, res) {
  await onStatus(found, req.body);
  // A line may just have come free.
  dialSoon(found.call.tenantId);
  return res.status(204).end();
}
router.post('/calls/:callId/status', validate({ params: callIdParam }), withCall(closeCall));

/** Somebody dialled a workspace's number: the "A call comes in" address in Twilio. */
router.post(
  '/incoming',
  asyncHandler(async (req, res) => {
    const found = await agentForNumber(req.body.To, req.body.AccountSid);
    if (!found || !signed(req, found.account)) {
      log.warn({ known: Boolean(found) }, 'Refused an incoming call webhook');
      return res.status(403).type('text/xml').send(endMarkup());
    }
    return xml(res, await onIncoming(found, req.body));
  }),
);

/** The end of an incoming call: the number's "Call status changes" address. */
router.post(
  '/incoming/status',
  asyncHandler(async (req, res) => {
    const callId = await callIdFor(req.body.CallSid);
    const found = callId ? await callForWebhook(callId) : null;
    if (!found || !signed(req, found.account)) return res.status(403).end();
    return closeCall(found, req, res);
  }),
);

export default router;
