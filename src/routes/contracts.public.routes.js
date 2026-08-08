import { Router } from 'express';
import rateLimit, { ipKeyGenerator } from 'express-rate-limit';

import { isTest } from '../config/env.js';
import { asyncHandler } from '../lib/async-handler.js';
import { RateLimitError } from '../lib/errors.js';
import { validate } from '../middleware/validate.middleware.js';
import { signContractSchema, signingTokenParam } from '../schemas/contract.schemas.js';
import { getContractByToken, signContract } from '../services/contract.service.js';

const router = Router();

/**
 * The customer-facing signing surface (module 4.03).
 *
 * Unauthenticated by design — the recipient of a contract is a prospect who has
 * no account yet, and requiring one before they can sign would invert the whole
 * onboarding flow. The 32-byte token in the emailed link *is* the credential:
 * only its hash is stored, it expires with the offer, and it is destroyed the
 * moment it is used.
 *
 * The rate limit is what stops the token being brute-forced. It is generous
 * enough that a customer re-reading the agreement several times is never
 * blocked.
 */
const signingLimiter = rateLimit({
  windowMs: 15 * 60_000,
  limit: 30,
  keyGenerator: (req) => ipKeyGenerator(req.ip ?? ''),
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  handler: (req, res, next) => next(new RateLimitError(900)),
  skip: () => isTest,
});

router.use(signingLimiter);

router.get(
  '/sign/:token',
  validate({ params: signingTokenParam }),
  asyncHandler(async (req, res) => {
    // Opening the link is what flips SENT → VIEWED.
    res.json({ data: await getContractByToken(req.params.token) });
  }),
);

router.post(
  '/sign/:token',
  validate({ params: signingTokenParam, body: signContractSchema }),
  asyncHandler(async (req, res) => {
    const contract = await signContract(req.params.token, {
      signerName: req.body.signerName,
      // Recorded as evidence alongside the signature — a typed name is only
      // meaningful with when, from where and with what.
      ip: req.ip,
      userAgent: req.get('user-agent'),
    });

    res.json({
      data: {
        number: contract.number,
        status: contract.status,
        signedAt: contract.signedAt,
        signerName: contract.signerName,
      },
      message: 'Thank you — your agreement has been signed. A copy is on its way by email.',
    });
  }),
);

export default router;
