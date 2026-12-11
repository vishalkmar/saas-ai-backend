import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  checkPublishable,
  checkStructure,
  emptyFlow,
  evaluateCondition,
  handlesOf,
  interpolate,
  matchTrigger,
  validateAnswer,
} from '../../src/lib/bot-flow.js';

/**
 * Phase 38 — the bot flow rules that need no database.
 */

const flowWith = (nodes, edges = []) => ({ nodes: [...emptyFlow().nodes, ...nodes], edges });

describe('checkStructure', () => {
  it('accepts the empty flow a new bot starts with', () => {
    expect(checkStructure(emptyFlow())).toEqual([]);
  });

  it('refuses edges to nowhere, a second start, and an outlet a step does not have', () => {
    const problems = checkStructure(
      flowWith(
        [
          { id: 's2', type: 'start', position: { x: 0, y: 0 } },
          { id: 't', type: 'send_text', position: { x: 0, y: 0 } },
        ],
        [
          { source: 'start', sourceHandle: 'next', target: 'ghost' },
          { source: 't', sourceHandle: 'success', target: 'start' },
        ],
      ),
    );
    expect(problems.join(' ')).toMatch(/exactly one start/);
    expect(problems.join(' ')).toMatch(/does not exist/);
    expect(problems.join(' ')).toMatch(/outlet it does not have/);
    expect(problems.join(' ')).toMatch(/into the start/);
  });

  it('lets one outlet lead to several steps, but not to the same step twice', () => {
    const nodes = [
      { id: 'a', type: 'send_text', position: { x: 0, y: 0 } },
      { id: 'b', type: 'send_text', position: { x: 0, y: 0 } },
    ];
    const fanOut = [
      { source: 'start', sourceHandle: 'next', target: 'a' },
      { source: 'start', sourceHandle: 'next', target: 'b' },
    ];
    expect(checkStructure(flowWith(nodes, fanOut))).toEqual([]);

    const doubled = [...fanOut, { source: 'start', sourceHandle: 'next', target: 'a' }];
    expect(checkStructure(flowWith(nodes, doubled)).join(' ')).toMatch(/same step twice/);
  });

  it('gives every send step an On Failure outlet', () => {
    for (const type of ['send_text', 'send_media', 'send_template', 'send_cta_url', 'send_location']) {
      expect(handlesOf({ type })).toEqual(['next', 'failure']);
    }
  });

  it('gives a button question one outlet per button plus a fallback', () => {
    expect(handlesOf({ type: 'ask_button', data: { buttons: [{ id: 'y' }, { id: 'n' }] } })).toEqual([
      'btn:y',
      'btn:n',
      'fallback',
      'next',
      'timeout',
    ]);
  });
});

describe('checkPublishable', () => {
  it('names every unfinished step', () => {
    const problems = checkPublishable(
      flowWith(
        [
          { id: 'a', type: 'send_text', position: { x: 0, y: 0 }, data: {} },
          {
            id: 'b',
            type: 'ask_button',
            position: { x: 0, y: 0 },
            data: {
              body: 'Pick',
              buttons: [
                { id: '1', title: 'x'.repeat(21) },
                { id: '2', title: 'a' },
                { id: '3', title: 'b' },
                { id: '4', title: 'c' },
              ],
            },
          },
          { id: 'c', type: 'api_call', position: { x: 0, y: 0 }, data: { method: 'GET', url: '' } },
        ],
        [{ source: 'start', sourceHandle: 'next', target: 'a' }],
      ),
    );
    const text = problems.map((problem) => problem.message).join(' | ');
    expect(text).toMatch(/write the message/);
    expect(text).toMatch(/at most 3 buttons/);
    expect(text).toMatch(/at most 20 characters/);
    expect(text).toMatch(/add the URL/);
    expect(problems.find((problem) => problem.nodeId === 'c')).toBeTruthy();
  });

  it('wants the start point connected', () => {
    expect(checkPublishable(emptyFlow())[0].message).toMatch(/Connect the start point/);
  });
});

describe('matchTrigger', () => {
  const bot = { triggers: ['Hello! Can I get more info on this Oman trip?'], matchMode: 'exact' };

  it('ignores case, spacing and trailing punctuation', () => {
    expect(matchTrigger(bot, '  hello!   can i get more info on this OMAN trip ')).toBeGreaterThan(0);
  });

  it('does not match a longer message in exact mode, does in contains mode', () => {
    const message = 'Hi team. Hello! Can I get more info on this Oman trip? Thanks';
    expect(matchTrigger(bot, message)).toBe(0);
    expect(matchTrigger({ triggers: ['oman trip'], matchMode: 'contains' }, message)).toBe(
      'oman trip'.length,
    );
    expect(matchTrigger({ triggers: ['bali trip'], matchMode: 'contains' }, message)).toBe(0);
  });
});

