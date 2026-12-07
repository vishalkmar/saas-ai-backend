import { describe, expect, it } from 'vitest';

import { botIdOf, parseUpdate, toTelegram } from '../../src/lib/telegram.js';

/**
 * The Telegram mapping, without the network: a bot message becomes the right
 * Bot API call, and an update becomes the inbound shape the runtime reads.
 */

const TOKEN = '7012345678:AAHk3jQ9xZ_vLpR2mN8sT4uW6yB1cD5eF7g';

describe('the bot token', () => {
  it('yields the bot id, and refuses anything that is not a token', () => {
    expect(botIdOf(TOKEN)).toBe('7012345678');
    expect(botIdOf(` ${TOKEN} `)).toBe('7012345678');
    expect(botIdOf('not-a-token')).toBeNull();
    expect(botIdOf('123:short')).toBeNull();
  });
});

describe('a bot message as a Bot API call', () => {
  it('sends text as plain text, cut at Telegram’s limit', () => {
    const call = toTelegram(42, { type: 'text', text: 'x'.repeat(5000) });
    expect(call.method).toBe('sendMessage');
    expect(call.body.chat_id).toBe(42);
    expect(call.body.text).toHaveLength(4096);
    expect(call.body.parse_mode).toBeUndefined();
  });

  it('turns buttons into inline buttons that carry the button ids', () => {
    const call = toTelegram(42, {
      type: 'buttons',
      header: 'Orders',
      body: 'What do you need?',
      buttons: [
        { id: 'btn_track', title: 'Track my order' },
        { id: 'btn_return', title: 'Return something' },
      ],
    });
    expect(call.method).toBe('sendMessage');
    expect(call.body.text).toBe('Orders\n\nWhat do you need?');
    expect(call.body.reply_markup.inline_keyboard).toEqual([
      [{ text: 'Track my order', callback_data: 'btn_track' }],
      [{ text: 'Return something', callback_data: 'btn_return' }],
    ]);
  });

  it('turns a list into one button per row, and a link into a URL button', () => {
    const list = toTelegram(1, {
      type: 'list',
      body: 'Pick a size',
      buttonText: 'Sizes',
      items: [{ id: 'item_s', title: 'Small', description: 'Fits 30–32' }],
    });
    expect(list.body.reply_markup.inline_keyboard).toEqual([
      [{ text: 'Small — Fits 30–32', callback_data: 'item_s' }],
    ]);

    const link = toTelegram(1, {
      type: 'cta_url',
      body: 'Our sizes',
      buttonText: 'Open guide',
      url: 'https://shop.example/sizes',
    });
    expect(link.body.reply_markup.inline_keyboard).toEqual([
      [{ text: 'Open guide', url: 'https://shop.example/sizes' }],
    ]);
  });

  it('asks for a location with a share-location keyboard', () => {
    const call = toTelegram(1, { type: 'location_request', body: 'Where should we deliver?' });
    expect(call.body.reply_markup.keyboard[0][0]).toEqual({
      text: 'Share my location',
      request_location: true,
    });
  });

  it('sends media by URL, or marks an uploaded file for multipart', () => {
    expect(
      toTelegram(1, { type: 'media', mediaType: 'image', url: 'https://cdn.example/a.png', caption: 'Hi' }),
    ).toEqual({
      method: 'sendPhoto',
      body: { chat_id: 1, photo: 'https://cdn.example/a.png', caption: 'Hi' },
    });
    const upload = toTelegram(1, { type: 'media', mediaType: 'document', mediaKey: 'tenants/t/bots/x.pdf' });
    expect(upload).toMatchObject({ method: 'sendDocument', upload: { field: 'document' } });
  });

  it('says plainly that templates are WhatsApp-only', () => {
    expect(() => toTelegram(1, { type: 'template', template: 'hello' })).toThrow(/WhatsApp/);
  });
});

describe('an update as an inbound message', () => {
  const from = { id: 99, first_name: 'Asha', last_name: 'Rao' };

  it('reads a private text message', () => {
    expect(
      parseUpdate({ update_id: 5, message: { chat: { id: 99, type: 'private' }, from, text: 'Hello' } }),
    ).toEqual({
      updateId: 5,
      chatId: '99',
      name: 'Asha Rao',
      text: 'Hello',
      type: 'text',
    });
  });

  it('reads a button tap as the button’s id', () => {
    const parsed = parseUpdate({
      update_id: 6,
      callback_query: { id: 'cq1', from, data: 'btn_track', message: { chat: { id: 99, type: 'private' } } },
    });
    expect(parsed).toMatchObject({
      chatId: '99',
      replyId: 'btn_track',
      type: 'interactive',
      callbackQueryId: 'cq1',
    });
  });

  it('reads a shared location, and media as not-text', () => {
    expect(
      parseUpdate({
        update_id: 7,
        message: { chat: { id: 99, type: 'private' }, from, location: { latitude: 19.07, longitude: 72.87 } },
      }),
    ).toMatchObject({ type: 'location', location: { latitude: 19.07, longitude: 72.87 }, text: '' });
    expect(
      parseUpdate({ update_id: 8, message: { chat: { id: 99, type: 'private' }, from, voice: {} } }),
    ).toMatchObject({
      type: 'audio',
      text: '',
    });
  });

  it('ignores groups and channels, so a bot in a group does not answer every line', () => {
    expect(
      parseUpdate({ update_id: 9, message: { chat: { id: -100, type: 'group' }, from, text: 'hi' } }),
    ).toBeNull();
    expect(parseUpdate({ update_id: 10, edited_message: { chat: { id: 99, type: 'private' } } })).toBeNull();
  });
});
