import { Router } from 'express';
import { z } from 'zod';

import { asyncHandler } from '../lib/async-handler.js';
import { validate } from '../middleware/validate.middleware.js';
import { receiveWebhook } from '../services/telegram-channel.service.js';

/**
 * POST /v1/webhooks/telegram/:botId — where Telegram pushes updates, when the
 * API has a public HTTPS address (otherwise the poller fetches them).
 *
 * Unauthenticated in the usual sense: Telegram has no bearer token. It sends
 * back the secret this platform chose at connect time, in
 * `X-Telegram-Bot-Api-Secret-Token`, and the service refuses anything else.
 * A quick 200 matters: Telegram retries whatever it does not get one for.
 */
const router = Router();

/** A bot id is the numeric prefix of its token. */
const botIdParam = z.object({ botId: z.string().regex(/^\d{5,15}$/) }).strict();

router.post(
  '/:botId',
  validate({ params: botIdParam }),
  asyncHandler(async (req, res) => {
    const result = await receiveWebhook({
      botId: req.params.botId,
      secret: req.get('x-telegram-bot-api-secret-token'),
      update: req.body ?? {},
    });
    res.json({ ok: true, ...result });
  }),
);

export default router;
