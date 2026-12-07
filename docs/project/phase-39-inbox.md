# Phase 39: Inbox

Requested by the owner on 2026-11-17 as task 2, modelled on the Turbodev inbox screenshot. One
screen brings together every conversation the workspace's channels receive, whoever answered it:
a bot (Phase 38), the AI agent, or a teammate.

## The screen (`/app/inbox`)

- **Folders:** All Chats, New, Open, Resolved and Spam, each with a count. There are also two
  views, Assigned to me and Unassigned.
- **List:** pinned conversations come first, then the most recent. Each row shows an avatar, the
  name, when the last message arrived, a preview of it and the unread count. The row also shows
  who has the conversation: the assigned teammate, otherwise the last bot that ran, otherwise
  "Unassigned". It ends with the channel icon. The list can be searched, and filtered by channel
  and by assignee.
- **Thread:** messages are grouped under date separators, with incoming messages on white and
  outgoing ones on green. Every outgoing message is marked as sent by a bot, the AI agent or a
  named teammate, and carries WhatsApp ticks (sent, delivered, read, failed). Events such as
  "Assigned to…" and "Moksha took over" appear inside the thread. Photos, voice notes and
  documents from the contact are fetched through the workspace's WhatsApp account.
- **Header:** the Tags editor, the assignee picker and a ⋮ menu. The menu can pin, resolve or
  reopen, mark as spam or not spam, and hand the conversation back to automation.
- **Footer:** the **Intervene** button. After it, a reply box that refuses to send outside
  WhatsApp's 24-hour window and says so.
- **Right panel:** two tabs. **User Info** shows Name, Phone, Email, Marketing Opt In, Contact
  Owner, Company and Lead Status, all editable. **Notes** holds internal notes, including any a
  bot's Add Note step wrote.
- The selected folder and the open conversation are kept in the URL. The list refreshes every
  5 s, the open thread every 4 s, and the counts every 10 s.

## Decisions

- **The inbox state is stored on `Conversation`:** `lastMessageAt`, `lastMessagePreview`,
  `unreadCount`, `lastReadAt` ("New" means null), `pinnedAt`, `isSpam`, `humanTakeover` and
  `tags`. This lets the list sort and count without reading messages. Migration
  `20261117130000_phase39_inbox` backfills existing conversations and marks them as read, so the
  inbox does not open with everything flagged "New".
- **Every message write goes through `conversation-store.js`** or `recordTurn`, and both keep
  those fields up to date. The agent, the bots, the WhatsApp channel and the inbox all use one of
  these two paths.
- **Intervene means automation stays silent.** A teammate who intervenes, or who replies, stops
  any running bot. After that, neither bots nor the agent answer this contact until someone
  chooses "Hand back to automation". Spam also silences automation. The contact's messages are
  still recorded and counted as unread.
- **A new message from the contact reopens a resolved conversation** on WhatsApp and email.
  Conversations from the API and the widget keep their own rules for closing.
- **Delivery ticks only move forward.** Meta can send "delivered" after "read". A receipt is
  matched to its message by the WhatsApp message id, looking back one week.
- **Thread order breaks ties by role.** A question and its answer are written in one transaction
  and can share a millisecond, so the question always comes first. A test found this.
- **Teammate replies are WhatsApp-only for now.** On other channels the composer explains that.

## Not built

- **Live push.** The inbox polls instead of using SSE or WebSockets.
- **An unread badge on the sidebar "Inbox" item.** The nav config has no badge support yet.
- **Replies to LiveChat or email from the inbox.** Email still uses its own draft flow.
- **Sending a template from the inbox when the 24-hour window is closed.** The service exists
  (`sendApprovedTemplate`), but there is no UI for it yet.
- **A real `Contact` model and Contacts page.** Contact fields live in `Conversation.endUserMeta`
  for now.

## Tests

- Backend `tests/integration/inbox.test.js` (9 tests). These cover filing, unread and read,
  resolve and reopen, assign with events, spam silence, Intervene silence and release,
  WhatsApp reply with forward-only ticks, the 24-hour refusal, the contact and notes, and media
  served only to the owning tenant.
- `tenant-isolation-http.test.js` now also attacks every inbox route from another tenant.
- Frontend `tests/inbox-page.test.jsx` (5 tests, including axe).
