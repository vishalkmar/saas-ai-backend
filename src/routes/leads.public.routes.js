import { Router } from 'express';
import rateLimit, { ipKeyGenerator } from 'express-rate-limit';

import { isTest } from '../config/env.js';
import { asyncHandler } from '../lib/async-handler.js';
import { RateLimitError } from '../lib/errors.js';
import { validate } from '../middleware/validate.middleware.js';
import { publicLeadSchema } from '../schemas/lead.schemas.js';
import { captureLead } from '../services/lead.service.js';

const router = Router();

/**
 * The only unauthenticated write endpoint in the platform (module 3.04).
 *
 * Because there is no self-serve signup, this form *is* how an account begins —
 * which also makes it the most exposed surface here. Three defences, layered:
 *
 *   1. a strict per-IP rate limit (below),
 *   2. a honeypot field checked in the service,
 *   3. deduplication against an open lead for the same address.
 *
 * The response is deliberately uniform: created, duplicate and honeypot all
 * return the same body, so the endpoint cannot be used to test whether an
 * address is already in the pipeline.
 */
const captureLimiter = rateLimit({
  windowMs: 60 * 60_000,
  limit: 5,
  keyGenerator: (req) => ipKeyGenerator(req.ip ?? ''),
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  handler: (req, res, next) => next(new RateLimitError(3600)),
  skip: () => isTest,
});

router.post(
  '/',
  captureLimiter,
  validate({ body: publicLeadSchema }),
  asyncHandler(async (req, res) => {
    await captureLead({
      payload: req.body,
      // The Referer header is the visitor's *previous* page, which is the piece
      // of attribution a UTM parameter cannot capture.
      referrer: req.get('referer') ?? null,
    });

    res.status(202).json({
      message: 'Thanks — a member of our team will be in touch shortly.',
    });
  }),
);

export default router;
