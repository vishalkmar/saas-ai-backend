# Telegram

Added 2026-11-18 at the owner's request. Telegram is the one free messaging channel with no
business verification and no app review: a token from @BotFather is the whole setup.

## Setup (what the customer does)

1. In Telegram, open **@BotFather** and send `/newbot`.
2. Choose a name, and a username that ends in `bot`.
3. Paste the token into **Integrations → Telegram** and press **Connect**.

## What the platform does

| Step     | Where                                                                                                                                                                                                                                                   |
| -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Prepare  | `prepare()` in `telegram-channel.service.js` derives `botId` from the token and generates `webhookSecret`                                                                                                                                               |
| Check    | `getMe` returns the username and name, and stores the `t.me` link in `config`                                                                                                                                                                           |
| Delivery | **Webhook** when `API_PUBLIC_URL` is public HTTPS: `setWebhook` to `/v1/webhooks/telegram/:botId` with the secret. **Polling** otherwise: `deleteWebhook`, then `pollOnce()` every 3 s, started in `src/index.js`                                       |
| Inbound  | `parseUpdate()`: private chats only, text, button taps (`callback_query`), location, media as "not text"                                                                                                                                                |
| Answer   | Human takeover or spam → held for the Inbox. A published bot on channel `TELEGRAM` → the bot runs. Otherwise → the agent (`ask`, channel `TELEGRAM`), metered as a message                                                                              |
| Bots     | `deliver()` in `bot-runtime.service.js` sends through `toTelegram()`. Buttons and lists become inline buttons carrying the same ids, a link becomes a URL button, and a location request becomes a share-location keyboard. Templates are WhatsApp-only |

## Security

- The token and the webhook secret are encrypted at rest (Phase 30). The token is never returned
  by any API and never logged: it travels in the request path, so no Telegram URL is logged.
- A webhook with the wrong `X-Telegram-Bot-Api-Secret-Token` is refused with a 401. An update for
  a bot nobody has connected is acknowledged and dropped, so Telegram stops retrying it.
- Each update is claimed once (`processed_webhooks`, provider `TELEGRAM`), so a redelivery is not
  answered twice. The polling offset is stored on the integration, so a restart neither repeats
  nor loses updates.
- Group chats are ignored. A bot added to a group would otherwise answer every line.

## Not yet

- Media that a person sends (photos, voice) is not read. They get a polite "please type" reply.
- Disconnecting deletes the stored token but does not call `deleteWebhook`. Telegram keeps
  pushing to a route that acknowledges and drops the updates, until the bot is pointed somewhere
  else or removed in @BotFather.

## Tests

`tests/unit/telegram.test.js` (the mapping and the update parsing) and
`tests/integration/telegram-channel.test.js`. The integration test covers connecting, a bad
token, a revoked token, the webhook secret, redelivery, groups, human takeover, polling with its
offset, and tenant isolation. The Telegram API is replaced, so no test reaches Telegram.
