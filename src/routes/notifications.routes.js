import { Router } from 'express';

import { asyncHandler } from '../lib/async-handler.js';
import { createLogger } from '../lib/logger.js';
import { heartbeat, subscribe } from '../lib/notification-stream.js';
import { identify, requireAnyUser } from '../middleware/authenticate.middleware.js';
import { noBody, validate } from '../middleware/validate.middleware.js';
import {
  listNotificationsQuerySchema,
  markReadSchema,
  setPreferenceSchema,
} from '../schemas/notification.schemas.js';
import {
  getPreferenceMatrix,
  listNotifications,
  markAllRead,
  markRead,
  setPreference,
} from '../services/notification.service.js';

const router = Router();
const log = createLogger('notifications');

/**
 * Everybody's own notifications (modules 11.03, 11.04, 11.06).
 *
 * One router for both realms. An admin and a tenant user ask exactly the same
 * questions — what do I have, mark it read, what am I subscribed to — and the
 * only difference is which column their rows hang off. Two routers would mean
 * two copies of the same six handlers and a way for them to drift.
 *
 * `subjectOf` turns the authenticated identity into that column, once.
 */
router.use(identify, requireAnyUser);

/** `{ adminStaffId }` or `{ tenantUserId }` — never both, never neither. */
function subjectOf(req) {
  return req.auth.realm === 'ADMIN_STAFF'
    ? { adminStaffId: req.auth.userId }
    : { tenantUserId: req.auth.userId };
}

router.get(
  '/',
  validate({ query: listNotificationsQuerySchema }),
  asyncHandler(async (req, res) => {
    res.json(await listNotifications(subjectOf(req), req.query));
  }),
);

router.post(
  '/read',
  validate({ body: markReadSchema }),
  asyncHandler(async (req, res) => {
    res.json({ data: await markRead(subjectOf(req), req.body.ids) });
  }),
);

router.post(
  '/read-all',
  validate({ body: noBody }),
  asyncHandler(async (req, res) => {
    res.json({ data: await markAllRead(subjectOf(req)) });
  }),
);

// --- preferences (modules 11.05, 11.06) --------------------------------------

router.get(
  '/preferences',
  asyncHandler(async (req, res) => {
    res.json({ data: await getPreferenceMatrix(subjectOf(req)) });
  }),
);

router.put(
  '/preferences',
  validate({ body: setPreferenceSchema }),
  asyncHandler(async (req, res) => {
    res.json({ data: await setPreference({ ...subjectOf(req), ...req.body }) });
  }),
);

// --- the live stream (module 11.04) ------------------------------------------

/**
 * Server-Sent Events.
 *
 * The response never ends. Three headers make that survivable:
 *
 * - `Cache-Control: no-cache` — an intermediate cache holding an infinite
 *   response is an intermediate cache that never returns.
 * - `Connection: keep-alive` — explicit for HTTP/1.1 proxies.
 * - `X-Accel-Buffering: no` — nginx buffers proxied responses by default, which
 *   for a stream means the client sees nothing until the buffer fills. This is
 *   the header that makes it work behind the reverse proxy production uses, and
 *   it is invisible in development where there is no proxy at all.
 *
 * `flushHeaders()` sends them before the first event, so the browser considers
 * the connection open immediately rather than after the first notification.
 */
router.get(
  '/stream',
  asyncHandler(async (req, res) => {
    const subject = subjectOf(req);
    const channel = subject.adminStaffId
      ? `admin:${subject.adminStaffId}`
      : `tenant-user:${subject.tenantUserId}`;

    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.flushHeaders?.();

    // An immediate frame so the client knows it is connected rather than
    // waiting for a first event that may be hours away.
    res.write(`event: connected\ndata: ${JSON.stringify({ channel })}\n\n`);

    const unsubscribe = subscribe(channel, (chunk) => res.write(chunk));

    // Below the 60s that nginx and most load balancers close an idle
    // connection at. Without it every client reconnects on a timer.
    const keepAlive = setInterval(() => heartbeat(channel), 25_000);

    const close = () => {
      clearInterval(keepAlive);
      unsubscribe();
      log.debug({ channel }, 'Stream closed');
    };

    // Both: `close` fires when the client goes away, `error` when the socket
    // breaks underneath us. Missing either leaks a subscriber and an interval.
    req.on('close', close);
    req.on('error', close);
  }),
);

export default router;
