import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { AgentClient, AgentError, parseEventStream } from '../src/index.js';

/**
 * The Node SDK (modules 26.02, 26.09).
 *
 * Run with `node --test`, against a stub `fetch` rather than a live server:
 * these are about the SDK's own behaviour — headers, retries, error mapping,
 * stream parsing — and a test that needed a running platform would be a test
 * nobody runs.
 *
 * The contract itself is proven server-side, in
 * `tests/integration/public-api.test.js`.
 */

/** A `fetch` that answers from a script and records what it was asked. */
function stubFetch(script) {
  const calls = [];

  const fetch = async (url, init) => {
    calls.push({ url, init });
    const next = script.shift();
    if (!next) throw new Error('the stub ran out of responses');
    if (next instanceof Error) throw next;

    return {
      ok: next.status >= 200 && next.status < 300,
      status: next.status,
      headers: new Map(Object.entries(next.headers ?? {})),
      json: async () => next.body,
      body: next.stream,
    };
  };

  fetch.calls = calls;
  return fetch;
}

const ok = (data) => ({ status: 200, body: { data } });

const failure = (status, code, message) => ({
  status,
  body: { error: { code, message, details: null, requestId: 'req-1' } },
});

function client(script, options = {}) {
  const fetch = stubFetch(script);
  return {
    client: new AgentClient({
      apiKey: 'sk_live_test_key_1234567890',
      baseUrl: 'https://api.test/v1',
      fetch,
      maxRetries: 0,
      ...options,
    }),
    fetch,
  };
}

// =============================================================================

describe('construction', () => {
  it('refuses to be built without a key', () => {
    assert.throws(() => new AgentClient({}), /API key is required/);
  });

  it('does not care about a trailing slash on the base URL', async () => {
    const { client: c, fetch } = client([ok({ key: {}, tenant: {} })], {
      baseUrl: 'https://api.test/v1/',
    });

    await c.me();

    assert.equal(fetch.calls[0].url, 'https://api.test/v1/me');
  });
});

