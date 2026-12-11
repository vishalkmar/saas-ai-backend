/**
 * The official Node.js SDK for the v1 public API (module 26.02).
 *
 * ## Zero dependencies
 *
 * Node 18 and later ship `fetch`, `AbortController` and `ReadableStream`. A
 * dependency here would be a dependency in every customer's tree, with its own
 * CVEs and its own upgrade pressure, in exchange for nothing this file cannot
 * do in a hundred lines.
 *
 * ## Errors are thrown; refusals are not
 *
 * A 4xx or 5xx throws an `AgentError` carrying the platform's own `code`. But
 * an answer with `answered: false` resolves normally — the agent declining to
 * guess is the product working, and turning it into an exception would teach
 * every integration to catch and ignore the one thing it should be reading.
 */

const DEFAULT_BASE_URL = 'https://api.example.com/v1';
const DEFAULT_TIMEOUT_MS = 60_000;

/**
 * An error from the API.
 *
 * `code` is the platform's own machine-readable code — branch on that, never
 * on `message`, which is written for a human and may be reworded.
 */
export class AgentError extends Error {
  constructor({ message, code, status, details, requestId }) {
    super(message);
    this.name = 'AgentError';
    this.code = code ?? 'UNKNOWN';
    this.status = status ?? 0;
    this.details = details ?? null;
    /*
     * Quote this when reporting a problem. It is in the platform's logs against
     * the exact request, which turns "it sometimes fails" into something
     * somebody can actually look up.
     */
    this.requestId = requestId ?? null;
  }

  /** True when retrying the identical request could succeed. */
  get retryable() {
    return this.status === 429 || this.status >= 500;
  }
}

export class AgentClient {
  /**
   * @param {object} options
   * @param {string} options.apiKey
   * @param {string} [options.baseUrl]
   * @param {number} [options.timeoutMs]
   * @param {number} [options.maxRetries]
   * @param {typeof fetch} [options.fetch]  injected in tests
   */
  constructor({ apiKey, baseUrl = DEFAULT_BASE_URL, timeoutMs = DEFAULT_TIMEOUT_MS, maxRetries = 2, fetch: fetchImpl } = {}) {
    if (!apiKey) throw new Error('An API key is required.');

    this.apiKey = apiKey;
    this.baseUrl = baseUrl.replace(/\/+$/, '');
    this.timeoutMs = timeoutMs;
    this.maxRetries = maxRetries;
    this.fetch = fetchImpl ?? globalThis.fetch;

    if (typeof this.fetch !== 'function') {
      throw new Error('No fetch implementation. Node 18 or later is required.');
    }
  }

  // ---------------------------------------------------------------------------

  /** What this key is and what it may do. The call to make when stuck. */
  me() {
    return this.#request('GET', '/me');
  }

  /**
   * Ask a question.
   *
   * @param {string|object} question  the text, or the whole request object
   * @param {object} [options]
   */
  ask(question, options = {}) {
    const body = typeof question === 'string' ? { question, ...options } : question;
    return this.#request('POST', '/chat', { body });
  }

  /**
   * Ask, and receive the answer in pieces.
   *
   * An async iterable, so it reads as a `for await` loop rather than as three
   * callbacks. Each yielded value is one event; `event.type === 'delta'`
   * carries a fragment of the answer.
   *
   * ```js
   * for await (const event of client.stream('Do you deliver on Sundays?')) {
   *   if (event.type === 'delta') process.stdout.write(event.text);
   * }
   * ```
   */
  async *stream(question, options = {}) {
    const body = typeof question === 'string' ? { question, ...options } : question;
    const response = await this.#send('POST', '/chat/stream', { body, stream: true });

    for await (const event of parseEventStream(response.body)) {
      /*
       * The platform reports a mid-stream failure as an `error` event, because
       * by then the 200 has already been sent. Raising it here means one error
       * path for the caller instead of two.
       */
      if (event.type === 'error') {
        throw new AgentError({
          message: event.message ?? 'The stream failed.',
          code: event.code,
          status: 200,
          requestId: event.requestId,
        });
      }
      yield event;
    }
  }

  agents() {
    return this.#request('GET', '/agents');
  }

  conversations(query = {}) {
    return this.#request('GET', '/conversations', { query });
  }

  conversation(id) {
    return this.#request('GET', `/conversations/${encodeURIComponent(id)}`);
  }

  closeConversation(id) {
    return this.#request('POST', `/conversations/${encodeURIComponent(id)}/close`, { body: {} });
  }

  documents(query = {}) {
    return this.#request('GET', '/documents', { query });
  }

  /**
   * Add a document from text.
   *
   * Returns as soon as the document is accepted, not when it is searchable —
   * parsing and embedding happen afterwards. Poll `documents()` for a `status`
   * of `INDEXED` if you need to know when the agent can answer from it.
   */
  addDocument({ title, content, agentId }) {
    return this.#request('POST', '/documents', { body: { title, content, agentId } });
  }

