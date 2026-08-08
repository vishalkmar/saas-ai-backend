import { Router } from 'express';

import { asyncHandler } from '../lib/async-handler.js';
import { createLogger } from '../lib/logger.js';
import { handleCashfreeWebhook } from '../services/billing.service.js';
import { verifyWebhookSignature } from '../services/cashfree.service.js';

const log = createLogger('webhook');

const router = Router();

/**
 * The Cashfree webhook endpoint (module 7.03).
 *
 * Unauthenticated in the usual sense — Cashfree has no bearer token — but not
 * unauthorised: every request must carry a valid HMAC over the raw body and a
 * timestamp inside the replay window. Without that, anyone who learns this URL
 * could mark any invoice paid.
 *
 * Three properties this handler has to have, because gateways behave the way
 * gateways behave:
 *
 * 1. **Verify before parsing.** The signature covers the raw bytes; trusting a
 *    parsed body first would mean acting on data we have not authenticated.
 * 2. **Acknowledge fast and always.** A non-2xx makes Cashfree retry. Retrying
 *    is right for a transient failure and wrong for a permanent one, so a
 *    handler error we cannot fix returns 200 with the problem logged.
 * 3. **Be idempotent.** Retries are normal, not exceptional — see
 *    `settleInvoice`, which is keyed on the gateway payment id.
 */
router.post(
  '/cashfree',
  asyncHandler(async (req, res) => {
    // `req.rawBody` is captured by the express.json verify hook in app.js
    // precisely so this signature check sees the exact bytes that were signed.
    verifyWebhookSignature(
      req.rawBody ?? JSON.stringify(req.body ?? {}),
      req.get('x-webhook-signature'),
      req.get('x-webhook-timestamp'),
    );

    try {
      const result = await handleCashfreeWebhook(req.body);
      res.json({ received: true, ...result });
    } catch (error) {
      // The signature was valid, so this really is Cashfree — the failure is
      // ours. Acknowledging stops an infinite retry storm; the log and the
      // nightly reconciliation are what actually recover the payment.
      log.error(
        { err: error, type: req.body?.type, orderId: req.body?.data?.order?.order_id },
        'Webhook handler failed after a valid signature — acknowledged, reconciliation will repair',
      );
      res.json({ received: true, handled: false });
    }
  }),
);

export default router;
