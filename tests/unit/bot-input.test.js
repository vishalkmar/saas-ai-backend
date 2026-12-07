import { describe, expect, it } from 'vitest';
import { checkAdvancedNode, formAnswer, validLocation, validateInput } from '../../src/lib/bot-input.js';
import { checkPublishable, checkStructure } from '../../src/lib/bot-flow.js';
import { validateMedia, ownedMediaKey } from '../../src/services/bot-assets.service.js';

describe('advanced bot input contracts', () => {
  it.each([
    { latitude: '', longitude: '' },
    { latitude: 91, longitude: 0 },
    { latitude: null, longitude: 10 },
    { latitude: 0, longitude: -181 },
  ])('rejects invalid coordinates %j', (point) => expect(validLocation(point)).toBeFalsy());
  it('accepts zero coordinates and real calendar dates only', () => {
    expect(validLocation({ latitude: 0, longitude: 0 })).toBe(true);
    expect(validateInput('date', { text: '2024-02-29' })).toBe(true);
    expect(validateInput('date', { text: '2026-02-29' })).toBe(false);
  });
  it('enforces text bounds, numeric bounds and selected media kinds', () => {
    expect(validateInput('text', { text: 'ab' }, { minLength: 3 })).toBe(false);
    expect(validateInput('number', { text: '1,200' }, { min: 10, max: 1500 })).toBe(true);
    expect(validateInput('number', { text: '1501' }, { max: 1500 })).toBe(false);
    expect(validateInput('media', { media: { kind: 'audio' } }, { mediaTypes: ['image'] })).toBe(false);
  });
  it('collects typed form values, optional skips and choices by id', () => {
    expect(formAnswer({ type: 'number' }, { text: '15' })).toEqual({ valid: true, value: 15 });
    expect(formAnswer({ type: 'email', required: false }, { text: '/skip' })).toEqual({
      valid: true,
      value: null,
    });
    expect(formAnswer({ type: 'email', required: true }, { text: '/skip' })).toEqual({ valid: false });
    expect(formAnswer({ type: 'select', options: ['Sales', 'Help'] }, { replyId: 'form_option_1' })).toEqual({
      valid: true,
      value: 'Help',
    });
  });
  it('rejects dangerous links, duplicate form keys and runtime state variable names', () => {
    expect(checkAdvancedNode('send_cta_url', { url: 'javascript:alert(1)' })).not.toEqual([]);
    expect(checkAdvancedNode('ask_text', { variable: '__bot', attempts: 0 })).toHaveLength(2);
    expect(
      checkAdvancedNode('send_form', {
        body: 'Fill it',
        buttonText: 'Fill',
        variable: 'form',
        fields: [
          { key: 'email', label: 'Email', type: 'email' },
          { key: 'email', label: 'Again', type: 'email' },
        ],
      }).join(' '),
    ).toMatch(/unique/);
  });
  it('reports malformed drafts without crashing and validates fallback connections', () => {
    const nodes = [
      { id: 'start', type: 'start', data: {} },
      { id: 'q', type: 'ask_button', data: { buttons: [null] } },
    ];
    expect(checkStructure({ nodes, edges: [] }).join(' ')).toMatch(/objects/);
    nodes[1] = {
      id: 'q',
      type: 'ask_text',
      data: { question: 'Email?', invalidAction: 'fallback', attempts: 2 },
    };
    expect(
      checkPublishable({ nodes, edges: [{ source: 'start', target: 'q' }] })
        .map((e) => e.message)
        .join(' '),
    ).toMatch(/connect the fallback/);
  });
  it('checks file signatures, sizes and tenant ownership', () => {
    expect(() => validateMedia(Buffer.from('fake'), 'image/png')).toThrow(/content/);
    expect(() => validateMedia(Buffer.alloc(6 * 1024 * 1024), 'image/png')).toThrow(/limit/);
    expect(validateMedia(Buffer.from('%PDF-1.7\n'), 'application/pdf').kind).toBe('document');
    expect(ownedMediaKey('tenant-a', 'bot-media/tenant-b/12345678-1234-1234-1234-123456789abc.pdf')).toBe(
      false,
    );
    expect(ownedMediaKey('tenant-a', 'bot-media/tenant-a/../12345678-1234-1234-1234-123456789abc.pdf')).toBe(
      false,
    );
  });
});
