import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Phase 18, module 18.03 — the chat client and its failover.
 *
 * ## Why `fetch` is the seam
 *
 * Everything interesting in this module is *how it reacts to a provider* —
 * a 500, a 410, a timeout, a body with no content in it. Mocking the module
 * would test none of that; mocking `fetch` tests all of it, against the real
 * request building, the real header handling and the real chain walk.
 *
 * The suite blanks `LLM_API_KEY`, so the module is loaded with a key injected
 * for these tests only. Nothing here can reach a network: `fetch` is replaced
 * before the module is imported and restored afterwards.
 */

process.env.LLM_API_KEY = 'test-key';
process.env.LLM_BASE_URL = 'https://models.invalid/v1';
process.env.LLM_1_MODEL = 'first/model';
process.env.LLM_2_MODEL = 'second/model';
process.env.LLM_3_MODEL = 'third/model';
/*
 * Blanked, not left alone: the developer's own `.env` is loaded before the
 * suite runs, so without this the chain is however many models that machine
 * happens to have configured — and the assertions below would pass or fail
 * depending on whose laptop ran them.
 */
process.env.LLM_4_MODEL = '';
process.env.LLM_5_MODEL = '';
process.env.LLM_TIMEOUT_MS = '2000';

const {
  complete,
  completeStream,
  modelChain,
  llmCapability,
  chainStartForPlan,
  stripThinking,
  clearRetiredModels,
} = await import('../../src/lib/llm.js');

/** A provider reply in the shape the OpenAI-compatible API actually returns. */
const ok = (content, { model = 'first/model', tokensIn = 10, tokensOut = 4 } = {}) => ({
  ok: true,
  status: 200,
  json: async () => ({
    model,
    choices: [{ message: { content }, finish_reason: 'stop' }],
    usage: { prompt_tokens: tokensIn, completion_tokens: tokensOut },
  }),
});

const fail = (status, body = 'upstream said no') => ({
  ok: false,
  status,
  text: async () => body,
  json: async () => ({ error: { message: body } }),
});

const ask = () => complete({ messages: [{ role: 'user', content: 'hello' }] });

let fetchMock;

