import { getPath } from './bot-flow.js';
import { LIVE_LIMITS } from './live-api.js';

const SECRET_FIELD =
  /^(authorization|proxy_authorization|cookie|set_cookie|password|password_hash|passwordHash|passwd|secret|client_secret|api_key|apiKey|access_token|accessToken|refresh_token|refreshToken|private_key|token)$/i;
const STOP = new Set(
  'a an the and or about tell me something please give show get list all details detail user users record records what who is are of for this that his her their it hai ka ki ke mujhe batao'.split(
    ' ',
  ),
);
const normalize = (value) =>
  String(value ?? '')
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .toLowerCase();
const words = (value) =>
  [...new Set(normalize(value).match(/[\p{L}\p{N}@._-]+/gu) ?? [])].filter(
    (word) => word.length > 1 && !STOP.has(word),
  );

/** Strip credential-shaped fields and literal configured secrets before model context. */
export function redactLiveData(value, secrets = [], depth = 0) {
  if (depth > 12) return '[nested data omitted]';
  if (typeof value === 'string') {
    return secrets
      .filter((secret) => typeof secret === 'string' && secret.length >= 4)
      .reduce((text, secret) => text.replaceAll(secret, '[redacted]'), value);
  }
  if (Array.isArray(value)) return value.map((entry) => redactLiveData(entry, secrets, depth + 1));
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value).map(([key, entry]) => [
        key,
        SECRET_FIELD.test(key) ? '[redacted]' : redactLiveData(entry, secrets, depth + 1),
      ]),
    );
  }
  return value;
}

function collectionOf(value, depth = 0) {
  if (Array.isArray(value)) return value;
  if (!value || typeof value !== 'object' || depth > 2) return null;
  // Only unwrap collection envelopes. A single user with a `roles` array is still one user.
  for (const key of ['data', 'results', 'items', 'records']) {
    if (Object.hasOwn(value, key)) {
      const collection = collectionOf(value[key], depth + 1);
      if (collection) return collection;
    }
  }
  return null;
}

function scoreRecord(record, terms) {
  const text = normalize(JSON.stringify(record));
  return terms.reduce((score, [term, weight]) => score + (text.includes(term) ? weight : 0), 0);
}

function compact(value, size = 240, depth = 0, width = 40) {
  if (typeof value === 'string') return value.length > size ? `${value.slice(0, size)} [truncated]` : value;
  if (depth > 5) return '[nested data omitted]';
  if (Array.isArray(value)) {
    return value.slice(0, Math.min(12, width)).map((entry) => compact(entry, size, depth + 1, width));
  }
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value)
        .slice(0, width)
        .map(([key, entry]) => [key, compact(entry, size, depth + 1, width)]),
    );
  }
  return value;
}

/** Select relevant complete records before limiting context, never a broken JSON prefix. */
export function prepareLiveContext(body, responsePath, { question = '', history = [], secrets = [] } = {}) {
  const chosen = responsePath ? getPath(body, responsePath) : body;
  if (chosen === undefined) return { ok: false, reason: 'response_path_missing', text: null };
  if (chosen === null || chosen === '') {
    return {
      ok: true,
      empty: true,
      text: 'The API returned no data.',
      recordsReceived: 0,
      recordsIncluded: 0,
      partial: false,
    };
  }
  const safe = redactLiveData(chosen, secrets);
  const records = collectionOf(safe);
  const budget = LIVE_LIMITS.responseChars;
  if (records) {
    const prior = history
      .slice(-4)
      .map((turn) => String(turn.content ?? '').slice(0, 2000))
      .join(' ');
    const terms = [...words(question).map((word) => [word, 4]), ...words(prior).map((word) => [word, 1])];
    const ranked = records
      .map((record, index) => ({ record, index, score: scoreRecord(record, terms) }))
      .sort((a, b) => b.score - a.score || a.index - b.index);
    const selected = [];
    let used = 0;
    let fieldsOmitted = false;
    for (const { record } of ranked) {
      let next = record;
      let text = JSON.stringify(next);
      if (text.length > budget - 600) {
        next = compact(record);
        text = JSON.stringify(next);
        fieldsOmitted = true;
      }
      if (text.length > budget - 600) {
        next = compact(record, 80, 0, 8);
        text = JSON.stringify(next);
      }
      if (used + text.length > budget - 600 || selected.length >= 30) continue;
      selected.push(next);
      used += text.length + 2;
    }
    const partial = selected.length !== records.length || fieldsOmitted;
    const envelope = {
      recordsReceived: records.length,
      recordsIncluded: selected.length,
      partial,
      note: 'Counts describe this HTTP response only, not all records on the server. Records are ordered by relevance to the question. Do not claim an omitted record does not exist or infer a global total.',
      records: selected,
    };
    return {
      ok: true,
      text: JSON.stringify(envelope),
      empty: records.length === 0,
      recordsReceived: records.length,
      recordsIncluded: selected.length,
      partial,
    };
  }
  const raw = typeof safe === 'string' ? safe : JSON.stringify(safe);
  if (raw.length <= budget) return { ok: true, text: raw, partial: false };
  // Non-collection payloads retain valid JSON where possible and explicitly signal truncation.
  let reduced = typeof safe === 'string' ? safe.slice(0, budget - 150) : compact(safe, 160);
  let text = JSON.stringify({ partial: true, data: reduced });
  if (text.length > budget) {
    reduced = raw.slice(0, 2000);
    text = JSON.stringify({
      partial: true,
      excerpt: reduced,
      note: 'Partial excerpt only; do not infer missing values.',
    });
    while (text.length > budget) {
      reduced = reduced.slice(0, Math.floor(reduced.length / 2));
      text = JSON.stringify({
        partial: true,
        excerpt: reduced,
        note: 'Partial excerpt only; do not infer missing values.',
      });
    }
  }
  return { ok: true, text, partial: true };
}
