import { ConflictError, NotFoundError, ValidationError } from '../lib/errors.js';
import { createLogger } from '../lib/logger.js';
import { prisma } from '../lib/prisma.js';
import { runAsSystem } from '../lib/tenant-scope.js';
import { recordAudit } from './audit.service.js';
import { stopForConversation } from './bot-runtime.service.js';
import { recordMessage } from './conversation-store.js';
import { withCredentials } from './integration.service.js';
import { fetchMedia, sendText, withinServiceWindow } from './whatsapp.service.js';

const log = createLogger('inbox');

/**
 * The Inbox (Phase 39): every conversation the workspace's channels brought
 * in, whoever answered it — a bot, the AI agent or a teammate.
 *
 * ## Folders
 *
 *   New       open, and no teammate has opened it yet
 *   Open      not resolved
 *   Resolved  `status = CLOSED`; a new message from the contact reopens it
 *   Spam      marked by a teammate; nothing automated answers it again
 *   All       everything except spam
 *
 * ## Intervene
 *
 * A teammate who intervenes takes the conversation over: any running bot is
 * stopped, and neither bots nor the agent answer the contact until the
 * teammate hands it back. Replying as a person implies the same thing, so a
 * reply takes the conversation over too.
 */

/** Channels a contact writes in on. The playground and the developer API are not conversations with customers. */
export const INBOX_CHANNELS = ['WHATSAPP', 'WEB_WIDGET', 'EMAIL', 'VOICE'];

const PAGE = 30;
const THREAD = 100;
const CONTACT_KEYS = ['email', 'company', 'leadStatus', 'marketingOptIn', 'ownerId'];

const FOLDERS = {
  all: { isSpam: false },
  new: { isSpam: false, status: { not: 'CLOSED' }, lastReadAt: null },
  open: { isSpam: false, status: { not: 'CLOSED' } },
  resolved: { isSpam: false, status: 'CLOSED' },
  spam: { isSpam: true },
};

function base(tenantId) {
  // A conversation with no message yet (a widget opened and closed) is not one to answer.
  return { tenantId, channel: { in: INBOX_CHANNELS }, lastMessageAt: { not: null } };
}

function assigneeFilter(assignee, userId) {
  if (assignee === 'me') return { assignedToId: userId };
  if (assignee === 'unassigned') return { assignedToId: null };
  if (assignee) return { assignedToId: assignee };
  return {};
}

/** The number beside each folder. */
export async function inboxCounts(tenantId, userId) {
  const count = (where) => prisma.conversation.count({ where: { ...base(tenantId), ...where } });
  const [all, fresh, open, resolved, spam, mine, unassigned] = await Promise.all([
    count(FOLDERS.all),
    count(FOLDERS.new),
    count(FOLDERS.open),
    count(FOLDERS.resolved),
    count(FOLDERS.spam),
    count({ ...FOLDERS.open, assignedToId: userId }),
    count({ ...FOLDERS.open, assignedToId: null }),
  ]);
  const unread = await prisma.conversation.count({ where: { ...base(tenantId), ...FOLDERS.all, unreadCount: { gt: 0 } } });
  return { all, new: fresh, open, resolved, spam, mine, unassigned, unread };
}

/**
 * One page of the conversation list: pinned first, then most recent.
 *
 * @param {object} filters  folder, search, channel, assignee ('me' | 'unassigned' | user id), cursor
 */
export async function listInbox(tenantId, userId, { folder = 'all', search, channel, assignee, cursor, limit = PAGE } = {}) {
  const term = search?.trim();
  const where = {
    ...base(tenantId),
    ...(FOLDERS[folder] ?? FOLDERS.all),
    ...(channel ? { channel } : {}),
    ...assigneeFilter(assignee, userId),
    ...(term
      ? {
          OR: [
            { endUserName: { contains: term, mode: 'insensitive' } },
            { endUserIdentifier: { contains: term, mode: 'insensitive' } },
            { lastMessagePreview: { contains: term, mode: 'insensitive' } },
          ],
        }
      : {}),
  };

  const rows = await prisma.conversation.findMany({
    where,
    orderBy: [{ pinnedAt: { sort: 'desc', nulls: 'last' } }, { lastMessageAt: 'desc' }, { id: 'desc' }],
    take: limit + 1,
    ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
    include: { assignedTo: { select: { id: true, firstName: true, lastName: true, email: true } } },
  });

  const page = rows.slice(0, limit);
  const bots = await latestBots(tenantId, page.map((row) => row.id));

  return {
    items: page.map((row) => ({ ...summary(row), bot: bots.get(row.id) ?? null })),
    nextCursor: rows.length > limit ? page.at(-1).id : null,
  };
}

