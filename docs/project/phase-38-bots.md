# Phase 38: Bots (visual flow builder)

Requested by the owner on 2026-11-17, modelled on the Turbodev "Bots" screens: a list of bots, a
Create Bot side panel, and a canvas editor where steps are connected into a flow. This is task 1
of the owner's customer-dashboard list. Task 2, the Inbox, comes next.

## What a bot is

A bot is a flow that answers on a channel **before the AI agent does**. A message from a contact
reaches `handleInbound()` (in `bot-runtime.service.js`) first:

1. If the contact is part-way through a bot, the message is their answer.
2. If not, and the message matches a live bot's trigger phrase, that bot starts.
3. If no keyword bot matches and the workspace has a published **default** bot, that bot starts.
4. Otherwise the bot layer returns "not mine", and the agent answers as it always has.

A workspace with no published bots behaves exactly as it did before this phase.

## Files

| Layer     | File                                                                                                          |
| --------- | ------------------------------------------------------------------------------------------------------------- |
| Schema    | `Bot`, `BotSession`, `ConversationNote`, `Conversation.assignedToId`; migration `20261117120000_phase38_bots` |
| Pure      | `src/lib/bot-flow.js` (node types and outlets, validation, triggers, conditions, `{{variables}}`)             |
| HTTP      | `src/lib/bot-http.js` (the API Call step, guarded against SSRF)                                               |
| Build     | `src/services/bot.service.js`, `src/routes/bots.routes.js` (`/v1/bots/*`), `src/schemas/bot.schemas.js`       |
| Run       | `src/services/bot-runtime.service.js`; hooked into `whatsapp-channel.service.js`; job `bots:wake`             |
| Transport | `whatsapp.service.js` `sendMessage()` (buttons, lists, media, CTA URL, location, location request)            |
| Frontend  | `pages/tenant/BotsPage.jsx`, `pages/tenant/BotEditor.jsx`, `components/bots/*`, `lib/api/bots.js`             |

## Decisions

- **The draft and the live flow are separate copies.** The editor autosaves `draftFlow`. Only
  Publish copies it to `publishedFlow`, which is the only thing the runtime reads. A live bot can
  therefore be edited without a customer meeting a half-built step.
- **Outlet names are one contract on both sides.** For example `next`, `success`/`failure`,
  `btn:<id>`, `item:<id>`, `fallback`, `true`/`false`, `complete`/`interrupt`. They are defined in
  `NODE_TYPES` (backend) and `NODE_CATALOG` (frontend), and changing one means changing the other.
- **A button answer is routed by the tapped id, not its label.** Typing the label also works.
  Anything else either takes the `fallback` outlet, if one is drawn, or the question is asked again.
- **Publish refuses anything that would fail in front of a customer:** an unfinished step, a
  keyword bot with no trigger, a trigger another live bot on an overlapping channel already
  owns, and a second default bot for a channel. Each problem names its step, and the editor
  marks that step red.
- **The waiting state is saved before the question is sent.** The other way round, a fast tap
  arrived before the session said it was waiting and was dropped. A test caught this race.
- **Every resume claims its step with a conditional update.** If two deliveries race, one wins
  and the other is recorded on the conversation without being acted on.
- **Delay steps are durable.** A delay of 5 minutes or less is also timed in-process. The
  `bots:wake` job, which runs every minute, wakes everything else, including delays interrupted
  by a deploy, and expires questions left unanswered past the bot's completion time.
- **API Call is SSRF-guarded.** `assertPublicUrl` checks every hop, and redirects are followed by
  hand (GET only). Variables are inserted into a JSON body as string content, so a contact cannot
  change the shape of the request. The timeout is 10 s, responses are capped at 256 KB, and
  credential-looking query parameters are masked in the log.
- **Bot messages are stored on the same conversation as the agent's,** with
  `meta.source = 'bot'` and the channel-neutral payload. The Inbox can show one thread per
  contact and render buttons from `meta.payload`.
- **The test chat runs the draft** on channel `PLAYGROUND`, with no conversation and no WhatsApp.
  Its outgoing messages live in the session log. API calls really run in the test chat. Test
  sessions are excluded from the 7-day count and from the Logs tab.
- **Any member of the workspace can build bots,** the same as reading conversations.

