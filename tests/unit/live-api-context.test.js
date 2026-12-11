import { describe, expect, it } from 'vitest';
import { prepareLiveContext, redactLiveData } from '../../src/lib/live-api-context.js';
import {
  buildRequest,
  checkLiveApi,
  collectionPlan,
  groundPlan,
  parsePlan,
  LIVE_LIMITS,
} from '../../src/lib/live-api.js';

const users = Array.from({ length: 100 }, (_, i) => ({
  id: i + 1,
  name: i === 99 ? 'Clementina DuBuque' : `Person ${i + 1}`,
  email: i === 99 ? 'clementina@example.test' : `person${i + 1}@example.test`,
  company: { name: `Company ${i + 1}` },
  biography: 'Some public profile information. '.repeat(5),
}));
const collection = { name: 'User directory', url: 'https://example.test/users', params: [] };
const lookup = {
  name: 'Orders',
  url: 'https://example.test/orders/{{order_id}}',
  params: [
    { name: 'order_id', required: true },
    { name: 'city', required: false },
  ],
};

describe('bounded live evidence', () => {
  it('finds a named record at the end of a large response before limiting context', () => {
    const result = prepareLiveContext(users, null, { question: 'Tell me about Clementina DuBuque' });
    const data = JSON.parse(result.text);
    expect(data.records[0]).toMatchObject({ id: 100, name: 'Clementina DuBuque' });
    expect(result).toMatchObject({ ok: true, recordsReceived: 100, partial: true });
    expect(result.text.length).toBeLessThanOrEqual(LIVE_LIMITS.responseChars);
    expect(data.recordsIncluded).toBe(data.records.length);
    expect(data.note).toContain('not all records on the server');
  });

  it('retains all ten ordinary user records and resolves a follow-up against conversation context', () => {
    const short = users.slice(0, 10).map(({ biography: _biography, ...rest }) => rest);
    expect(prepareLiveContext(short)).toMatchObject({
      recordsReceived: 10,
      recordsIncluded: 10,
      partial: false,
    });
    const result = prepareLiveContext({ data: { items: users } }, null, {
      question: 'What is her email?',
      history: [{ role: 'USER', content: 'Clementina DuBuque' }],
    });
    expect(JSON.parse(result.text).records[0].email).toBe('clementina@example.test');
  });

  it('preserves a single object with an array field rather than losing the user profile', () => {
    const person = { name: 'Clementina', roles: ['reader'], company: { name: 'Acme' } };
    expect(JSON.parse(prepareLiveContext(person).text)).toEqual(person);
  });

  it('distinguishes a missing response path, a null value, and an empty collection', () => {
    expect(prepareLiveContext({ data: null }, 'missing')).toMatchObject({
      ok: false,
      reason: 'response_path_missing',
    });
    expect(prepareLiveContext({ data: null }, 'data')).toMatchObject({ ok: true, empty: true });
    expect(JSON.parse(prepareLiveContext({ results: [] }).text)).toMatchObject({
      records: [],
      recordsReceived: 0,
      partial: false,
    });
    expect(prepareLiveContext({ data: false }, 'data').text).toBe('false');
  });

  it('removes credentials recursively without removing ordinary customer evidence or mutating input', () => {
    const original = {
      name: 'Clementina',
      nested: [{ passwordHash: 'hash', accessToken: 'abc', email: 'c@example.test' }],
      note: 'echo sk_test_123456',
    };
    const result = redactLiveData(original, ['sk_test_123456']);
    expect(JSON.stringify(result)).not.toContain('sk_test_123456');
    expect(result.nested[0]).toEqual({
      passwordHash: '[redacted]',
      accessToken: '[redacted]',
      email: 'c@example.test',
    });
    expect(original.nested[0].accessToken).toBe('abc');
  });

  it.each([
    ['large object', { name: 'Clementina', bio: 'x'.repeat(50000) }],
    ['escaped text', '\u0000'.repeat(10000)],
    [
      'large record',
      [
        {
          name: 'Clementina',
          ...Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`field${i}`, 'x'.repeat(500)])),
        },
      ],
    ],
  ])('keeps %s within the evidence budget and marks partial output', (_name, body) => {
    const result = prepareLiveContext(body);
    expect(result.text.length).toBeLessThanOrEqual(LIVE_LIMITS.responseChars);
    expect(() => JSON.parse(result.text)).not.toThrow();
    expect(result.partial).toBe(true);
    if (Array.isArray(body)) expect(JSON.parse(result.text).records[0].name).toBe('Clementina');
  });
});

describe('safe API selection and parameter grounding', () => {
  it('falls back only to a uniquely matching collection without required values', () => {
    expect(collectionPlan([collection, lookup], 'Tell me something about users')).toEqual({
      api: collection,
      params: {},
    });
    expect(collectionPlan([collection, { ...collection, name: 'Other users' }], 'users')).toBeNull();
    expect(collectionPlan([lookup], 'orders')).toBeNull();
    expect(collectionPlan([collection], 'weather')).toBeNull();
  });

  it('rejects invented identifiers, substrings, and assistant-supplied identifiers', () => {
    const plan = { api: lookup, params: { order_id: 'A100' } };
    for (const history of [[], [{ role: 'ASSISTANT', content: 'Try A100' }]]) {
      expect(groundPlan(plan, 'Where is my order?', history)).toMatchObject({
        missing: { name: 'order_id' },
      });
    }
    expect(groundPlan(plan, 'Where is XA1000?')).toMatchObject({ missing: { name: 'order_id' } });
    expect(groundPlan(plan, 'When will it arrive?', [{ role: 'USER', content: 'My order is A100' }])).toEqual(
      plan,
    );
  });

  it('drops an invented optional filter and does not require undeclared or optional parameters', () => {
    expect(groundPlan({ api: lookup, params: { order_id: 'A100', city: 'Pune' } }, 'Order A100')).toEqual({
      api: lookup,
      params: { order_id: 'A100' },
    });
    expect(parsePlan('{"api":"User directory","missing":"id"}', [collection])).toBeNull();
    expect(parsePlan('{"api":"Orders","missing":"city"}', [lookup])).toBeNull();
  });

  it('requires values for URL placeholders even if marked optional', () => {
    const api = { ...lookup, params: [{ name: 'order_id', required: false }] };
    expect(parsePlan('{"api":"Orders","params":{}}', [api])).toMatchObject({ missing: { name: 'order_id' } });
    expect(() => buildRequest(api)).toThrow(/needed/);
  });

  it.each(['.', '..', '%2e', '.%2E', '%2e%2e'])('blocks path navigation %s', (value) => {
    expect(() => buildRequest(lookup, { order_id: value })).toThrow(/path step/);
  });

  it('rejects oversized values and hostname placeholders while encoding route delimiters', () => {
    expect(() => buildRequest(lookup, { order_id: 'x'.repeat(201) })).toThrow(/too long/);
    expect(
      checkLiveApi({
        ...lookup,
        description: 'Looks up an order.',
        url: 'https://{{order_id}}.example.test/orders',
      }),
    ).toContain('Placeholders may appear only in the path or query, never in the hostname.');
    expect(buildRequest(lookup, { order_id: '../admin?all=true#secret' }).url).toBe(
      'https://example.test/orders/..%2Fadmin%3Fall%3Dtrue%23secret',
    );
  });
});
