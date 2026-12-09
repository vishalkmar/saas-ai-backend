import { Router } from 'express';

import { asyncHandler } from '../lib/async-handler.js';
import { identify, requireAuth } from '../middleware/authenticate.middleware.js';
import { NotFoundError } from '../lib/errors.js';
import { storage } from '../lib/storage.js';
import { adminCan } from '../middleware/authorize.middleware.js';
import { recordAudit } from '../services/audit.service.js';

const router = Router();

/**
 * Who may read which stored file (security phase — broken object level
 * authorisation fix).
 *
 * This route used to check ownership only for `bot-media/`: any signed-in
 * person, or any API key, of **any** workspace could read another workspace's
 * uploaded documents, parsed text, call recordings and report exports by key.
 * Keys carry random UUIDs, which made guessing hard — but "hard to guess" is
 * not authorisation, and keys travel in URLs, logs and browser history.
 *
 * Now a key is readable only by its owner:
 * - workspace callers: only keys under their own tenant's namespaces;
 * - staff: only with the `customers:read` permission, looked up fresh (so a
 *   pending forced password change or a DENY exception applies), and every
 *   read is audited;
 * - contracts are never served here (they have their own signed routes).
 *
 * Anything else is a 404, never a 403: a different answer for "exists but not
 * yours" would confirm the key.
 */
const TENANT_NAMESPACES = ['tenants', 'reports', 'bot-media'];

export function mayReadKey(auth, key, { staffMayReadCustomers = false } = {}) {
  const parts = key.split('/');
  if (parts.some((part) => part === '..' || part === '.' || part === '')) return false;
  // Staff: only with `customers:read`, checked by the caller against the database.
  if (auth.kind === 'user' && auth.realm === 'ADMIN_STAFF' && !auth.impersonator) {
    return staffMayReadCustomers && parts[0] !== 'contracts';
  }
  const tenantId = auth.tenantId;
  if (!tenantId) return false;
  return TENANT_NAMESPACES.includes(parts[0]) && parts[1] === tenantId;
}

router.get(
  '/*',
  identify,
  requireAuth,
  asyncHandler(async (req, res) => {
    let key;
    try {
      key = decodeURIComponent(req.params[0] ?? '');
    } catch {
      throw new NotFoundError('File');
    }
    const isStaff = req.auth.kind === 'user' && req.auth.realm === 'ADMIN_STAFF' && !req.auth.impersonator;
    // Fresh from the database: a DENY exception or a pending password change applies.
    const staffMayReadCustomers = isStaff ? await adminCan(req, 'customers:read') : false;
    if (!key || key.length > 512 || /[\0\\]/.test(key) || !mayReadKey(req.auth, key, { staffMayReadCustomers })) {
      throw new NotFoundError('File');
    }
    if (isStaff) {
      await recordAudit({ action: 'file.read_by_staff', entityType: 'StoredFile', reason: key.slice(0, 200) });
    }

    // `storage()` also rejects any key that resolves outside the storage root.
    const buffer = await storage().get(key);
    if (!buffer) throw new NotFoundError('File');

    const name = key.split('/').pop().replace(/[^\w.-]/g, '_');
    const isPdf = key.endsWith('.pdf');
    res.setHeader('Content-Type', isPdf ? 'application/pdf' : 'application/octet-stream');
    // Only a PDF is shown inline; anything else downloads, so a stored file can
    // never render as a page on the API's origin.
    res.setHeader('Content-Disposition', `${isPdf ? 'inline' : 'attachment'}; filename="${name}"`);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
    res.setHeader('Cache-Control', 'private, no-store');
    res.send(buffer);
  }),
);

export default router;