## Not built (honest gaps)

- **LiveChat runtime.** A bot can be created for the web widget, but the widget does not yet run
  bots. The runtime stores the messages, and the widget would need to read them.
- **Send Collection, Send Products, Wait for Order and native WhatsApp Flows,** which require a WhatsApp commerce catalogue or a Meta-managed Flow. Send Form now collects a conversational form directly in chat; it does not open a native WhatsApp Flow screen.
- **Bot messages are not metered** against the plan's message allowance. They cost no model
  tokens, but whether they should count is an owner decision.
- **Update Contact Fields** writes to `Conversation.endUserName` and `endUserMeta`. A real
  `Contact` model is expected with the Inbox and Contacts work, and the step should then write to
  it.

## Tests

- Backend `tests/unit/bot-flow.test.js` (17 tests): validation, triggers, interpolation,
  conditions, and API Call (SSRF, redirect hop, JSON injection, credential masking).
- Backend `tests/integration/bots.test.js` (14 tests): CRUD, publish refusals, collisions,
  tenant isolation, the real webhook path with Meta stubbed (trigger, button routing, retry,
  fall-through to the agent, unpublish stops sessions, delay wake, failed send), and the test
  chat.
- `tenant-isolation-http.test.js` now attacks all 11 bot routes from another tenant.
- Frontend `tests/bots-pages.test.jsx` (6 tests). The a11y sweep picks up both new pages
  automatically.

## Advanced builder update (2026-11-17)

- Send Form includes custom fields and lead, booking and support presets. A start button opens a conversational sequence of text, email, phone, number, date, choice, media or location questions. Fields can be reordered, required or optional (reply /skip). The completed object is saved under the configured variable; for example {{form_data.email}}. The existing session JSON stores progress durably, without a new migration.
- Ask nodes have 1?10 invalid-answer attempts, an error message, drop/skip/fallback actions, a timeout in minutes, and a timeout outlet. Legacy nodes without attempt settings retain their previous retry behavior. The jobs worker checks timeouts every minute. Disabled timeout means no automatic expiry. The simulator polls waiting questions as well as delays.
- Send Media accepts either an HTTP(S) link or an authenticated binary upload. Uploads allow JPEG/PNG (5 MB), MP4, MP3/M4A/AAC/OGG/AMR and PDF (16 MB). The API checks size, MIME and file signature. OGG must use Opus and MP4 must use WhatsApp-supported codecs; Meta remains the final codec validator. Assets use existing storage and are uploaded to the selected WhatsApp phone at send time, avoiding expired Meta media ids. Local downloads require the owning tenant.
- CTA and button messages have optional headers; button headers also support image/video/document URLs. List options support multiple sections with stable option ids, descriptions, a footer and variable insertion.
- Location search uses a Photon-compatible endpoint, with a 5-minute bounded cache, rate limits, request timeout and manual coordinates as fallback. Set BOT_GEOCODER_URL to a production geocoder for capacity/SLA; the default is Photon's public demo. Attribution remains visible in the editor.
- Assignment supports an active User, an AI Bot (Agent), or a named team routing group defined by selected workspace members. Team routing chooses the member with the fewest open conversations; simultaneous assignments are best-effort balancing. Human handoff can end the flow and pause automation. AI assignment selects the agent for later WhatsApp messages after this flow ends. Test chat logs actions but has no real conversation to assign or annotate.
- Publish checks include URL schemes, coordinate bounds, message limits, form keys/options, fallback connections, media ownership and active workspace assignees. Runtime checks run again after variable substitution. Failed question deliveries end with a recorded failure, rather than handing an already-claimed message to the AI agent.
- Modal header/footer stay visible while long configurations scroll. Save validates the step; Cancel keeps the original configuration. New automated coverage includes form completion, retries, disabled and due timeouts, transport payloads, tenant isolation, binary upload and accessible editor interactions.

External integration references: [Meta media API](https://developers.facebook.com/documentation/business-messaging/whatsapp/business-phone-numbers/media), [Photon](https://github.com/komoot/photon).

Live Meta delivery and a real-browser visual check are separate release checks; automated transport tests use a stubbed provider. Existing WEB_WIDGET runtime integration remains an open item above.
