import { getPath, interpolate } from './bot-flow.js';
import { stripThinking } from './llm.js';

/**
 * Live API Integration (2026-11-18): read-only APIs an agent may call for
 * live data — an order's status, today's stock, a booking's slots.
 *
 * ## The model never writes a URL
 *
 * It is shown each API's *name, description and parameters*, and answers with
 * a name and parameter values. The URL is the workspace's, the method is
 * always GET, and every value is URL-encoded into a placeholder the workspace
 * put there. So the worst a visitor can do by talking the model into
 * something is make it look up a different order number — through an API the
 * business chose to expose, with the parameters it declared.
 *
 * Every request still goes through `executeApiCall`, which refuses private
 * addresses and follows redirects by hand (server-side request forgery).
 */

export const LIVE_LIMITS = {
  perAgent: 20,
  enabledPerAgent: 10,
  params: 10,
  headers: 10,
  paramValue: 200,
  responseChars: 6000,
};

const PARAM_NAME = /^[a-zA-Z][a-zA-Z0-9_]{0,39}$/;
const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]{1,100}$/;
const PLACEHOLDER = /\{\{\s*([a-zA-Z][a-zA-Z0-9_]*)\s*\}\}/g;

/** The `{{name}}` placeholders in a URL. */
export function placeholdersOf(url) {
  return [...String(url ?? '').matchAll(PLACEHOLDER)].map((match) => match[1]);
}

/**
 * What is wrong with an API's settings, in words a person can act on.
 *
 * @param {object} api
 * @param {{ allowHttp?: boolean }} [options]  plain http only for local tests
 * @returns {string[]}
 */
export function checkLiveApi(api, { allowHttp = false } = {}) {
  const problems = [];
  if (!String(api.name ?? '').trim()) problems.push('Name the API.');
  if (String(api.description ?? '').trim().length < 10) {
    problems.push('Describe when the agent should use it (at least a sentence).');
  }

  const params = api.params ?? [];
  if (params.length > LIVE_LIMITS.params) problems.push(`At most ${LIVE_LIMITS.params} parameters.`);
  const names = params.map((param) => param.name);
  if (names.some((name) => !PARAM_NAME.test(name ?? ''))) {
    problems.push('Parameter names use letters, numbers and underscores, starting with a letter.');
  }
  if (new Set(names).size !== names.length) problems.push('Two parameters have the same name.');

  const sample = String(api.url ?? '').replace(PLACEHOLDER, 'x');
  let url = null;
  try {
    url = new URL(sample);
  } catch {
    problems.push('Enter the full URL, starting with https://');
  }
  if (url) {
    if (url.protocol !== 'https:' && !(allowHttp && url.protocol === 'http:')) {
      problems.push('Use an https:// URL — the request can carry your API key.');
    }
    if (url.username || url.password) problems.push('Put credentials in a header, not in the URL.');
  }
  const unknown = placeholdersOf(api.url).filter((name) => !names.includes(name));
  if (unknown.length) problems.push(`The URL uses {{${unknown[0]}}}, which is not one of the parameters.`);

  const headers = api.headers ?? [];
  if (headers.length > LIVE_LIMITS.headers) problems.push(`At most ${LIVE_LIMITS.headers} headers.`);
  if (headers.some((header) => !HEADER_NAME.test(header.key ?? ''))) {
    problems.push('A header name is not valid.');
  }
  return problems;
}

/**
 * The request for one call: placeholders filled (URL-encoded), and any other
 * given parameter added as a query string. Throws when a required one is missing.
 */
export function buildRequest(api, values = {}) {
  const given = {};
  for (const param of api.params ?? []) {
    const value = values[param.name];
    if (value === undefined || value === null || String(value).trim() === '') {
      if (param.required) throw new Error(`The "${param.name}" parameter is needed.`);
      continue;
    }
    given[param.name] = String(value).trim().slice(0, LIVE_LIMITS.paramValue);
  }

  const inPath = new Set(placeholdersOf(api.url));
  // Security phase: a value of `.` or `..` would remove a path segment even encoded.
  const url = interpolate(String(api.url), given, {
    encode: (value) => (/^\s*\.{1,2}\s*$/.test(value) ? '' : encodeURIComponent(value)),
  });
  const query = Object.entries(given)
    .filter(([name]) => !inPath.has(name))
    .map(([key, value]) => ({ key, value }));
  return { url, query, given };
}

/** The part of a response worth reading, as text the model can quote. */
export function summarizeResponse(body, responsePath) {
  const value = responsePath ? getPath(body, responsePath) : body;
  if (value === undefined) return '(the response did not contain that field)';
  const text = typeof value === 'string' ? value : JSON.stringify(value, null, 1);
  return text.length > LIVE_LIMITS.responseChars ? `${text.slice(0, LIVE_LIMITS.responseChars)}…` : text;
}

// =============================================================================
//  Choosing an API
// =============================================================================

export const PLANNER_SYSTEM = `
You decide whether answering the user's latest message needs live data from one of the business's read-only APIs.

Reply with JSON only, one of:
{"api": "<exact API name>", "params": {"<parameter>": "<value>"}}
{"api": "<exact API name>", "missing": "<parameter>"}   (the API is right, but a required value is not known yet)
{"api": null}

Rules:
- Choose an API only when its description says it provides what the message needs.
- Take parameter values only from the conversation. Never invent an id, number or date.
- If a required value is not in the conversation, use "missing" with that parameter's name.
- If no API fits, reply {"api": null}.
`.trim();

export function buildPlannerPrompt(apis, history, question) {
  const catalog = apis
    .map((api) =>
      JSON.stringify({
        name: api.name,
        description: api.description,
        params: (api.params ?? []).map((param) => ({
          name: param.name,
          required: Boolean(param.required),
          description: param.description || undefined,
          example: param.example || undefined,
        })),
      }),
    )
    .join('\n');
  const transcript = history
    .slice(-4)
    .map((turn) => `${turn.role === 'ASSISTANT' ? 'Agent' : 'User'}: ${turn.content}`)
    .join('\n');
  return `APIS:\n${catalog}\n\nCONVERSATION:\n${transcript || '(none)'}\n\nLATEST MESSAGE: ${question}`;
}

/**
 * The model's choice, checked against what exists. Anything that is not a
 * known API and declared parameters is treated as "no API".
 *
 * @returns {{ api: object, params: object } | { api: object, missing: object } | null}
 */
export function parsePlan(text, apis) {
  const raw = stripThinking(text);
  const json = /\{[\s\S]*\}/.exec(raw)?.[0];
  if (!json) return null;
  let plan;
  try {
    plan = JSON.parse(json);
  } catch {
    return null;
  }
  if (!plan || typeof plan.api !== 'string') return null;
  const api = apis.find((entry) => entry.name.toLowerCase() === plan.api.trim().toLowerCase());
  if (!api) return null;

  const params = api.params ?? [];
  if (plan.missing) {
    const missing = params.find((param) => param.name === plan.missing);
    return missing ? { api, missing } : null;
  }
  const values = {};
  for (const param of params) {
    const value = plan.params?.[param.name];
    if (['string', 'number', 'boolean'].includes(typeof value)) values[param.name] = String(value);
  }
  const absent = params.find((param) => param.required && !String(values[param.name] ?? '').trim());
  if (absent) return { api, missing: absent };
  return { api, params: values };
}

/** What the agent says when it needs a value before it can look something up. */
export function askForMissing(param) {
  const what = String(param.description || param.name.replace(/_/g, ' ')).trim();
  return `To check that for you, I need your ${what.charAt(0).toLowerCase()}${what.slice(1)}. Could you share it?`;
}
