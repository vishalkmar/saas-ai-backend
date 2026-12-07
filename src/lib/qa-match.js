/**
 * Trained questions and answers (2026-11-18): matching a visitor's question
 * to one the workspace answered itself, and reading pairs from a paste, a CSV
 * or a spreadsheet.
 *
 * ## Why matching is lexical, not by embedding
 *
 * A trained answer is sent *word for word*, with no model to notice it does
 * not fit. So the match has to be one a person would agree with by reading
 * both questions — "what are your timings?" and "what r ur timing" — not "these
 * are about the same topic", which is what vector similarity measures. A
 * question that is merely related goes on to retrieval and the model, as it
 * would without training.
 *
 * It is also deterministic and free: no model call is spent deciding whether a
 * model call is needed, and it keeps working when every model is down.
 *
 * The score compares content words — stop-words (English and Hinglish)
 * removed, plurals folded — so order and filler do not matter: "your timings
 * what are" and "timings kya hai" still match. Words forgive a typo or two by
 * length ("timmings", "ofice"), except short words and anything with a digit:
 * "plan 2024" is not "plan 2025". An extra content word ("…on Sunday?") lowers
 * the score, which is the point — that is a different question.
 */

/** At or above this, a trained answer is sent. Tuned on tests/unit/qa-match.test.js. */
export const MATCH_THRESHOLD = 0.8;

export const LIMITS = {
  question: 500,
  answer: 4000,
  variations: 20,
  perAgent: 2000,
  perImport: 1000,
};

// English and Hinglish filler. Kept short: a word dropped here can no longer
// tell two questions apart.
const STOP = new Set(
  (
    'a an the is are was were be been am do does did can could will would shall should may might ' +
    'i me my we our you your u r ur yours he she it its they them their this that these those ' +
    'what whats which who whom how when where why please pls plz tell know let us ' +
    'of to in on at for from by with about as and or if so any some there here ' +
    'have has had get got want need give me hi hello hey sir madam ' +
    'kya hai hain h ka ki ke ko se me mai mein aap ap tum hum mujhe hame batao bataye bata ' +
    'kaise kab kaha kahan kyu kyun koi kuch bhi na nahi'
  ).split(' '),
);

