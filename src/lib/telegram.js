/**
 * The Telegram Bot API, as much of it as a support channel needs.
 *
 * Telegram is the one free channel with no review and no business account:
 * a token from @BotFather is the whole setup. Everything here is plain HTTPS
 * to api.telegram.org with the token in the path — which is why no URL built
 * here is ever logged.
 *
 * `toTelegram` turns the platform's channel-neutral bot message (the same one
 * WhatsApp gets) into a Bot API call, and `parseUpdate` turns an update into
 * the inbound shape the bot runtime and the agent already understand. Both are
 * pure, so they are tested without the network.
 */

const API = 'https://api.telegram.org';
const TIMEOUT_MS = 15_000;
const TEXT_LIMIT = 4096;
const CAPTION_LIMIT = 1024;

/** Updates the channel asks Telegram for — nothing it would ignore. */
export const ALLOWED_UPDATES = ['message', 'callback_query'];

/** `123456:ABC…` → its numeric prefix, which is the bot's public id. */
export function botIdOf(token) {
  const match = /^(\d{5,15}):[A-Za-z0-9_-]{30,}$/.exec(String(token ?? '').trim());
  return match ? match[1] : null;
}

const cut = (text, limit) => {
  const value = String(text ?? '');
  return value.length > limit ? `${value.slice(0, limit - 1)}…` : value;
};

/**
 * Call one Bot API method. Throws Telegram's own `description` on failure —
 * "Unauthorized" or "chat not found" tells a customer what to fix.
 *
 * @param {string} token
 * @param {string} method
 * @param {object|FormData} [body]
 */
