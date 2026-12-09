import { Router } from 'express';

import { asyncHandler } from '../lib/async-handler.js';
import { validate } from '../middleware/validate.middleware.js';
import { legalSlugParam } from '../schemas/site.schemas.js';
import { getLegalPage, getPublicSite, getSiteLogo } from '../services/site.service.js';

const router = Router();

/**
 * The public website's settings (Phase 41). No sign-in: these are what every
 * visitor sees — company, contact details, logo, theme and legal pages.
 *
 *   GET /v1/public/site               company, contact, theme, which legal pages exist
 *   GET /v1/public/site/logo          the logo image
 *   GET /v1/public/site/legal/:slug   privacy | terms | refund, as Markdown
 */
router.get(
  '/',
  asyncHandler(async (req, res) => {
    res.set('Cache-Control', 'public, max-age=60');
    res.json({ data: await getPublicSite() });
  }),
);

router.get(
  '/logo',
  asyncHandler(async (req, res) => {
    const { bytes, type } = await getSiteLogo();
    res.set('Content-Type', type);
    // The URL carries a version, so a new logo is a new URL.
    res.set('Cache-Control', 'public, max-age=86400');
    res.set('X-Content-Type-Options', 'nosniff');
    res.send(bytes);
  }),
);

router.get(
  '/legal/:slug',
  validate({ params: legalSlugParam }),
  asyncHandler(async (req, res) => {
    res.set('Cache-Control', 'public, max-age=60');
    res.json({ data: await getLegalPage(req.params.slug) });
  }),
);

export default router;
