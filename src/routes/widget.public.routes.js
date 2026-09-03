import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { Router } from 'express';
import rateLimit from 'express-rate-limit';

import { asyncHandler } from '../lib/async-handler.js';
import { createLogger } from '../lib/logger.js';
import { validate } from '../middleware/validate.middleware.js';
import { widgetAskSchema, widgetConfigQuerySchema } from '../schemas/widget.schemas.js';
import { widgetAsk, widgetBootstrap } from '../services/widget.service.js';

const log = createLogger('widget-public');

const router = Router();

const here = path.dirname(fileURLToPath(import.meta.url));
const SCRIPT_PATH = path.resolve(here, '../widget/widget.source.js');

/**
 * Everything a customer's website talks to (modules 25.01, 25.03, 25.04).
 *
 * ## Open to any origin, on purpose
 *
 * The rest of this API allows a fixed list of origins. These routes cannot: the
 * whole point is that they are called from *customers' own websites*, and there
 * is no list of those to put in an environment variable.
 *
 * What replaces the CORS allow-list is the **domain lock on the key**. A browser
 * cannot forge `Origin`, so every route here checks that the origin is one the
 * key's owner registered — and a request with no `Origin` at all is refused,
 * because a public key is only ever used from a browser.
 *
 * CORS would not have protected anything here anyway: it stops a *page* reading
 * a response, not a server making a request. The domain lock is the control.
 */

/**
 * Per-visitor rate limiting.
 *
 * The platform limiter counts an authenticated tenant. Here every request is
 * anonymous and comes from a different person, so the count is per IP — which
 * is imprecise (an office shares one) and is the only signal available. Generous
 * enough that a real conversation never hits it, tight enough that a script
 * pointed at somebody's widget key costs them a handful of answers rather than
 * a month of quota.
 */
const visitorLimiter = rateLimit({
  windowMs: 60_000,
  max: 20,
  standardHeaders: true,
  legacyHeaders: false,
  message: {
    error: { code: 'RATE_LIMITED', message: 'Too many messages. Please wait a moment.' },
  },
});

/**
 * Any origin, and no credentials.
 *
 * `credentials: false` is deliberate and matters: with `Access-Control-Allow-Origin: *`
 * a browser refuses to send cookies anyway, and the widget has none to send.
 * Nothing here is authenticated by a session — only by a key plus its origin.
 */
router.use((req, res, next) => {
  res.set('Access-Control-Allow-Origin', '*');
  res.set('Access-Control-Allow-Headers', 'Content-Type');
  res.set('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.set('Vary', 'Origin');

  if (req.method === 'OPTIONS') return res.status(204).end();
  return next();
});

/**
 * The script itself (module 25.01).
 *
 * Served from disk rather than bundled: it has no dependencies and no build
 * step, so there is nothing to bundle — and a customer's `<script src>` should
 * fetch exactly the file in this repository, which is what makes "what is
 * running on my site" answerable.
 *
 * Read once and kept — it never changes between deploys, and re-reading it for
 * every page view on every customer's site would be a file system call per
 * visitor. The *promise* is what is cached rather than its result, so two
 * simultaneous first requests share one read instead of racing.
 */
let scriptPromise = null;

router.get(
  '/widget.js',
  asyncHandler(async (req, res) => {
    scriptPromise ??= readFile(SCRIPT_PATH, 'utf8');
    const script = await scriptPromise;

    res.type('application/javascript; charset=utf-8');
    /*
     * An hour, and revalidatable. Long enough that a busy site is not fetching
     * it constantly; short enough that a fix reaches every embedded copy the
     * same day without anybody editing their website.
     */
    res.set('Cache-Control', 'public, max-age=3600, must-revalidate');
    res.send(script);
  }),
);

/** What the script needs to draw itself. */
router.get(
  '/config',
  validate({ query: widgetConfigQuerySchema }),
  asyncHandler(async (req, res) => {
    const data = await widgetBootstrap(req.query.key, req.get('origin'));

    // Never cached: a customer changing their colours expects to see it, and
    // the response is per-key anyway.
    res.set('Cache-Control', 'no-store');
    res.json({ data });
  }),
);

/** One question from a visitor (module 25.04). */
router.post(
  '/chat',
  visitorLimiter,
  validate({ body: widgetAskSchema }),
  asyncHandler(async (req, res) => {
    const origin = req.get('origin');

    const data = await widgetAsk({
      publicKey: req.body.key,
      question: req.body.question,
      sessionId: req.body.sessionId,
      origin,
    });

    log.debug({ origin }, 'Answered a widget question');
    res.json({ data });
  }),
);

export default router;