export async function callTelegram(token, method, body = {}, { signal } = {}) {
  const isForm = typeof FormData !== 'undefined' && body instanceof FormData;
  let response;
  try {
    response = await fetch(`${API}/bot${token}/${method}`, {
      method: 'POST',
      headers: isForm ? undefined : { 'content-type': 'application/json' },
      body: isForm ? body : JSON.stringify(body),
      signal: signal ?? AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (error) {
    // Never rethrow the fetch error itself: its message can carry the URL, and the URL carries the token.
    throw new Error(
      error?.name === 'TimeoutError' ? 'Telegram did not answer in time.' : 'Telegram could not be reached.',
    );
  }

  let payload = null;
  try {
    payload = await response.json();
  } catch {
    // Not JSON — handled below.
  }
  if (!payload?.ok) {
    throw new Error(payload?.description ?? `Telegram answered ${response.status}.`);
  }
  return payload.result;
}

const inlineKeyboard = (rows) => ({ inline_keyboard: rows });
const callbackData = (id) => String(id ?? '').slice(0, 64);

function framed(message) {
  return [message.header, message.body, message.footer]
    .filter((part) => String(part ?? '').trim())
    .join('\n\n');
}

const MEDIA_METHODS = {
  image: ['sendPhoto', 'photo'],
  video: ['sendVideo', 'video'],
  document: ['sendDocument', 'document'],
  audio: ['sendAudio', 'audio'],
};

/**
 * A channel-neutral bot message as one Bot API call.
 *
 * Telegram has no list or "call to action" message, so a list becomes one
 * button per row and a link becomes a URL button — the same choice, the same
 * ids, so the runtime routes a tap exactly as it does on WhatsApp.
 *
 * @param {number|string} chatId
 * @param {object} message
 * @returns {{method: string, body: object, upload?: {field: string}}}
 */
export function toTelegram(chatId, message) {
  const chat = { chat_id: chatId };

  switch (message.type) {
    case 'text':
      return { method: 'sendMessage', body: { ...chat, text: cut(message.text, TEXT_LIMIT) } };

    case 'buttons': {
      const keyboard = inlineKeyboard(
        (message.buttons ?? []).map((button) => [
          { text: cut(button.title, 64), callback_data: callbackData(button.id) },
        ]),
      );
      if (['image', 'video', 'document'].includes(message.headerType) && message.headerUrl) {
        const [method, field] = MEDIA_METHODS[message.headerType];
        return {
          method,
          body: {
            ...chat,
            [field]: message.headerUrl,
            caption: cut(framed({ ...message, header: null }), CAPTION_LIMIT),
            reply_markup: keyboard,
          },
        };
      }
      return {
        method: 'sendMessage',
        body: { ...chat, text: cut(framed(message), TEXT_LIMIT), reply_markup: keyboard },
      };
    }

    case 'list':
      return {
        method: 'sendMessage',
        body: {
          ...chat,
          text: cut(framed(message), TEXT_LIMIT),
          reply_markup: inlineKeyboard(
            (message.items ?? []).map((item) => [
              {
                text: cut(item.description ? `${item.title} — ${item.description}` : item.title, 64),
                callback_data: callbackData(item.id),
              },
            ]),
          ),
        },
      };

    case 'cta_url':
      return {
        method: 'sendMessage',
        body: {
          ...chat,
          text: cut(framed(message), TEXT_LIMIT),
          reply_markup: inlineKeyboard([[{ text: cut(message.buttonText, 64), url: message.url }]]),
        },
      };

    case 'location_request':
      return {
        method: 'sendMessage',
        body: {
          ...chat,
          text: cut(message.body, TEXT_LIMIT),
          reply_markup: {
            keyboard: [[{ text: 'Share my location', request_location: true }]],
            one_time_keyboard: true,
            resize_keyboard: true,
          },
        },
      };

    case 'location':
      return message.name && message.address
        ? {
            method: 'sendVenue',
            body: {
              ...chat,
              latitude: Number(message.latitude),
              longitude: Number(message.longitude),
              title: cut(message.name, 256),
              address: cut(message.address, 256),
            },
          }
        : {
            method: 'sendLocation',
            body: { ...chat, latitude: Number(message.latitude), longitude: Number(message.longitude) },
          };

    case 'media': {
      const [method, field] = MEDIA_METHODS[message.mediaType] ?? MEDIA_METHODS.document;
      const caption = message.caption ? { caption: cut(message.caption, CAPTION_LIMIT) } : {};
      // An uploaded file is sent as multipart by the caller; a URL is sent as-is.
      return message.mediaKey
        ? { method, body: { ...chat, ...caption }, upload: { field } }
        : { method, body: { ...chat, [field]: message.url, ...caption } };
    }

    case 'template':
      throw new Error('Message templates are a WhatsApp feature; Telegram has none.');

    default:
      throw new Error(`Unknown bot message type "${message.type}"`);
  }
}

/**
 * One update, as the inbound message the runtime and the agent understand.
 * `null` for anything the channel does not answer: groups and channels (a bot
 * added to a group would otherwise reply to every line), edits, joins.
 *
 * @param {object} update
 */
export function parseUpdate(update) {
  if (update?.callback_query) {
    const query = update.callback_query;
    const chat = query.message?.chat;
    if (!chat || chat.type !== 'private') return null;
    return {
      updateId: update.update_id,
      chatId: String(chat.id),
      name: nameOf(query.from),
      text: String(query.data ?? ''),
      replyId: String(query.data ?? ''),
      type: 'interactive',
      callbackQueryId: query.id,
    };
  }

  const message = update?.message;
  if (!message || message.chat?.type !== 'private') return null;

  const base = { updateId: update.update_id, chatId: String(message.chat.id), name: nameOf(message.from) };

  if (message.location) {
    return {
      ...base,
      text: '',
      type: 'location',
      location: { latitude: message.location.latitude, longitude: message.location.longitude },
    };
  }

  const kind = message.photo
    ? 'image'
    : message.video
      ? 'video'
      : message.voice || message.audio
        ? 'audio'
        : message.document
          ? 'document'
          : null;
  return {
    ...base,
    text: String(message.text ?? message.caption ?? ''),
    type: message.text ? 'text' : (kind ?? 'unsupported'),
  };
}

function nameOf(from) {
  if (!from) return null;
  return [from.first_name, from.last_name].filter(Boolean).join(' ') || from.username || null;
}