/** One conversation: the contact, who has it, and the latest messages. */
export async function getThread(tenantId, conversationId, { before } = {}) {
  const conversation = await findConversation(tenantId, conversationId, {
    assignedTo: { select: { id: true, firstName: true, lastName: true, email: true } },
  });

  const messages = await prisma.message.findMany({
    where: { tenantId, conversationId, ...(before ? { createdAt: { lt: new Date(before) } } : {}) },
    // A question and its answer are written in one transaction and can share a
    // millisecond; the role breaks the tie so the question always comes first.
    orderBy: [{ createdAt: 'desc' }, { role: 'desc' }],
    take: THREAD + 1,
  });
  const page = messages.slice(0, THREAD).reverse();

  const [lastInbound, session, notes, owner] = await Promise.all([
    prisma.message.findFirst({
      where: { tenantId, conversationId, role: 'USER' },
      orderBy: { createdAt: 'desc' },
      select: { createdAt: true },
    }),
    prisma.botSession.findFirst({
      where: { tenantId, conversationId },
      orderBy: { startedAt: 'desc' },
      include: { bot: { select: { id: true, name: true } } },
    }),
    prisma.conversationNote.count({ where: { tenantId, conversationId } }),
    contactOwner(tenantId, conversation.endUserMeta?.ownerId),
  ]);

  const windowOpen = conversation.channel === 'WHATSAPP' && withinServiceWindow(lastInbound?.createdAt);

  return {
    ...summary(conversation),
    contact: contactOf(conversation, owner),
    agentId: conversation.agentId,
    startedAt: conversation.startedAt,
    noteCount: notes,
    bot: session ? { id: session.bot.id, name: session.bot.name, status: session.status } : null,
    serviceWindow:
      conversation.channel === 'WHATSAPP'
        ? {
            open: windowOpen,
            closesAt: lastInbound ? new Date(lastInbound.createdAt.getTime() + 24 * 3_600_000) : null,
          }
        : null,
    // Only WhatsApp can carry a teammate's reply from here today.
    canReply: conversation.channel === 'WHATSAPP',
    messages: page.map(presentMessage),
    hasMore: messages.length > THREAD,
  };
}

/** Opened by a teammate: nothing unread, and no longer "New". */
export async function markRead(tenantId, conversationId) {
  await findConversation(tenantId, conversationId);
  await runAsSystem('mark a conversation read', () =>
    prisma.conversation.update({ where: { id: conversationId }, data: { lastReadAt: new Date(), unreadCount: 0 } }),
  );
}

/**
 * Change how a conversation is filed: status, assignee, pin, spam, tags.
 *
 * @param {object} patch  { status?: 'OPEN'|'RESOLVED', assignedToId?: string|null, pinned?: boolean, spam?: boolean, tags?: string[] }
 */
