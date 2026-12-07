import { afterEach, describe, expect, it, vi } from 'vitest';
import { sendMessage, uploadBotMedia } from '../../src/services/whatsapp.service.js';
import { searchBotLocations } from '../../src/services/bot-assets.service.js';

const credentials = { phoneNumberId: 'phone-1', accessToken: 'test-token' };
afterEach(() => vi.unstubAllGlobals());
const transport = () => {
  const fetch = vi
    .fn()
    .mockResolvedValue(
      new Response(JSON.stringify({ messages: [{ id: 'sent' }] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );
  vi.stubGlobal('fetch', fetch);
  return fetch;
};

describe('bot transport payloads', () => {
  it('sends media headers and keeps button ids stable', async () => {
    const fetch = transport();
    await sendMessage({
      credentials,
      to: 'customer',
      message: {
        type: 'buttons',
        body: 'Choose',
        headerType: 'image',
        headerUrl: 'https://example.com/photo.png',
        buttons: [{ id: 'yes', title: 'Yes' }],
      },
    });
    const body = JSON.parse(fetch.mock.calls[0][1].body);
    expect(body.interactive.header).toEqual({
      type: 'image',
      image: { link: 'https://example.com/photo.png' },
    });
    expect(body.interactive.action.buttons[0].reply.id).toBe('yes');
  });
  it('sends multiple list sections with descriptions', async () => {
    const fetch = transport();
    await sendMessage({
      credentials,
      to: 'customer',
      message: {
        type: 'list',
        body: 'Choose',
        buttonText: 'Options',
        items: [
          { id: 'a', title: 'Sales', section: 'Enquiries', description: 'Talk to sales' },
          { id: 'b', title: 'Billing', section: 'Support' },
          { id: 'c', title: 'Technical', section: 'Support' },
        ],
      },
    });
    const sections = JSON.parse(fetch.mock.calls[0][1].body).interactive.action.sections;
    expect(sections.map((section) => section.title)).toEqual(['Enquiries', 'Support']);
    expect(sections[1].rows.map((row) => row.id)).toEqual(['b', 'c']);
    expect(sections[0].rows[0].description).toBe('Talk to sales');
  });
  it('uploads binary media and sends its fresh Meta id', async () => {
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ id: 'fresh-media' })))
      .mockResolvedValueOnce(new Response(JSON.stringify({ messages: [{ id: 'sent' }] })));
    vi.stubGlobal('fetch', fetch);
    const id = await uploadBotMedia({
      credentials,
      bytes: Buffer.from('%PDF-1.7'),
      mimeType: 'application/pdf',
      filename: 'file.pdf',
    });
    expect(fetch.mock.calls[0][1].body.get('file').type).toBe('application/pdf');
    expect(fetch.mock.calls[0][1].body.get('messaging_product')).toBe('whatsapp');
    await sendMessage({
      credentials,
      to: 'customer',
      message: { type: 'media', mediaType: 'document', mediaId: id, filename: 'file.pdf' },
    });
    expect(JSON.parse(fetch.mock.calls[1][1].body).document).toEqual({
      id: 'fresh-media',
      filename: 'file.pdf',
    });
  });
  it('maps geocoder coordinates correctly, caches results and reports service failures', async () => {
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            features: [
              {
                properties: { name: 'Avadi', city: 'Chennai', country: 'India' },
                geometry: { coordinates: [80.1, 13.1] },
              },
            ],
          }),
        ),
      )
      .mockRejectedValueOnce(new Error('offline'));
    vi.stubGlobal('fetch', fetch);
    const places = await searchBotLocations('Avadi transport test');
    expect(places[0]).toMatchObject({ latitude: 13.1, longitude: 80.1, name: 'Avadi' });
    await searchBotLocations('Avadi transport test');
    expect(fetch).toHaveBeenCalledTimes(1);
    await expect(searchBotLocations('Another test location')).rejects.toMatchObject({ status: 502 });
  });
});
