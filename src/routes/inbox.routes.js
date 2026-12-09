import { Readable } from 'node:stream';

import { Router } from 'express';

import { asyncHandler } from '../lib/async-handler.js';
import { prisma } from '../lib/prisma.js';
import { identify, requireTenantUser } from '../middleware/authenticate.middleware.js';
import { requireTenantPermission } from '../middleware/authorize.middleware.js';
import { createLimiter } from '../middleware/rate-limit.middleware.js';
import { noBody, validate } from '../middleware/validate.middleware.js';
import {
  conversationIdParam,
  listInboxQuery,
  messageIdParam,
  noteSchema,
  replySchema,
  threadQuery,
  updateContactSchema,
  updateConversationSchema,
} from '../schemas/inbox.schemas.js';
import {
  addNote,
  assignees,
  getThread,
  inboxCounts,
  intervene,
  listInbox,
  listNotes,
  markRead,
  messageMedia,
  nameOf,
  release,
  sendReply,
  updateContact,
  updateConversation,
} from '../services/inbox.service.js';

/**
 * The Inbox (Phase 39).
 *
 *   GET   /v1/inbox/counts                         the folder counts
 *   GET   /v1/inbox/assignees                      teammates to assign to
 *   GET   /v1/inbox/conversations                  the list (folder, search, channel, assignee, cursor)
 *   GET   /v1/inbox/conversations/:id              one thread
 *   POST  /v1/inbox/conversations/:id/read         opened: clears unread and "New"
 *   PATCH /v1/inbox/conversations/:id              status, assignee, pin, spam, tags
 *   PATCH /v1/inbox/conversations/:id/contact      the contact panel
 *   POST  /v1/inbox/conversations/:id/intervene    take over from bots and the agent
 *   POST  /v1/inbox/conversations/:id/release      hand back
 *   POST  /v1/inbox/conversations/:id/messages     reply as a person (WhatsApp)
 *   GET   /v1/inbox/conversations/:id/notes
 *   POST  /v1/inbox/conversations/:id/notes
 *   GET   /v1/inbox/media/:id                      a contact's photo or file, by message id
 *
 * Every member of the workspace works the inbox.
 */
const router = Router();

router.use(identify, requireTenantUser);

/** A person types replies; this only stops a script. */
const replyLimiter = createLimiter({ windowMs: 60_000, limit: 60, prefix: 'rl:inbox-reply:' });

/** Who is acting, with the name the thread will show ("Moksha took over"). */
async function actorOf(req) {
  const user = await prisma.tenantUser.findFirst({
    where: { id: req.auth.userId, tenantId: req.auth.tenantId },
    select: { id: true, firstName: true, lastName: true, email: true },
  });
  return { id: req.auth.userId, name: user ? nameOf(user) : 'A teammate' };
}

router.get(
  '/counts',
  requireTenantPermission('inbox:read'),
  asyncHandler(async (req, res) => {
    res.json({ data: await inboxCounts(req.auth.tenantId, req.auth.userId) });
  }),
);

router.get(
  '/assignees',
  requireTenantPermission('inbox:read'),
  asyncHandler(async (req, res) => {
    res.json({ data: await assignees(req.auth.tenantId) });
  }),
);

router.get(
  '/conversations',
  requireTenantPermission('inbox:read'),
  validate({ query: listInboxQuery }),
  asyncHandler(async (req, res) => {
    res.json({ data: await listInbox(req.auth.tenantId, req.auth.userId, req.query) });
  }),
);

router.get(
  '/conversations/:id',
  requireTenantPermission('inbox:read'),
  validate({ params: conversationIdParam, query: threadQuery }),
  asyncHandler(async (req, res) => {
    res.json({ data: await getThread(req.auth.tenantId, req.params.id, req.query) });
  }),
);

router.post(
  '/conversations/:id/read',
  requireTenantPermission('inbox:read'),
  validate({ params: conversationIdParam, body: noBody }),
  asyncHandler(async (req, res) => {
    await markRead(req.auth.tenantId, req.params.id);
    res.status(204).end();
  }),
);

router.patch(
  '/conversations/:id',
  requireTenantPermission('inbox:update'),
  validate({ params: conversationIdParam, body: updateConversationSchema }),
  asyncHandler(async (req, res) => {
    res.json({ data: await updateConversation(req.auth.tenantId, req.params.id, await actorOf(req), req.body) });
  }),
);

router.patch(
  '/conversations/:id/contact',
  requireTenantPermission('inbox:update'),
  validate({ params: conversationIdParam, body: updateContactSchema }),
  asyncHandler(async (req, res) => {
    res.json({ data: await updateContact(req.auth.tenantId, req.params.id, req.body) });
  }),
);

router.post(
  '/conversations/:id/intervene',
  requireTenantPermission('inbox:reply'),
  validate({ params: conversationIdParam, body: noBody }),
  asyncHandler(async (req, res) => {
    res.json({ data: await intervene(req.auth.tenantId, req.params.id, await actorOf(req)) });
  }),
);

router.post(
  '/conversations/:id/release',
  requireTenantPermission('inbox:reply'),
  validate({ params: conversationIdParam, body: noBody }),
  asyncHandler(async (req, res) => {
    res.json({ data: await release(req.auth.tenantId, req.params.id, await actorOf(req)) });
  }),
);

router.post(
  '/conversations/:id/messages',
  requireTenantPermission('inbox:reply'),
  replyLimiter,
  validate({ params: conversationIdParam, body: replySchema }),
  asyncHandler(async (req, res) => {
    const message = await sendReply(req.auth.tenantId, req.params.id, await actorOf(req), req.body.text);
    res.status(201).json({ data: message });
  }),
);

router.get(
  '/conversations/:id/notes',
  requireTenantPermission('inbox:read'),
  validate({ params: conversationIdParam }),
  asyncHandler(async (req, res) => {
    res.json({ data: await listNotes(req.auth.tenantId, req.params.id) });
  }),
);

router.post(
  '/conversations/:id/notes',
  requireTenantPermission('inbox:update'),
  validate({ params: conversationIdParam, body: noteSchema }),
  asyncHandler(async (req, res) => {
    res.status(201).json({ data: await addNote(req.auth.tenantId, req.params.id, await actorOf(req), req.body.body) });
  }),
);

router.get(
  '/media/:id',
  requireTenantPermission('inbox:read'),
  validate({ params: messageIdParam }),
  asyncHandler(async (req, res) => {
    const file = await messageMedia(req.auth.tenantId, req.params.id);
    /*
     * Security phase: the type comes from whoever sent the message. Only media
     * a browser renders safely is shown inline; HTML, SVG and anything else is
     * served as a download of opaque bytes, so a "photo" cannot be a page that
     * runs script on this origin.
     */
    const declared = String(file.mimeType ?? '').toLowerCase().split(';')[0].trim();
    const inline = /^(image\/(png|jpe?g|gif|webp)|audio\/[\w.+-]+|video\/[\w.+-]+|application\/pdf)$/.test(declared);
    res.setHeader('Content-Type', inline ? declared : 'application/octet-stream');
    if (file.size) res.setHeader('Content-Length', String(file.size));
    // Private: a customer's photo must not sit in a shared cache.
    res.setHeader('Cache-Control', 'private, max-age=3600');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    const safeName = String(file.filename ?? 'file').replace(/[^\w.\- ]+/g, '_');
    res.setHeader('Content-Disposition', `${inline ? 'inline' : 'attachment'}; filename="${safeName}"`);
    Readable.fromWeb(file.body).pipe(res);
  }),
);

export default router;