export async function updateConversation(tenantId, conversationId, actor, patch) {
  const conversation = await findConversation(tenantId, conversationId);
  if (patch.assignedToId) await requireMember(tenantId, patch.assignedToId);

  const data = {
    ...(patch.status === 'RESOLVED' ? { status: 'CLOSED', endedAt: new Date() } : {}),
    ...(patch.status === 'OPEN' ? { status: 'OPEN', endedAt: null } : {}),
    ...(patch.assignedToId !== undefined ? { assignedToId: patch.assignedToId } : {}),
    ...(patch.pinned !== undefined ? { pinnedAt: patch.pinned ? new Date() : null } : {}),
    ...(patch.spam !== undefined ? { isSpam: patch.spam } : {}),
    ...(patch.tags !== undefined ? { tags: [...new Set(patch.tags.map((tag) => tag.trim()).filter(Boolean))] } : {}),
  };

  // Spam and resolution both end whatever bot was mid-conversation.
  if (patch.spam === true || patch.status === 'RESOLVED') {
    await stopForConversation(tenantId, conversationId, patch.spam ? 'Marked as spam.' : 'Resolved by a teammate.');
  }

  await runAsSystem('update a conversation', () => prisma.conversation.update({ where: { id: conversationId }, data }));

  if (patch.assignedToId !== undefined && patch.assignedToId !== conversation.assignedToId) {
    const name = patch.assignedToId ? await memberName(tenantId, patch.assignedToId) : null;
    await systemNote(tenantId, conversationId, name ? `Assigned to ${name} by ${actor.name}` : `Unassigned by ${actor.name}`);
  }
  if (patch.status === 'RESOLVED' && conversation.status !== 'CLOSED') {
    await systemNote(tenantId, conversationId, `Resolved by ${actor.name}`);
  }
  if (patch.status === 'OPEN' && conversation.status === 'CLOSED') {
    await systemNote(tenantId, conversationId, `Reopened by ${actor.name}`);
  }

  return getThread(tenantId, conversationId);
}

/** Edit the contact panel. Name is the conversation's; the rest live with it. */
export async function updateContact(tenantId, conversationId, patch) {
  const conversation = await findConversation(tenantId, conversationId);
  if (patch.ownerId) await requireMember(tenantId, patch.ownerId);

  const meta = { ...(conversation.endUserMeta ?? {}) };
  for (const key of CONTACT_KEYS) {
    if (patch[key] !== undefined) meta[key] = patch[key];
  }

  await runAsSystem('update a contact', () =>
    prisma.conversation.update({
      where: { id: conversationId },
      data: { endUserMeta: meta, ...(patch.name !== undefined ? { endUserName: patch.name || null } : {}) },
    }),
  );
  return getThread(tenantId, conversationId);
}

/** A teammate takes over: bots stop, the agent stays quiet, and it is theirs if nobody had it. */
export async function intervene(tenantId, conversationId, actor) {
  const conversation = await findConversation(tenantId, conversationId);
  await takeOver(tenantId, conversation, actor);
  return getThread(tenantId, conversationId);
}

/** Hand the conversation back to the bots and the agent. */
export async function release(tenantId, conversationId, actor) {
  const conversation = await findConversation(tenantId, conversationId);
  if (!conversation.humanTakeover) return getThread(tenantId, conversationId);

  await runAsSystem('release a conversation', () =>
    prisma.conversation.update({ where: { id: conversationId }, data: { humanTakeover: false } }),
  );
  await systemNote(tenantId, conversationId, `${actor.name} handed the conversation back to automation`);
  return getThread(tenantId, conversationId);
}

/**
 * Reply as a person.
 *
 * WhatsApp only, and only inside its 24-hour service window — Meta refuses a
 * free-form message after that, and saying so before sending beats error 131047.
 */
export async function sendReply(tenantId, conversationId, actor, text) {
  const conversation = await findConversation(tenantId, conversationId);

  if (conversation.channel !== 'WHATSAPP') {
    throw new ConflictError('Replies from the inbox are available on WhatsApp conversations for now.');
  }
  if (conversation.isSpam) throw new ConflictError('This contact is marked as spam. Unmark them to reply.');

  const lastInbound = await prisma.message.findFirst({
    where: { tenantId, conversationId, role: 'USER' },
    orderBy: { createdAt: 'desc' },
    select: { createdAt: true },
  });
  if (!withinServiceWindow(lastInbound?.createdAt)) {
    throw new ConflictError(
      'WhatsApp only allows a free-form reply within 24 hours of the customer’s last message. ' +
        'Send an approved template instead, or wait for them to write again.',
    );
  }

  const integration = await prisma.integration.findFirst({ where: { tenantId, type: 'WHATSAPP', deletedAt: null } });
  if (!integration || integration.status !== 'CONNECTED') {
    throw new ConflictError('WhatsApp is not connected. Check it under Integrations.');
  }

  await takeOver(tenantId, conversation, actor);

  const sent = await withCredentials(integration, (credentials) =>
    sendText({ credentials, to: conversation.externalId, text }),
  );

  const message = await recordMessage({
    tenantId,
    conversationId,
    role: 'ASSISTANT',
    content: text,
    meta: {
      source: 'human',
      authorId: actor.id,
      authorName: actor.name,
      ...(sent?.messageId ? { whatsappMessageId: sent.messageId, deliveryStatus: 'sent' } : {}),
    },
  });

  // Replying is reading.
  await runAsSystem('mark a conversation read', () =>
    prisma.conversation.update({ where: { id: conversationId }, data: { lastReadAt: new Date(), unreadCount: 0 } }),
  );

  log.info({ tenantId, conversationId }, 'A teammate replied from the inbox');
  return presentMessage(message);
}

