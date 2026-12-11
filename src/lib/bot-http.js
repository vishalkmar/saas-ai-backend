import { HTTP_METHODS, LIMITS, getPath, interpolate } from './bot-flow.js';
import { assertPublicUrl, publicDispatcher, readCapped } from './url-guard.js';

/**
 * The API Call step (Phase 38): one HTTP request a workspace configured,
 * filled in with the session's variables.
 *
 * ## Why this is careful
 *
 * The URL is typed by a customer and then requested *from our servers*. That is
 * the textbook server-side request forgery: point it at `169.254.169.254` or
 * `localhost:5432` and the platform fetches its own secrets for you. Every hop
 * therefore goes through `assertPublicUrl`, and redirects are followed by hand
 * so a public URL cannot 302 into the private network.
 *
 * Variables are substituted *into* a JSON body as JSON string content, so a
 * contact who types `", "admin": true, "x": "` into a question cannot change
 * the shape of the request the bot sends.
 */

const MAX_REDIRECTS = 3;

// DNS preflight does not accept AbortSignal. Stop waiting when the answer budget expires.
async function withinDeadline(promise, signal) {
  let onAbort;
  const aborted = new Promise((_, reject) => {
    onAbort = () => reject(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
    if (signal.aborted) onAbort();
  });
  try {
    return await Promise.race([promise, aborted]);
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
}

/**
 * @param {object} data   the step's settings
 * @param {object} scope  the session's variables
 * @returns {Promise<{ ok: boolean, status: number|null, body: unknown, durationMs: number,
 *   error: string|null, request: { method: string, url: string } }>}
 */
export async function executeApiCall(data, scope, { signal } = {}) {
  const started = Date.now();
  const method = HTTP_METHODS.includes(data?.method) ? data.method : 'GET';

  let url;
  try {
    url = buildUrl(data, scope);
  } catch (error) {
    return failure(method, String(data?.url ?? ''), started, error.message);
  }

  const headers = {};
  for (const header of data?.headers ?? []) {
    const name = String(header?.key ?? '').trim();
    if (!name || !/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(name)) continue;
    headers[name.toLowerCase()] = interpolate(String(header.value ?? ''), scope).replace(/[\r\n]/g, ' ');
  }

  let body;
  if (!['GET', 'DELETE'].includes(method) && typeof data?.body === 'string' && data.body.trim()) {
    const isJson = (headers['content-type'] ?? 'application/json').includes('json');
    body = interpolate(data.body, scope, {
      // Form bodies are form-encoded, so a value cannot add `&field=` pairs.
      encode: isJson ? (value) => JSON.stringify(value).slice(1, -1) : (value) => encodeURIComponent(value),
    });
    headers['content-type'] ??= 'application/json';
  }

  try {
    const timeout = AbortSignal.timeout(LIMITS.apiTimeoutMs);
    const deadline = signal ? AbortSignal.any([signal, timeout]) : timeout;
    deadline.throwIfAborted();
    let target = await withinDeadline(assertPublicUrl(url), deadline);
    let response;

    for (let hop = 0; ; hop += 1) {
      response = await fetch(target, {
        method,
        headers,
        body,
        redirect: 'manual',
        signal: deadline,
        dispatcher: publicDispatcher(),
      });

      const location = response.headers.get('location');
      const redirect = response.status >= 300 && response.status < 400 && location;
      // Only a read is safe to repeat at another address.
      if (!redirect || method !== 'GET' || hop >= MAX_REDIRECTS) break;

      await response.body?.cancel().catch(() => {});
      const next = new URL(location, target);
      if (next.origin !== new URL(target).origin) {
        throw new Error('Cross-origin redirects are refused. Configure the final API URL directly.');
      }
      target = await withinDeadline(assertPublicUrl(next), deadline);
    }

    const raw = (await readCapped(response, LIMITS.apiResponseBytes)).toString('utf8');
    let parsed = raw;
    try {
      parsed = raw ? JSON.parse(raw) : null;
    } catch {
      // Not JSON: kept as text, still mappable as a whole.
    }

    return {
      ok: response.ok,
      status: response.status,
      body: parsed,
      durationMs: Date.now() - started,
      error: response.ok ? null : `The API answered ${response.status}.`,
      request: { method, url: redact(target) },
    };
  } catch (error) {
    let message = error?.message ?? 'The request failed.';
    if (signal?.aborted) message = 'The API request was cancelled or its deadline expired.';
    else if (error?.name === 'TimeoutError' || error?.name === 'AbortError') {
      message = `The API did not answer within ${LIMITS.apiTimeoutMs / 1000} seconds.`;
    }
    return failure(method, url, started, message);
  }
}

/**
 * Store parts of a response in variables: `{ path: "data.price", variable: "price" }`.
 * An empty path stores the whole body.
 */
export function mapResponse(result, mappings = []) {
  const assigned = {};

  for (const mapping of mappings) {
    if (!mapping?.variable) continue;
    assigned[mapping.variable] = clamp(pick(result, String(mapping.path ?? '').trim()));
  }
  return assigned;
}

/** "" is the whole body, "status" the HTTP status; "body.x" and "x" both mean the body's x. */
function pick(result, path) {
  if (path === '') return result.body;
  if (path === 'status') return result.status;
  return getPath(result.body, path.replace(/^body\.?/, ''));
}

/*
 * Security phase: values typed by a visitor are encoded before they go into
 * the URL, may not be a `.`/`..` path step, and the finished URL must keep the
 * template's own origin. Before, an answer of `../../admin/users/1?x=` turned
 * `/api/orders/{{order_id}}/cancel` into `/admin/users/1`, with the customer's
 * API key attached.
 */
function encodeUrlValue(text) {
  if (/^\.{1,2}$/.test(text.trim()) || /^(%2e|\.){1,2}$/i.test(text.trim())) {
    throw new Error('A value in the URL cannot be a path step.');
  }
  return encodeURIComponent(text);
}

function buildUrl(data, scope) {
  const template = String(data?.url ?? '').trim();
  const raw = interpolate(template, scope, { encode: encodeUrlValue });
  if (!raw) throw new Error('The URL is empty.');

  let url;
  let shape;
  try {
    url = new URL(raw);
    shape = new URL(template.replace(/\{\{[^}]*\}\}/g, 'x'));
  } catch {
    throw new Error('The URL is not valid.');
  }
  if (url.origin !== shape.origin) throw new Error('A value cannot change where the request goes.');

  for (const param of data?.params ?? []) {
    const key = String(param?.key ?? '').trim();
    if (key) url.searchParams.append(key, interpolate(String(param.value ?? ''), scope));
  }
  return url.toString();
}

function clamp(value) {
  if (typeof value === 'string') return value.slice(0, LIMITS.variableValue);
  if (value && typeof value === 'object') {
    const text = JSON.stringify(value);
    return text.length > LIMITS.variableValue ? text.slice(0, LIMITS.variableValue) : value;
  }
  return value;
}

/** A URL for the log, without credentials that might be in its query. */
function redact(url) {
  try {
    const copy = new URL(url);
    copy.username = '';
    copy.password = '';
    for (const key of [...copy.searchParams.keys()]) {
      if (/key|token|secret|pass|auth|sig/i.test(key)) copy.searchParams.set(key, '•••');
    }
    return copy.toString();
  } catch {
    return String(url);
  }
}

function failure(method, url, started, message) {
  return {
    ok: false,
    status: null,
    body: null,
    durationMs: Date.now() - started,
    error: message,
    request: { method, url: redact(url) },
  };
}