beforeEach(() => {
  clearRetiredModels();
  fetchMock = vi.fn();
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

// =============================================================================

describe('the chain', () => {
  it('is built from the configured models, in order', () => {
    expect(modelChain()).toEqual(['first/model', 'second/model', 'third/model']);
  });

  it('reports itself as available once a key is set', () => {
    const capability = llmCapability();
    expect(capability.available).toBe(true);
    expect(capability.models[0]).toBe('first/model');
  });

  it('answers from the first model when it works', async () => {
    fetchMock.mockResolvedValueOnce(ok('Refunds take thirty days.'));

    const result = await ask();

    expect(result.text).toBe('Refunds take thirty days.');
    expect(result.model).toBe('first/model');
    expect(result.tried).toEqual(['first/model']);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('sends the model name the chain chose, not whatever the body claims', async () => {
    fetchMock.mockResolvedValueOnce(ok('fine'));

    await ask();

    const body = JSON.parse(fetchMock.mock.calls[0][1].body);
    expect(body.model).toBe('first/model');
    expect(body.messages).toEqual([{ role: 'user', content: 'hello' }]);
  });
});

describe('failover', () => {
  it('moves to the next model when one returns a server error', async () => {
    fetchMock
      .mockResolvedValueOnce(fail(500))
      .mockResolvedValueOnce(ok('second model answered', { model: 'second/model' }));

    const result = await ask();

    expect(result.text).toBe('second model answered');
    expect(result.tried).toEqual(['first/model', 'second/model']);
  });

  it('moves on when a model returns an empty answer', async () => {
    /*
     * An empty `content` with a 200 is the failure mode that hurts most: it is
     * not an error anywhere, so without this the customer gets a blank reply
     * from a provider that is technically "up".
     */
    fetchMock
      .mockResolvedValueOnce(ok('   '))
      .mockResolvedValueOnce(ok('a real answer', { model: 'second/model' }));

    const result = await ask();

    expect(result.text).toBe('a real answer');
    expect(result.tried).toEqual(['first/model', 'second/model']);
  });

  it('moves on when a model is unreachable', async () => {
    fetchMock
      .mockRejectedValueOnce(new Error('ECONNRESET'))
      .mockResolvedValueOnce(ok('recovered', { model: 'second/model' }));

    await expect(ask()).resolves.toMatchObject({ text: 'recovered' });
  });

  it('throws only once every model has been tried', async () => {
    fetchMock.mockResolvedValue(fail(503));

    await expect(ask()).rejects.toThrow();
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('stops retrying a model that answered 410 Gone', async () => {
    /*
     * A retired model is retired permanently — this is exactly how Phase 17 and
     * 18 began, with four of five configured models EOL'd on the same provider.
     * Re-trying one on every question would add its full timeout to every
     * answer for as long as the deployment runs.
     */
    fetchMock
      .mockResolvedValueOnce(fail(410, 'model has been decommissioned'))
      .mockResolvedValueOnce(ok('from the second', { model: 'second/model' }));

    await ask();
    expect(fetchMock).toHaveBeenCalledTimes(2);

    fetchMock.mockResolvedValueOnce(ok('again from the second', { model: 'second/model' }));
    const second = await ask();

    // Three calls total, not four: the retired model was not asked again.
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(second.tried).toEqual(['second/model']);
  });

  it('gives up on a model that does not answer in time', async () => {
    // The abort signal the client passes is the one under test; a provider that
    // simply never responds must cost one timeout, not the request.
    fetchMock.mockImplementationOnce(
      (_url, init) =>
        new Promise((_resolve, reject) => {
          init.signal.addEventListener('abort', () => reject(new Error('aborted')));
        }),
    );
    fetchMock.mockResolvedValueOnce(ok('the fast one', { model: 'second/model' }));

    const result = await complete({
      messages: [{ role: 'user', content: 'hello' }],
      // Short enough to keep the suite quick, long enough to be a real wait.
      maxTokens: 32,
    });

    expect(result.text).toBe('the fast one');
  }, 10_000);
});

describe('which model a plan starts on', () => {
  it('starts a priority plan on the strongest model', () => {
    expect(chainStartForPlan({ priority_model: true })).toBe(0);
  });

  it('starts everyone else one step down', () => {
    // Not a degraded answer — the second model in the chain is a real model.
    // It is the difference between the flagship and the fast one, which is what
    // a paid tier is allowed to be.
    expect(chainStartForPlan({})).toBe(1);
    expect(chainStartForPlan(undefined)).toBe(1);
  });
});

describe('reasoning that leaks into the answer', () => {
  it('removes a think block', () => {
    expect(stripThinking('<think>the user wants X</think>The answer is X.')).toBe('The answer is X.');
  });

  it('removes an unterminated think block', () => {
    // Hit when a model runs out of tokens mid-thought: the opening tag arrives
    // and the closing one never does.
    expect(stripThinking('Fine.<think>now let me consider')).toBe('Fine.');
  });

  it('removes a prose preamble that names its own answer', () => {
    // Measured on nemotron-3.5-lightning, which is why it was left out of the
    // chain — but a model can start doing this after a provider-side update.
    const raw = "Here's a thinking process:\nfirst I consider the docs\nFinal answer: Refunds take 30 days.";
    expect(stripThinking(raw)).toBe('Refunds take 30 days.');
  });

  it('leaves an ordinary answer alone', () => {
    const answer = 'You can return damaged goods at any time [1].';
    expect(stripThinking(answer)).toBe(answer);
  });
});

// =============================================================================
//  Streaming (module 20.03)
// =============================================================================

const DONE_FRAME = 'data: [DONE]\n\n';

/**
 * A streaming provider response.
 *
 * `frames` are written to the body exactly as given, so a test can split one
 * JSON object across two chunks — which is what a real network does, and what a
 * per-chunk parser gets wrong.
 */
const streamOf = (frames, { status = 200 } = {}) => ({
  ok: status < 400,
  status,
  text: async () => 'stream error',
  body: (async function* body() {
    const encoder = new TextEncoder();
    for (const frame of frames) yield encoder.encode(frame);
  })(),
});

const sseFrame = (content) =>
  `data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\n`;

/** Drain a stream into the deltas it produced. */
async function drain(generator) {
  const deltas = [];
  let done = null;

  for await (const event of generator) {
    if (event.done) done = event;
    else if (event.delta) deltas.push(event.delta);
  }

  return { deltas, text: deltas.join(''), done };
}

const askStream = () => completeStream({ messages: [{ role: 'user', content: 'hello' }] });

describe('streaming', () => {
  it('yields each delta as it arrives', async () => {
    fetchMock.mockResolvedValueOnce(
      streamOf([sseFrame('Refunds '), sseFrame('take '), sseFrame('thirty days.'), DONE_FRAME]),
    );

    const { deltas, text } = await drain(askStream());

    expect(deltas).toEqual(['Refunds ', 'take ', 'thirty days.']);
    expect(text).toBe('Refunds take thirty days.');
  });

  it('reassembles a frame split across two network chunks', async () => {
    /*
     * The bug this catches: parsing each chunk as it arrives. That works in
     * testing, where a small response arrives whole, and corrupts under load,
     * where a JSON object is cut in half at an arbitrary byte.
     */
    const frame = sseFrame('Refunds take thirty days.');
    const cut = Math.floor(frame.length / 2);

    fetchMock.mockResolvedValueOnce(streamOf([frame.slice(0, cut), frame.slice(cut)]));

    expect((await drain(askStream())).text).toBe('Refunds take thirty days.');
  });

  it('carries usage from the final frame', async () => {
    const usageFrame = `data: ${JSON.stringify({
      choices: [],
      usage: { prompt_tokens: 40, completion_tokens: 7 },
    })}\n\n`;

    fetchMock.mockResolvedValueOnce(streamOf([sseFrame('Fine.'), usageFrame, DONE_FRAME]));

    const { done } = await drain(askStream());
    expect(done).toMatchObject({ tokensIn: 40, tokensOut: 7 });
  });

  it('skips a malformed frame rather than losing the answer', async () => {
    fetchMock.mockResolvedValueOnce(
      streamOf([sseFrame('Refunds '), 'data: {not json\n\n', sseFrame('take thirty days.')]),
    );

    // One bad frame is the provider's problem; discarding an answer that is
    // otherwise arriving fine would make it the customer's.
    expect((await drain(askStream())).text).toBe('Refunds take thirty days.');
  });

  it('asks the provider to stream', async () => {
    fetchMock.mockResolvedValueOnce(streamOf([sseFrame('Fine.')]));
    await drain(askStream());

    const body = JSON.parse(fetchMock.mock.calls[0][1].body);
    expect(body.stream).toBe(true);
    expect(fetchMock.mock.calls[0][1].headers.accept).toBe('text/event-stream');
  });

  it('fails over before the first token', async () => {
    fetchMock
      .mockResolvedValueOnce(streamOf([], { status: 500 }))
      .mockResolvedValueOnce(streamOf([sseFrame('the second model')]));

    expect((await drain(askStream())).text).toBe('the second model');
  });

  it('treats a stream that says nothing as a failure', async () => {
    fetchMock
      .mockResolvedValueOnce(streamOf([DONE_FRAME]))
      .mockResolvedValueOnce(streamOf([sseFrame('a real answer')]));

    // A 200 with no content is the streaming form of an empty answer, and a
    // blank reply is worse than moving on to the next model.
    expect((await drain(askStream())).text).toBe('a real answer');
  });

  it('does not fail over after tokens have been sent', async () => {
    /*
     * Splicing a second model's answer onto a half-finished first one produces
     * a reply that contradicts itself mid-sentence — worse than an honest
     * failure, because it still looks like an answer.
     */
    fetchMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      body: (async function* body() {
        yield new TextEncoder().encode(sseFrame('Refunds take'));
        throw new Error('the connection dropped');
      })(),
    });

    const seen = [];
    await expect(
      (async () => {
        for await (const event of askStream()) if (event.delta) seen.push(event.delta);
      })(),
    ).rejects.toThrow();

    expect(seen).toEqual(['Refunds take']);
    // The second model was never asked.
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('retires a model that streams a 410', async () => {
    fetchMock
      .mockResolvedValueOnce(streamOf([], { status: 410 }))
      .mockResolvedValueOnce(streamOf([sseFrame('from the second')]));

    await drain(askStream());
    expect(fetchMock).toHaveBeenCalledTimes(2);

    fetchMock.mockResolvedValueOnce(streamOf([sseFrame('again')]));
    await drain(askStream());

    // Three, not four: the retired model was not asked again.
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });
});