// --- notes ---------------------------------------------------------------------

export async function listNotes(tenantId, conversationId) {
  await findConversation(tenantId, conversationId);
  const notes = await prisma.conversationNote.findMany({
    where: { tenantId, conversationId },
    orderBy: { createdAt: 'desc' },
    include: { author: { select: { id: true, firstName: true, lastName: true, email: true } } },
  });
  return notes.map((note) => ({
    id: note.id,
    body: note.body,
    source: note.source,
    author: note.author ? { id: note.author.id, name: nameOf(note.author) } : null,
    createdAt: note.createdAt,
  }));
}

export async function addNote(tenantId, conversationId, actor, body) {
  await findConversation(tenantId, conversationId);
  await runAsSystem('add a conversation note', () =>
    prisma.conversationNote.create({ data: { tenantId, conversationId, authorId: actor.id, source: 'user', body } }),
  );
  return listNotes(tenantId, conversationId);
}

// --- media -----------------------------------------------------------------------

/** The photo, voice note or document a contact sent, fetched through the workspace's WhatsApp account. */
export async function messageMedia(tenantId, messageId) {
  const message = await prisma.message.findFirst({ where: { id: messageId, tenantId }, select: { meta: true } });
  const mediaId = message?.meta?.media?.id;
  if (!mediaId) throw new NotFoundError('Media');

  const integration = await prisma.integration.findFirst({ where: { tenantId, type: 'WHATSAPP', deletedAt: null } });
  if (!integration) throw new NotFoundError('WhatsApp connection');

  const file = await withCredentials(integration, (credentials) => fetchMedia({ credentials, mediaId }));
  return { ...file, filename: message.meta.media.filename ?? null };
}

/** Teammates a conversation can be assigned to. */
export async function assignees(tenantId) {
  const users = await prisma.tenantUser.findMany({
    where: { tenantId, deletedAt: null, status: { not: 'DISABLED' } },
    select: { id: true, firstName: true, lastName: true, email: true },
    orderBy: { firstName: 'asc' },
  });
  return users.map((user) => ({ id: user.id, name: nameOf(user), email: user.email }));
}

// =============================================================================

async function findConversation(tenantId, conversationId, include) {
  const conversation = await prisma.conversation.findFirst({
    where: { id: conversationId, tenantId, channel: { in: INBOX_CHANNELS } },
    ...(include ? { include } : {}),
  });
  if (!conversation) throw new NotFoundError('Conversation');
  return conversation;
}

async function takeOver(tenantId, conversation, actor) {
  await stopForConversation(tenantId, conversation.id, `${actor.name} took over.`);
  if (conversation.humanTakeover) return;

  await runAsSystem('take over a conversation', () =>
    prisma.conversation.update({
      where: { id: conversation.id },
      data: {
        humanTakeover: true,
        ...(conversation.assignedToId ? {} : { assignedToId: actor.id }),
        ...(conversation.status === 'CLOSED' ? { status: 'OPEN', endedAt: null } : {}),
      },
    }),
  );
  await systemNote(tenantId, conversation.id, `${actor.name} took over the conversation`);
  await recordAudit({ action: 'inbox.intervened', entityType: 'Conversation', entityId: conversation.id, tenantId });
}