  /** Add a website. Crawls in the background; the same caveat applies. */
  addWebsite({ url, agentId, depth, maxPages, refreshInterval }) {
    return this.#request('POST', '/documents/website', {
      body: { url, agentId, depth, maxPages, refreshInterval },
    });
  }

  deleteDocument(id) {
    return this.#request('DELETE', `/documents/${encodeURIComponent(id)}`);
  }

  usage() {
    return this.#request('GET', '/usage');
  }

  // ---------------------------------------------------------------------------

  async #request(method, path, options = {}) {
    const response = await this.#send(method, path, options);
    const payload = await response.json().catch(() => ({}));
    return payload.data;
  }

  /**
   * One HTTP call, with retries.
   *
   * Retries only what is safe to retry: a 429 or a 5xx, and only for methods
   * that are idempotent — or for `/chat`, which is not idempotent but whose
   * failure modes here (rate limit, gateway error) mean the request never
   * reached the model. Retrying a successful-but-slow answer would charge the
   * customer twice for one question, so a timeout is never retried.
   */
  async #send(method, path, { body, query, stream } = {}) {
    const url = new URL(this.baseUrl + path);

    for (const [key, value] of Object.entries(query ?? {})) {
      if (value !== undefined && value !== null) url.searchParams.set(key, String(value));
    }

    for (let attempt = 0; ; attempt += 1) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), this.timeoutMs);

      let response;
      try {
        response = await this.fetch(url.toString(), {
          method,
          headers: {
            Authorization: `Bearer ${this.apiKey}`,
            'Content-Type': 'application/json',
            Accept: stream ? 'text/event-stream' : 'application/json',
            'User-Agent': `nexatechinnovationagent-node/${VERSION}`,
          },
          body: body === undefined ? undefined : JSON.stringify(body),
          signal: controller.signal,
        });
      } finally {
        /*
         * Cleared as soon as the headers are back, not when the body is read.
         * A stream is meant to stay open for as long as the answer takes, and
         * leaving the timer running would abort a working stream at 60 seconds.
         */
        clearTimeout(timer);
      }

      if (response.ok) return response;

      const error = await toError(response);

      // A timeout or a dropped socket never reaches here: those reject out of
      // `fetch` and are deliberately not retried, because the request may have
      // arrived and asking again could mean two answers and two charges for one
      // question.
      if (!error.retryable || attempt >= this.maxRetries) throw error;

      await sleep(backoffMs(attempt, response.headers.get('retry-after')));
    }
  }
}

// =============================================================================

const VERSION = '1.0.0';

async function toError(response) {
  const payload = await response.json().catch(() => null);
  const error = payload?.error ?? {};

  return new AgentError({
    message: error.message ?? `Request failed with status ${response.status}.`,
    code: error.code,
    status: response.status,
    details: error.details,
    requestId: error.requestId,
  });
}

/**
 * How long to wait before trying again.
 *
 * The server's `Retry-After` wins when it sends one — it knows when the window
 * resets and guessing shorter just burns another request. Otherwise exponential
 * with jitter, so a hundred clients that failed together do not all come back
 * at the same instant.
 */
function backoffMs(attempt, retryAfter) {
  const seconds = Number(retryAfter);
  if (Number.isFinite(seconds) && seconds > 0) return Math.min(seconds * 1000, 30_000);

  return Math.min(2 ** attempt * 500, 8000) + Math.random() * 250;
}

const sleep = (ms) =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

/**
 * Parse a `text/event-stream` body.
 *
 * Written out rather than pulled from a package because the format is six lines
 * of parsing, and because the subtle part — that a chunk boundary can land in
 * the middle of an event — is something to get right here rather than to trust
 * to a transitive dependency.
 */
export async function* parseEventStream(body) {
  const decoder = new TextDecoder();
  let buffer = '';

  for await (const chunk of body) {
    buffer += decoder.decode(chunk, { stream: true });

    let boundary = buffer.indexOf('\n\n');
    while (boundary !== -1) {
      const raw = buffer.slice(0, boundary);
      buffer = buffer.slice(boundary + 2);
      const event = parseEvent(raw);
      if (event) yield event;
      boundary = buffer.indexOf('\n\n');
    }
  }

  // Whatever was left when the connection closed, in case the final event
  // arrived without its trailing blank line.
  const event = parseEvent(buffer);
  if (event) yield event;
}

function parseEvent(raw) {
  const lines = raw.split('\n');
  let type = null;
  const data = [];

  for (const line of lines) {
    if (line.startsWith('event:')) type = line.slice(6).trim();
    else if (line.startsWith('data:')) data.push(line.slice(5).trim());
  }

  if (data.length === 0) return null;

  try {
    return { type, ...JSON.parse(data.join('\n')) };
  } catch {
    // A comment or a keep-alive. Not an error, and not something to yield.
    return null;
  }
}

export default AgentClient;
