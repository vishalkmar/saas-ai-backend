import { Router } from 'express';

import { asyncHandler } from '../lib/async-handler.js';
import { identify, requireAuth } from '../lib/../middleware/authenticate.middleware.js';
import { NotFoundError } from '../lib/errors.js';
import { storage } from '../lib/storage.js';

const router = Router();

/**
 * Serves files held by the local storage driver.
 *
 * This route exists only because the local driver has no CDN in front of it —
 * once Cloudinary is provisioned (Phase 13) its signed URLs replace this and
 * the route can go. It is deliberately **authenticated**: a contract PDF holds
 * a customer's negotiated pricing and a signature, so a guessable path must not
 * be enough to read one.
 */
router.get(
  '/*',
  identify,
  requireAuth,
  asyncHandler(async (req, res) => {
    const key = decodeURIComponent(req.params[0] ?? '');
    if (!key) throw new NotFoundError('File');
    if (key.startsWith('bot-media/') && !key.startsWith(`bot-media/${req.auth.tenantId}/`))
      throw new NotFoundError('File');

    // `storage()` rejects any key that resolves outside the storage root, so a
    // `../` in the path cannot reach the rest of the filesystem.
    const buffer = await storage().get(key);

    res.setHeader('Content-Type', key.endsWith('.pdf') ? 'application/pdf' : 'application/octet-stream');
    res.setHeader('Content-Disposition', `inline; filename="${key.split('/').pop()}"`);
    res.setHeader('Cache-Control', 'private, no-store');
    res.send(buffer);
  }),
);

export default router;