describe('interpolate', () => {
  it('fills variables and blanks unknown ones rather than sending braces', () => {
    expect(interpolate('Hi {{contact.name}}, {{missing}}!', { contact: { name: 'Ankita' } })).toBe(
      'Hi Ankita, !',
    );
  });

  it('does not walk into prototypes', () => {
    expect(interpolate('{{constructor.name}}', {})).toBe('');
  });
});

describe('evaluateCondition', () => {
  const scope = { adults: '4', month: 'June', email: '' };

  it('combines rules with all/any', () => {
    const rules = [
      { variable: 'adults', operator: 'greater_than', value: '3' },
      { variable: 'month', operator: 'equals', value: 'june' },
    ];
    expect(evaluateCondition({ rules, match: 'all' }, scope)).toBe(true);
    expect(
      evaluateCondition(
        { rules: [...rules, { variable: 'email', operator: 'is_set' }], match: 'all' },
        scope,
      ),
    ).toBe(false);
    expect(
      evaluateCondition(
        { rules: [...rules, { variable: 'email', operator: 'is_set' }], match: 'any' },
        scope,
      ),
    ).toBe(true);
  });

  it('treats a broken pattern as no match, not a crash', () => {
    expect(
      evaluateCondition({ rules: [{ variable: 'month', operator: 'matches', value: '(' }] }, scope),
    ).toBe(false);
  });
});

describe('validateAnswer', () => {
  it('checks the formats an Ask Text step can require', () => {
    expect(validateAnswer('email', 'a@b.co')).toBe(true);
    expect(validateAnswer('email', 'nope')).toBe(false);
    expect(validateAnswer('number', '1,200')).toBe(true);
    expect(validateAnswer('phone', '+91 97176 47225')).toBe(true);
    expect(validateAnswer(undefined, '   ')).toBe(false);
  });
});

// =============================================================================

describe('executeApiCall', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.resetModules();
    vi.doUnmock('../../src/lib/url-guard.js');
  });

  async function load({ allow = true, stalledDns = false } = {}) {
    vi.doMock('../../src/lib/url-guard.js', async (importOriginal) => ({
      ...(await importOriginal()),
      assertPublicUrl: vi.fn(async (value) => {
        if (stalledDns) return new Promise(() => {});
        if (!allow || String(value).includes('169.254')) throw new Error('That address is not allowed.');
        return new URL(value);
      }),
    }));
    return import('../../src/lib/bot-http.js');
  }

  it('fills the URL, query and JSON body, and maps the response', async () => {
    const { executeApiCall, mapResponse } = await load();
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ data: { price: 35999 } }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    );

    const result = await executeApiCall(
      {
        method: 'POST',
        url: 'https://api.example.com/trips/{{trip}}',
        headers: [{ key: 'content-type', value: 'application/json' }],
        params: [{ key: 'adults', value: '{{adults}}' }],
        body: '{"name":"{{name}}"}',
      },
      // A value that tries to break out of its string.
      { trip: 'oman', adults: 4, name: 'Ann", "admin": true, "x": "' },
    );

    const [url, init] = fetchMock.mock.calls[0];
    expect(String(url)).toBe('https://api.example.com/trips/oman?adults=4');
    expect(JSON.parse(init.body)).toEqual({ name: 'Ann", "admin": true, "x": "' });
    expect(result).toMatchObject({ ok: true, status: 200 });
    expect(
      mapResponse(result, [
        { path: 'data.price', variable: 'price' },
        { path: 'status', variable: 'code' },
      ]),
    ).toEqual({
      price: 35999,
      code: 200,
    });
  });

  it('refuses a private address and reports it as a failure, not a crash', async () => {
    const { executeApiCall } = await load();
    const fetchMock = vi.spyOn(globalThis, 'fetch');

    const result = await executeApiCall(
      { method: 'GET', url: 'http://169.254.169.254/latest/meta-data' },
      {},
    );
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/not allowed/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('blocks a redirect into another origin before forwarding a request', async () => {
    const { executeApiCall } = await load();
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(
        new Response(null, { status: 302, headers: { location: 'http://169.254.169.254/' } }),
      );

    const result = await executeApiCall({ method: 'GET', url: 'https://api.example.com/go' }, {});
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/Cross-origin redirects are refused/);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('honours cancellation while DNS preflight is still waiting', async () => {
    const { executeApiCall } = await load({ stalledDns: true });
    const fetchMock = vi.spyOn(globalThis, 'fetch');
    const result = await executeApiCall(
      { method: 'GET', url: 'https://api.example.com/users' },
      {},
      { signal: AbortSignal.timeout(100) },
    );
    expect(result).toMatchObject({ ok: false, error: expect.stringContaining('deadline expired') });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('hides credentials in the logged URL', async () => {
    const { executeApiCall } = await load();
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('ok', { status: 500 }));

    const result = await executeApiCall(
      { method: 'GET', url: 'https://api.example.com/x?api_key=secret123&q=1' },
      {},
    );
    expect(result).toMatchObject({ ok: false, status: 500 });
    expect(result.request.url).not.toContain('secret123');
    expect(result.request.url).toContain('q=1');
  });
});
