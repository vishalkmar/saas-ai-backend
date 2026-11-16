import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Phase 29, module 29.01 — every model call and embedding is metered, once,
 * in the libraries every caller goes through.
 *
 * The real `lib/llm.js` and `lib/embeddings.js`, with `fetch` replaced as in
 * `llm.test.js`, and a sink that collects what would be written. That a sink
 * writes usage rows correctly is `tests/integration/usage.test.js`'s job.
 */

process.env.LLM_API_KEY = 'test-key';
process.env.LLM_BASE_URL = 'https://models.invalid/v1';
process.env.LLM_1_MODEL = 'first/model';
process.env.LLM_2_MODEL = '';
process.env.LLM_3_MODEL = '';
process.env.LLM_4_MODEL = '';
process.env.LLM_5_MODEL = '';
process.env.EMBED_API_KEY = 'test-key';
process.env.EMBED_BASE_URL = 'https://models.invalid/v1';
process.env.EMBED_DIM = '2';

const realFetch = globalThis.fetch;
const fetchMock = vi.fn();
globalThis.fetch = fetchMock;

const { setMeterSink, withMeteringTenant } = await import('../../src/lib/metering.js');
const { runWithContext } = await import('../../src/lib/request-context.js');
const { complete, completeStream } = await import('../../src/lib/llm.js');
const { embedMany } = await import('../../src/lib/embeddings.js');

const metered = [];
setMeterSink(async (event) => {
  metered.push(event);
});

afterAll(() => {
  globalThis.fetch = realFetch;
});

beforeEach(() => {
  metered.length = 0;
  fetchMock.mockReset();
});

const json = (body) =>
  new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });

const asTenant = (fn) => runWithContext({ tenantId: 'tenant-1', requestId: 't' }, fn);

describe('metering', () => {
  it('meters a completion with the provider’s token counts and the model that answered', async () => {
    fetchMock.mockResolvedValue(
      json({
        choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 77, completion_tokens: 11 },
      }),
    );

    await asTenant(() => complete({ messages: [{ role: 'user', content: 'hi' }] }));

    expect(metered).toEqual([
      { kind: 'llm', model: 'first/model', tokensIn: 77, tokensOut: 11, tenantId: 'tenant-1' },
    ]);
  });

  it('meters a stream once, from the usage on its final chunk', async () => {
    const sse = [
      'data: {"choices":[{"delta":{"content":"Hel"}}]}\n\n',
      'data: {"choices":[{"delta":{"content":"lo"}}]}\n\n',
      'data: {"choices":[],"usage":{"prompt_tokens":40,"completion_tokens":2}}\n\n',
      'data: [DONE]\n\n',
    ].join('');
    fetchMock.mockResolvedValue(
      new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } }),
    );

    await asTenant(async () => {
      for await (const event of completeStream({ messages: [{ role: 'user', content: 'hi' }] })) void event;
    });

    expect(metered).toEqual([
      { kind: 'llm', model: 'first/model', tokensIn: 40, tokensOut: 2, tenantId: 'tenant-1' },
    ]);
  });

  it('meters embeddings, estimating tokens when the provider reports none', async () => {
    fetchMock.mockResolvedValue(json({ data: [{ index: 0, embedding: [0.1, 0.2] }] }));

    await withMeteringTenant('tenant-2', () => embedMany(['x'.repeat(400)], { inputType: 'passage' }));

    expect(metered).toEqual([
      expect.objectContaining({ kind: 'embedding', tokens: 100, tenantId: 'tenant-2' }),
    ]);
  });

  it('meters nothing for a call with no tenant — an admin preview is not a customer’s cost', async () => {
    fetchMock.mockResolvedValue(
      json({
        choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 5, completion_tokens: 5 },
      }),
    );

    await complete({ messages: [{ role: 'user', content: 'hi' }] });
    expect(metered).toEqual([]);
  });

  it('never fails the call it is measuring', async () => {
    setMeterSink(async () => {
      throw new Error('database down');
    });
    fetchMock.mockResolvedValue(
      json({
        choices: [{ message: { content: 'still answered' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 1, completion_tokens: 1 },
      }),
    );

    const result = await asTenant(() => complete({ messages: [{ role: 'user', content: 'hi' }] }));
    expect(result.text).toBe('still answered');

    setMeterSink(async (event) => {
      metered.push(event);
    });
  });
});