/** Lower-case, accents off, punctuation to spaces. */
export function normalize(text) {
  return String(text ?? '')
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/[’']/g, '')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

function fold(word) {
  if (word.length > 4 && word.endsWith('ies')) return `${word.slice(0, -3)}y`;
  if (word.length > 3 && word.endsWith('s') && !word.endsWith('ss')) return word.slice(0, -1);
  return word;
}

function contentWords(normalized) {
  const words = normalized.split(' ').filter(Boolean);
  const content = words.filter((word) => !STOP.has(word)).map(fold);
  // "Who are you?" is all stop-words; it still has to match itself.
  return new Set(content.length ? content : words.map(fold));
}

/** Typo distance allowed for a word: none for short words or anything with a digit. */
function allowance(word) {
  if (/\d/.test(word) || word.length < 4) return 0;
  return word.length < 8 ? 1 : 2;
}

function editDistance(a, b, max) {
  if (Math.abs(a.length - b.length) > max) return max + 1;
  let previous = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i += 1) {
    const current = [i];
    let best = i;
    for (let j = 1; j <= b.length; j += 1) {
      current[j] = Math.min(
        previous[j] + 1,
        current[j - 1] + 1,
        previous[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1),
      );
      best = Math.min(best, current[j]);
    }
    if (best > max) return max + 1;
    previous = current;
  }
  return previous[b.length];
}

function sameWord(a, b) {
  if (a === b) return true;
  const max = Math.min(allowance(a), allowance(b));
  return max > 0 && editDistance(a, b, max) <= max;
}

/** 0–1: how much two questions read as the same question. */
export function similarity(a, b) {
  const x = normalize(a);
  const y = normalize(b);
  if (!x || !y) return 0;
  if (x === y) return 1;
  const left = [...contentWords(x)];
  const right = [...contentWords(y)];
  if (!left.length || !right.length) return 0;
  // Each side counts its words that have a partner on the other: an extra
  // word on either side ("…on Sunday") pulls the score down.
  const found = (words, other) =>
    words.filter((word) => other.some((candidate) => sameWord(word, candidate))).length;
  const score = (found(left, right) + found(right, left)) / (left.length + right.length);
  return Math.round(score * 1000) / 1000;
}

/**
 * The trained answer for a question, if one matches well enough.
 *
 * @template {{ question: string, variations?: string[] }} T
 * @param {string} question
 * @param {T[]} entries
 * @returns {{ entry: T, score: number, matched: string } | null}
 */
export function bestMatch(question, entries, threshold = MATCH_THRESHOLD) {
  let best = null;
  for (const entry of entries) {
    for (const text of [entry.question, ...(entry.variations ?? [])]) {
      const score = similarity(question, text);
      if (score >= threshold && (!best || score > best.score)) best = { entry, score, matched: text };
      if (score === 1) return best;
    }
  }
  return best;
}

// =============================================================================
//  Reading pairs in
// =============================================================================

const QUESTION_HEADERS = ['question', 'questions', 'q', 'query', 'prompt', 'sawal', 'prashn'];
const ANSWER_HEADERS = ['answer', 'answers', 'a', 'reply', 'response', 'jawab', 'uttar'];
const VARIATION_HEADERS = [
  'variations',
  'variation',
  'alternatives',
  'alternate questions',
  'also asked as',
  'similar',
];

/**
 * Pairs from a table (CSV or a spreadsheet's first sheet). A header row
 * naming "question" and "answer" picks the columns; without one, the first
 * two columns are question and answer and a third holds variations.
 *
 * @param {string[][]} rows
 * @returns {{ pairs: { question: string, answer: string, variations: string[] }[], skipped: number }}
 */
export function pairsFromRows(rows) {
  const clean = rows
    .map((row) => row.map((cell) => String(cell ?? '').trim()))
    .filter((row) => row.some(Boolean));
  if (!clean.length) return { pairs: [], skipped: 0 };

  const header = clean[0].map((cell) => normalize(cell));
  const find = (names) => header.findIndex((cell) => names.includes(cell));
  let q = find(QUESTION_HEADERS);
  let a = find(ANSWER_HEADERS);
  let v = find(VARIATION_HEADERS);
  let body = clean;
  if (q >= 0 && a >= 0) {
    body = clean.slice(1);
  } else {
    [q, a, v] = [0, 1, 2];
  }

  const pairs = [];
  let skipped = 0;
  for (const row of body) {
    const pair = toPair(row[q], row[a], v >= 0 ? row[v] : '');
    if (pair) pairs.push(pair);
    else skipped += 1;
  }
  return { pairs, skipped };
}

/**
 * Pairs from pasted text. Understands:
 *
 *     Q: What are your timings?
 *     A: 10am to 7pm, Monday to Saturday.
 *     V: When are you open? | Opening hours
 *
 * (blocks, a blank line between them; an answer may run over several lines),
 * and one pair per line as `question | answer` or `question<TAB>answer` — what
 * a copy from a spreadsheet produces.
 */
export function pairsFromText(text) {
  const source = String(text ?? '').replace(/\r\n?/g, '\n');
  if (/^\s*(q|question|sawal)\s*[:.)-]/im.test(source)) return pairsFromBlocks(source);

  const pairs = [];
  let skipped = 0;
  for (const line of source.split('\n')) {
    if (!line.trim()) continue;
    const cells = line.includes('\t') ? line.split('\t') : line.split(/\s+\|\s+|\s*\|\|\s*/);
    const pair = cells.length >= 2 ? toPair(cells[0], cells[1], cells.slice(2).join(' | ')) : null;
    if (pair) pairs.push(pair);
    else skipped += 1;
  }
  return { pairs, skipped };
}

const TAG_KIND = { q: 'q', question: 'q', sawal: 'q', a: 'a', answer: 'a', jawab: 'a' };

function pairsFromBlocks(source) {
  const pairs = [];
  let skipped = 0;
  let current = null;
  let field = null;

  const close = () => {
    if (!current) return;
    const pair = toPair(current.q, current.a, current.v);
    if (pair) pairs.push(pair);
    else skipped += 1;
    current = null;
    field = null;
  };

  for (const line of source.split('\n')) {
    const tagged = /^\s*(q|question|sawal|a|answer|jawab|v|variations?|also)\s*[:.)-]\s*(.*)$/i.exec(line);
    if (tagged) {
      const tag = tagged[1].toLowerCase();
      const kind = TAG_KIND[tag] ?? 'v';
      if (kind === 'q') {
        close();
        current = { q: '', a: '', v: '' };
      }
      if (!current) current = { q: '', a: '', v: '' };
      current[kind] = current[kind] ? `${current[kind]} | ${tagged[2]}` : tagged[2];
      field = kind;
    } else if (!line.trim()) {
      // A blank line inside an answer is a paragraph break; one after it ends the block
      // only when the next tagged line arrives, so long answers survive.
      if (field === 'a' && current) current.a += '\n';
    } else if (current && field) {
      current[field] += field === 'a' ? `\n${line.trim()}` : ` ${line.trim()}`;
    }
  }
  close();
  return { pairs, skipped };
}

/** Split variations on `|`, `;` or new lines; drop blanks and repeats of the question. */
export function splitVariations(value, question = '') {
  const seen = new Set([normalize(question)]);
  const out = [];
  for (const part of String(value ?? '').split(/\s*[|;\n]\s*/)) {
    const text = part.trim().slice(0, LIMITS.question);
    const key = normalize(text);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(text);
    if (out.length >= LIMITS.variations) break;
  }
  return out;
}

function toPair(question, answer, variations) {
  const q = String(question ?? '').trim();
  const a = String(answer ?? '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  if (!q || !a || q.length > LIMITS.question || a.length > LIMITS.answer) return null;
  return { question: q, answer: a, variations: splitVariations(variations, q) };
}
