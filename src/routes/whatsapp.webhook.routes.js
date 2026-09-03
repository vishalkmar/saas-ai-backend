import { Router } from 'express';

import { asyncHandler } from '../lib/async-handler.js';
import { createLogger } from '../lib/logger.js';
import { receiveWebhook, verifySubscription } from '../services/whatsapp-channel.service.js';

const log = createLogger('whatsapp-webhook');

const router = Router();

/**
 * Meta's webhook endpoint (module 22.02).
 *
 * ## One URL, every customer
 *
 * Meta configures a webhook per *app*, and every customer's messages arrive
 * here. Which tenant a delivery belongs to is decided by the phone number id in
 * the payload — nothing in the URL, and nothing in a header.
 *
 * That is why the signature check happens inside the service rather than as
 * middleware here: each tenant has their own app secret, so the tenant must be
 * identified before the request can be verified. A platform-wide secret would
 * let any connected customer forge messages for any other.
 *
 * ## Always answer 200, almost always
 *
 * Meta retries anything that is not a fast 2xx, and a retry storm is worse than
 * a dropped message: it multiplies whatever went wrong. So a handler failure is
 * logged and acknowledged. The one exception is a bad signature, which is a 403
 * — that is not Meta, and telling it "received" would be a lie that hides an
 * attack from anyone reading the logs.
 */

/**
 * The subscription handshake.
 *
 * Meta GETs this once with the verify token the customer typed into both ends,
 * and turns the subscription on when the challenge comes back.
 */
router.get(
  '/',
  asyncHandler(async (req, res) => {
    try {
      const challenge = await verifySubscription(req.query);
      // Plain text, and exactly the challenge. Meta compares byte for byte, so
      // a JSON envelope fails the handshake with no explanation.
      res.type('text/plain').send(challenge);
    } catch {
      log.warn({ query: req.query['hub.mode'] }, 'A WhatsApp verification failed');
      res.status(403).type('text/plain').send('Forbidden');
    }
  }),
);

/** Inbound messages and delivery receipts. */
router.post(
  '/',
  asyncHandler(async (req, res) => {
    try {
      /*
       * `req.rawBody` is captured by the JSON parser's verify hook in app.js
       * precisely so a signature check sees the exact bytes that were signed.
       * Re-serialising the parsed body changes key order and whitespace, and
       * the signature stops matching for reasons nobody can debug.
       */
      const result = await receiveWebhook({
        payload: req.body,
        rawBody: req.rawBody ?? JSON.stringify(req.body ?? {}),
        signature: req.get('x-hub-signature-256'),
      });

      res.json({ received: true, ...result });
    } catch (error) {
      if (error?.code === 'VALIDATION_ERROR') {
        // A bad signature. Not Meta, so not acknowledged.
        return res.status(403).json({ error: { code: 'FORBIDDEN', message: 'Rejected.' } });
      }

      /*
       * Our failure, on a real delivery. Acknowledging stops an infinite retry;
       * the log is what actually recovers it, and the customer's transcript
       * shows no reply either way.
       */
      log.error({ err: error }, 'Failed to handle a WhatsApp webhook');
      return res.json({ received: true, handled: false });
    }
  }),
);

export default router;