/** An event in the thread itself ("Assigned to Neha"), as WhatsApp inboxes show them. */
async function systemNote(tenantId, conversationId, text) {
  await runAsSystem('record a conversation event', () =>
    prisma.message.create({ data: { tenantId, conversationId, role: 'SYSTEM', content: text, meta: { source: 'system' } } }),
  );
}

async function requireMember(tenantId, userId) {
  const user = await prisma.tenantUser.findFirst({ where: { id: userId, tenantId, deletedAt: null }, select: { id: true } });
  if (!user) throw new ValidationError([{ field: 'assignedToId', message: 'That person is not in this workspace.' }]);
}

async function memberName(tenantId, userId) {
  const user = await prisma.tenantUser.findFirst({
    where: { id: userId, tenantId },
    select: { firstName: true, lastName: true, email: true },
  });
  return user ? nameOf(user) : 'a teammate';
}

async function contactOwner(tenantId, ownerId) {
  if (!ownerId) return null;
  const user = await prisma.tenantUser.findFirst({
    where: { id: ownerId, tenantId },
    select: { id: true, firstName: true, lastName: true, email: true },
  });
  return user ? { id: user.id, name: nameOf(user) } : null;
}

/** The most recent bot in each conversation — the name under each row in the list. */
async function latestBots(tenantId, conversationIds) {
  if (conversationIds.length === 0) return new Map();
  const sessions = await prisma.botSession.findMany({
    where: { tenantId, conversationId: { in: conversationIds } },
    orderBy: { startedAt: 'desc' },
    distinct: ['conversationId'],
    include: { bot: { select: { id: true, name: true } } },
  });
  return new Map(
    sessions.map((session) => [session.conversationId, { id: session.bot.id, name: session.bot.name, status: session.status }]),
  );
}

export function nameOf(user) {
  return [user.firstName, user.lastName].filter(Boolean).join(' ') || user.email;
}

function summary(row) {
  return {
    id: row.id,
    channel: row.channel,
    name: row.endUserName || row.endUserIdentifier || 'Guest',
    identifier: row.endUserIdentifier ?? row.externalId,
    preview: row.lastMessagePreview,
    lastMessageAt: row.lastMessageAt,
    unreadCount: row.unreadCount,
    status: row.status === 'CLOSED' ? 'RESOLVED' : 'OPEN',
    isNew: row.lastReadAt === null && row.status !== 'CLOSED',
    pinned: Boolean(row.pinnedAt),
    isSpam: row.isSpam,
    humanTakeover: row.humanTakeover,
    tags: row.tags ?? [],
    assignee: row.assignedTo ? { id: row.assignedTo.id, name: nameOf(row.assignedTo) } : null,
  };
}

function contactOf(conversation, owner) {
  const meta = conversation.endUserMeta ?? {};
  return {
    name: conversation.endUserName ?? null,
    phone: conversation.channel === 'WHATSAPP' || conversation.channel === 'VOICE' ? (conversation.endUserIdentifier ?? conversation.externalId) : null,
    identifier: conversation.endUserIdentifier ?? conversation.externalId,
    email: meta.email ?? (conversation.channel === 'EMAIL' ? conversation.endUserIdentifier : null),
    company: meta.company ?? null,
    leadStatus: meta.leadStatus ?? null,
    marketingOptIn: meta.marketingOptIn ?? null,
    owner,
    fields: meta.fields ?? {},
  };
}

const DIRECTIONS = { USER: 'in', SYSTEM: 'event' };

function presentMessage(message) {
  const meta = message.meta ?? {};
  let source = meta.source ?? null;
  if (!source) source = message.role === 'USER' ? 'contact' : 'agent';
  if (message.role === 'USER') source = 'contact';
  return {
    id: message.id,
    role: message.role,
    direction: DIRECTIONS[message.role] ?? 'out',
    source,
    content: message.content,
    payload: meta.payload ?? null,
    media: meta.media ? { kind: meta.media.kind, mimeType: meta.media.mimeType, filename: meta.media.filename } : null,
    location: meta.location ?? null,
    authorName: meta.authorName ?? null,
    botId: meta.botId ?? null,
    deliveryStatus: meta.deliveryStatus ?? null,
    deliveryError: meta.deliveryError ?? null,
    createdAt: message.createdAt,
  };
}