describe('requests', () => {
  it('sends the key as a bearer token and identifies itself', async () => {
    const { client: c, fetch } = client([ok({ key: {}, tenant: {} })]);

    await c.me();

    const { headers } = fetch.calls[0].init;
    assert.equal(headers.Authorization, 'Bearer sk_live_test_key_1234567890');
    assert.match(headers['User-Agent'], /^nexatechinnovationagent-node\//);
  });

  it('unwraps the data envelope so callers never see it', async () => {
    const { client: c } = client([ok({ answer: 'Yes.', answered: true })]);

    const result = await c.ask('Do you deliver on Sundays?');

    assert.equal(result.answer, 'Yes.');
    assert.equal(result.data, undefined);
  });

  it('accepts a question as a string or as an object', async () => {
    const { client: c, fetch } = client([ok({}), ok({})]);

    await c.ask('Plain question', { agentId: 'agent-1' });
    await c.ask({ question: 'Object question', externalId: 'ticket-9' });

    assert.deepEqual(JSON.parse(fetch.calls[0].init.body), {
      question: 'Plain question',
      agentId: 'agent-1',
    });
    assert.deepEqual(JSON.parse(fetch.calls[1].init.body), {
      question: 'Object question',
      externalId: 'ticket-9',
    });
  });

  it('puts list filters in the query string, and drops the empty ones', async () => {
    const { client: c, fetch } = client([ok([])]);

    await c.conversations({ limit: 10, agentId: undefined });

    assert.equal(fetch.calls[0].url, 'https://api.test/v1/conversations?limit=10');
  });

  it('escapes an id rather than pasting it into a path', async () => {
    const { client: c, fetch } = client([ok({})]);

    await c.conversation('../../admin/tenants');

    assert.ok(!fetch.calls[0].url.includes('admin/tenants'));
  });
});

describe('errors', () => {
  it('throws with the platform’s own code, not just a status', async () => {
    const { client: c } = client([failure(403, 'FORBIDDEN', 'This API key does not have the "read" scope.')]);

    await assert.rejects(
      () => c.conversations(),
      (error) => {
        assert.ok(error instanceof AgentError);
        assert.equal(error.code, 'FORBIDDEN');
        assert.equal(error.status, 403);
        // Quoting this turns "it sometimes fails" into something lookupable.
        assert.equal(error.requestId, 'req-1');
        return true;
      },
    );
  });

  it('marks a rate limit and a server error as retryable, and a 400 as not', async () => {
    const cases = [
      [429, true],
      [503, true],
      [422, false],
      [403, false],
    ];

    for (const [status, expected] of cases) {
      const { client: c } = client([failure(status, 'X', 'x')]);
      await c.me().catch((error) => assert.equal(error.retryable, expected, `status ${status}`));
    }
  });

  it('survives an error body that is not JSON', async () => {
    // A proxy returning an HTML error page must not crash the SDK on its way
    // to reporting the real problem.
    const fetch = async () => ({
      ok: false,
      status: 502,
      headers: new Map(),
      json: async () => {
        throw new SyntaxError('Unexpected token <');
      },
    });

    const c = new AgentClient({ apiKey: 'k'.repeat(24), fetch, maxRetries: 0 });

    await assert.rejects(() => c.me(), /status 502/);
  });

  it('does not swallow a refusal', async () => {
    /*
     * The important one. `answered: false` is the agent declining to guess —
     * the product working. Throwing here would teach every integration to
     * catch and ignore exactly the thing it should be reading.
     */
    const { client: c } = client([
      ok({ answer: 'I could not find that.', answered: false, reason: 'no_context' }),
    ]);

    const result = await c.ask('Something unknowable');

    assert.equal(result.answered, false);
    assert.equal(result.reason, 'no_context');
  });
});

describe('retries', () => {
  it('retries a 429 and then succeeds', async () => {
    const { client: c, fetch } = client(
      [{ ...failure(429, 'RATE_LIMITED', 'Slow down.'), headers: { 'retry-after': '0' } }, ok({ answer: 'Done.' })],
      { maxRetries: 2 },
    );

    const result = await c.ask('Hello?');

    assert.equal(result.answer, 'Done.');
    assert.equal(fetch.calls.length, 2);
  });

  it('gives up after the configured number of attempts', async () => {
    const script = Array.from({ length: 4 }, () => ({
      ...failure(503, 'UPSTREAM', 'Down.'),
      headers: { 'retry-after': '0' },
    }));
    const { client: c, fetch } = client(script, { maxRetries: 2 });

    await assert.rejects(() => c.me());

    // The first attempt plus two retries. Not four.
    assert.equal(fetch.calls.length, 3);
  });

  it('never retries a network failure', async () => {
    /*
     * The request may have arrived. Asking again could mean a second answer and
     * a second charge for one question, which is worse than surfacing the
     * error and letting the caller decide.
     */
    const { client: c, fetch } = client([new TypeError('fetch failed'), ok({})], { maxRetries: 3 });

    await assert.rejects(() => c.ask('Hello?'), /fetch failed/);
    assert.equal(fetch.calls.length, 1);
  });

  it('does not retry when told not to', async () => {
    const { client: c, fetch } = client([failure(500, 'X', 'x'), ok({})], { maxRetries: 0 });

    await assert.rejects(() => c.me());
    assert.equal(fetch.calls.length, 1);
  });
});

describe('streaming', () => {
  const encode = (text) => new TextEncoder().encode(text);

  async function* chunks(...parts) {
    for (const part of parts) yield encode(part);
  }

  it('yields one object per event', async () => {
    const events = [];

    for await (const event of parseEventStream(
      chunks(
        'event: conversation\ndata: {"conversationId":"c1"}\n\n',
        'event: delta\ndata: {"text":"Hello"}\n\n',
        'event: done\ndata: {"answered":true}\n\n',
      ),
    )) {
      events.push(event);
    }

    assert.deepEqual(events, [
      { type: 'conversation', conversationId: 'c1' },
      { type: 'delta', text: 'Hello' },
      { type: 'done', answered: true },
    ]);
  });

  it('handles an event split across two chunks', async () => {
    // The subtle part of SSE, and the reason this is written out rather than
    // trusted to a transitive dependency.
    const events = [];

    for await (const event of parseEventStream(
      chunks('event: delta\ndata: {"te', 'xt":"split"}\n\n'),
    )) {
      events.push(event);
    }

    assert.deepEqual(events, [{ type: 'delta', text: 'split' }]);
  });

  it('ignores keep-alive comments', async () => {
    const events = [];

    for await (const event of parseEventStream(chunks(': keep-alive\n\n', 'event: delta\ndata: {"text":"x"}\n\n'))) {
      events.push(event);
    }

    assert.equal(events.length, 1);
  });

  it('yields a final event that arrived without its blank line', async () => {
    const events = [];

    for await (const event of parseEventStream(chunks('event: done\ndata: {"answered":true}'))) {
      events.push(event);
    }

    assert.deepEqual(events, [{ type: 'done', answered: true }]);
  });

  it('raises a mid-stream error rather than yielding it', async () => {
    /*
     * By the time the platform knows, the 200 has already been sent — so the
     * failure arrives as an event. Raising it here gives the caller one error
     * path instead of two.
     */
    const { client: c } = client([
      {
        status: 200,
        stream: chunks(
          'event: delta\ndata: {"text":"partial"}\n\n',
          'event: error\ndata: {"code":"LLM_UNAVAILABLE","message":"The model is unavailable."}\n\n',
        ),
      },
    ]);

    const seen = [];

    await assert.rejects(
      async () => {
        for await (const event of c.stream('Hello?')) seen.push(event);
      },
      (error) => {
        assert.ok(error instanceof AgentError);
        assert.equal(error.code, 'LLM_UNAVAILABLE');
        return true;
      },
    );

    // What arrived before the failure is still handed over.
    assert.equal(seen.length, 1);
  });

  it('asks for an event stream, not JSON', async () => {
    const { client: c, fetch } = client([{ status: 200, stream: chunks('event: done\ndata: {}\n\n') }]);

    // eslint-disable-next-line no-unused-vars
    for await (const _event of c.stream('Hello?')) break;

    assert.equal(fetch.calls[0].init.headers.Accept, 'text/event-stream');
  });
});
