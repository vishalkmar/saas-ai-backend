import { describe, expect, it } from 'vitest';

import { buildRequest, checkLiveApi, parsePlan, summarizeResponse } from '../../src/lib/live-api.js';

/** Live API helpers (2026-11-18): the model picks by name, never by URL. */

const api = {
  name: 'Stock',
  description: 'Stock left for a product, by SKU.',
  url: 'https://shop.example/stock/{{sku}}',
  params: [
    { name: 'sku', required: true },
    { name: 'city', required: false },
  ],
};

describe('choosing an API', () => {
  it('accepts a known API and keeps only declared parameters', () => {
    const plan = parsePlan(
      'Sure! {"api": "stock", "params": {"sku": "TS-42", "city": "Pune", "url": "http://evil"}}',
      [api],
    );
    expect(plan).toEqual({ api, params: { sku: 'TS-42', city: 'Pune' } });
  });

  it('turns a missing required value into a question, and anything unknown into no API', () => {
    expect(parsePlan('{"api": "Stock", "params": {}}', [api])).toMatchObject({ missing: { name: 'sku' } });
    expect(parsePlan('{"api": "Stock", "missing": "sku"}', [api])).toMatchObject({
      missing: { name: 'sku' },
    });
    expect(parsePlan('{"api": "Payments", "params": {}}', [api])).toBeNull();
    expect(parsePlan('{"api": null}', [api])).toBeNull();
    expect(parsePlan('not json at all', [api])).toBeNull();
    expect(parsePlan('<think>{"api":"Stock"}</think>{"api": null}', [api])).toBeNull();
  });
});

describe('building the request', () => {
  it('encodes values into the path and sends the rest as a query', () => {
    expect(buildRequest(api, { sku: 'a/b c', city: 'Navi Mumbai' })).toEqual({
      url: 'https://shop.example/stock/a%2Fb%20c',
      query: [{ key: 'city', value: 'Navi Mumbai' }],
      given: { sku: 'a/b c', city: 'Navi Mumbai' },
    });
    expect(() => buildRequest(api, {})).toThrow(/"sku" parameter is needed/);
  });

  it('reads only the chosen part of a response, trimmed', () => {
    expect(summarizeResponse({ data: { left: 3 }, secret: 1 }, 'data')).toBe('{\n "left": 3\n}');
    expect(summarizeResponse('x'.repeat(7000)).length).toBe(6001);
  });
});

describe('checking the settings', () => {
  it('wants https, declared placeholders, and no credentials in the URL', () => {
    expect(checkLiveApi(api)).toEqual([]);
    expect(checkLiveApi({ ...api, url: 'http://shop.example/x' })[0]).toMatch(/https/);
    expect(checkLiveApi({ ...api, url: 'http://shop.example/x' }, { allowHttp: true })).toEqual([]);
    expect(checkLiveApi({ ...api, url: 'https://u:p@shop.example/{{sku}}' })[0]).toMatch(/header/);
    expect(checkLiveApi({ ...api, url: 'https://shop.example/{{id}}' })[0]).toMatch(/\{\{id\}\}/);
  });
});
