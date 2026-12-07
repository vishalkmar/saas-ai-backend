/**
 * Three questions a bot can ask, added 2026-11-18 at the owner's request:
 *
 * - **Choice** — up to ten options, each with its own path, and an optional
 *   "other" for anything else. It picks its own shape per channel: buttons for
 *   three or fewer, a list beyond that (Telegram turns either into inline
 *   buttons). A contact can tap, type the label or the value, or type its
 *   number ("2").
 * - **Date** — the next few days as tappable picks, or any date typed the way
 *   people type dates (25/12/2026, 25 Dec, 2026-12-25, today, tomorrow).
 *   Stored as YYYY-MM-DD, so an API call or a condition can use it. Day first:
 *   03/04 is the 3rd of April, as it is for this platform's customers.
 * - **Rating** — one to five stars; a low score can take its own path, so an
 *   unhappy customer reaches a person.
 *
 * Pure: no database, no clock except the `now` passed in. The runtime calls
 * these; tests call them directly.
 */

export const CHOICE_LIMIT = 10;
export const DATE_SUGGESTIONS_MAX = 9; // WhatsApp lists hold ten rows; one is the hint
export const RATING_LABELS = ['Very poor', 'Poor', 'Okay', 'Good', 'Excellent'];

const norm = (value) =>
  String(value ?? '')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, ' ');

// =============================================================================
//  Choice
// =============================================================================

/**
 * The outlets a choice node has: one per option, "other" when allowed,
 * "next" (skipped after too many invalid answers, as for buttons and lists),
 * and timeout.
 */
export function choiceHandles(data) {
  const options = Array.isArray(data?.options) ? data.options : [];
  return [
    ...options.map((option) => `opt:${option?.id}`),
    ...(data?.allowOther ? ['other'] : []),
    'next',
    'timeout',
  ];
}

/**
 * The question, shaped for the channel's limits.
 * @param {object} data
 * @param {(value: string) => string} text  fills {{variables}}
 */
export function choiceMessage(data, text) {
  const options = (data.options ?? [])
    .slice(0, CHOICE_LIMIT)
    .map((option) => ({ id: option.id, title: text(option.label) }));
  const body = text(data.question);

  // Buttons are the nicest, but only three fit and each label is short.
  if (options.length <= 3 && options.every((option) => option.title.length <= 20)) {
    return { type: 'buttons', body, buttons: options };
  }
  return {
    type: 'list',
    body,
    buttonText: text(data.buttonText) || 'Choose',
    items: options.map((option) => ({ id: option.id, title: option.title, section: 'Options' })),
  };
}

/** What a reply means: an option, "other", or not an answer (ask again). */
export function readChoice(data, message, text = (value) => value) {
  const options = data.options ?? [];
  const typed = norm(message.text);
  const index = /^\d{1,2}$/.test(typed) ? Number(typed) - 1 : -1;

  const option =
    options.find((candidate) => candidate.id === message.replyId) ??
    (typed
      ? options.find(
          (candidate) =>
            norm(text(candidate.label)) === typed || (candidate.value && norm(candidate.value) === typed),
        )
      : undefined) ??
    (index >= 0 ? options[index] : undefined);

  if (option) return { handle: `opt:${option.id}`, value: option.value || text(option.label) };
  if (data.allowOther && typed) return { handle: 'other', value: String(message.text).trim() };
  // 'invalid' is never an outlet of a choice, so the runtime always asks again.
  return { handle: 'invalid', retry: true };
}

export function checkChoice(data) {
  const problems = [];
  const options = data?.options ?? [];
  if (!String(data?.question ?? '').trim()) problems.push('write the question.');
  if (options.length < 2) problems.push('add at least two options.');
  if (options.length > CHOICE_LIMIT) problems.push(`a choice can have at most ${CHOICE_LIMIT} options.`);
  if (options.some((option) => !String(option?.label ?? '').trim())) {
    problems.push('every option needs a label.');
  }
  if (options.some((option) => String(option?.label ?? '').length > 24)) {
    problems.push('option labels can be at most 24 characters.');
  }
  if (new Set(options.map((option) => norm(option?.label))).size !== options.length) {
    problems.push('two options have the same label.');
  }
  return problems;
}

// =============================================================================
//  Date
// =============================================================================

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const DAY_NAMES = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

const pad = (n) => String(n).padStart(2, '0');
const iso = (y, m, d) => `${y}-${pad(m)}-${pad(d)}`;

/** A real calendar date, or null — 31/02 is not one. */
function validIso(y, m, d) {
  if (!(y >= 1900 && y <= 2200 && m >= 1 && m <= 12 && d >= 1 && d <= 31)) return null;
  const date = new Date(Date.UTC(y, m - 1, d));
  return date.getUTCMonth() === m - 1 && date.getUTCDate() === d ? iso(y, m, d) : null;
}

/** "Today" in a time zone, as YYYY-MM-DD. */
export function todayIn(timeZone, now = new Date()) {
  try {
    const parts = Object.fromEntries(
      new Intl.DateTimeFormat('en-GB', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' })
        .formatToParts(now)
        .map((part) => [part.type, part.value]),
    );
    return `${parts.year}-${parts.month}-${parts.day}`;
  } catch {
    return now.toISOString().slice(0, 10);
  }
}

export function addDays(isoDate, days) {
  const [y, m, d] = isoDate.split('-').map(Number);
  const date = new Date(Date.UTC(y, m - 1, d + days));
  return date.toISOString().slice(0, 10);
}

/**
 * A typed date, or null.
 * @param {string} input
 * @param {string} today  YYYY-MM-DD in the bot's time zone
 */
export function parseDate(input, today) {
  const value = norm(input)
    .replace(/,/g, ' ')
    .replace(/(\d)(st|nd|rd|th)\b/g, '$1')
    .replace(/\s+/g, ' ');
  if (!value) return null;

  if (value === 'today') return today;
  if (value === 'tomorrow') return addDays(today, 1);
  if (value === 'yesterday') return addDays(today, -1);

  const [ty] = today.split('-').map(Number);
  let match;

  if ((match = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(value))) {
    return validIso(Number(match[1]), Number(match[2]), Number(match[3]));
  }

  // 25/12/2026, 25-12-26, 25.12 — day first.
  if ((match = /^(\d{1,2})[/.-](\d{1,2})(?:[/.-](\d{2,4}))?$/.exec(value))) {
    let year = match[3] ? Number(match[3]) : null;
    if (year !== null && match[3].length === 2) year += 2000;
    return year
      ? validIso(year, Number(match[2]), Number(match[1]))
      : nextOccurrence(Number(match[2]), Number(match[1]), today, ty);
  }

  const month = (word) => MONTHS.indexOf(String(word).slice(0, 3)) + 1;

  // 25 Dec 2026, 25 december
  if ((match = /^(\d{1,2}) ([a-z]{3,9})(?: (\d{4}))?$/.exec(value)) && month(match[2])) {
    return match[3]
      ? validIso(Number(match[3]), month(match[2]), Number(match[1]))
      : nextOccurrence(month(match[2]), Number(match[1]), today, ty);
  }
  // Dec 25 2026, december 25
  if ((match = /^([a-z]{3,9}) (\d{1,2})(?: (\d{4}))?$/.exec(value)) && month(match[1])) {
    return match[3]
      ? validIso(Number(match[3]), month(match[1]), Number(match[2]))
      : nextOccurrence(month(match[1]), Number(match[2]), today, ty);
  }
  return null;
}

/** A date typed without a year means the next time it comes round. */
function nextOccurrence(m, d, today, year) {
  const thisYear = validIso(year, m, d);
  if (thisYear && thisYear >= today) return thisYear;
  return validIso(year + 1, m, d);
}

/** The earliest and latest date this question accepts. */
export function dateBounds(data, today) {
  let min = data.allow === 'future' ? today : null;
  let max = data.allow === 'past' ? today : null;
  if (/^\d{4}-\d{2}-\d{2}$/.test(data.minDate ?? '') && (!min || data.minDate > min)) min = data.minDate;
  if (/^\d{4}-\d{2}-\d{2}$/.test(data.maxDate ?? '') && (!max || data.maxDate < max)) max = data.maxDate;
  return { min, max };
}

function label(isoDate, today) {
  if (isoDate === today) return 'Today';
  if (isoDate === addDays(today, 1)) return 'Tomorrow';
  if (isoDate === addDays(today, -1)) return 'Yesterday';
  const [y, m, d] = isoDate.split('-').map(Number);
  const day = DAY_NAMES[new Date(Date.UTC(y, m - 1, d)).getUTCDay()];
  return `${day}, ${d} ${MONTHS[m - 1][0].toUpperCase()}${MONTHS[m - 1].slice(1)}`;
}

/** Tappable dates near today, inside the bounds — forwards, or backwards for a past date. */
export function suggestedDates(data, today) {
  const count = Math.min(Math.max(Number(data.suggestDays ?? 7), 0), DATE_SUGGESTIONS_MAX);
  const { min, max } = dateBounds(data, today);
  const step = data.allow === 'past' ? -1 : 1;
  const out = [];
  for (let i = 0; out.length < count && i < 60; i += 1) {
    const candidate = addDays(today, i * step);
    if ((min && candidate < min) || (max && candidate > max)) continue;
    out.push(candidate);
  }
  return out;
}

export function dateMessage(data, text, today) {
  const dates = suggestedDates(data, today);
  const { min, max } = dateBounds(data, today);
  const hint = 'Or type a date, like 25/12/2026';
  const input = { kind: 'date', min, max };
  if (dates.length === 0) return { type: 'text', text: `${text(data.question)}\n\n${hint}`, input };
  return {
    type: 'list',
    body: text(data.question),
    footer: hint,
    buttonText: text(data.buttonText) || 'Pick a date',
    items: dates.map((date) => ({ id: `date:${date}`, title: label(date, today), section: 'Dates' })),
    input,
  };
}

export function readDate(data, message, today) {
  const picked = /^date:(\d{4}-\d{2}-\d{2})$/.exec(message.replyId ?? '')?.[1];
  const value = picked ?? parseDate(message.text, today);
  if (!value) return { handle: 'invalid', retry: true };
  const { min, max } = dateBounds(data, today);
  if ((min && value < min) || (max && value > max)) return { handle: 'invalid', retry: true };
  return { handle: 'next', value };
}

export function dateRetryText(data, today) {
  const { min, max } = dateBounds(data, today);
  if (min && max) return `Please choose a date between ${label(min, today)} and ${label(max, today)}.`;
  if (min) {
    return `Please choose ${min === today ? 'today or a later date' : `a date from ${label(min, today)}`}.`;
  }
  if (max) {
    return `Please choose ${max === today ? 'today or an earlier date' : `a date up to ${label(max, today)}`}.`;
  }
  return 'I could not read that date. Please type it like 25/12/2026.';
}

export function checkDate(data) {
  const problems = [];
  if (!String(data?.question ?? '').trim()) problems.push('write the question.');
  if (!['any', 'future', 'past'].includes(data?.allow ?? 'any')) {
    problems.push('choose which dates are allowed.');
  }
  for (const key of ['minDate', 'maxDate']) {
    if (data?.[key] && !validIso(...String(data[key]).split('-').map(Number))) {
      problems.push(`the ${key === 'minDate' ? 'earliest' : 'latest'} date is not a date.`);
    }
  }
  if (data?.minDate && data?.maxDate && data.minDate > data.maxDate) {
    problems.push('the earliest date is after the latest.');
  }
  return problems;
}

// =============================================================================
//  Rating
// =============================================================================

export function ratingHandles(data) {
  return ['next', ...(Number(data?.lowThreshold) > 0 ? ['low'] : []), 'invalid', 'timeout'];
}

export function ratingMessage(data, text) {
  return {
    type: 'list',
    body: text(data.question),
    buttonText: text(data.buttonText) || 'Rate',
    items: [5, 4, 3, 2, 1].map((score) => ({
      id: `rate:${score}`,
      title: `${'⭐'.repeat(score)}`,
      description: RATING_LABELS[score - 1],
      section: 'Rating',
    })),
  };
}

/** 1–5 from a tap, a digit, a count of stars, or the word for it. */
export function readRating(data, message) {
  const typed = norm(message.text);
  const fromId = /^rate:([1-5])$/.exec(message.replyId ?? '')?.[1];
  const fromDigit = /^([1-5])(\s*\/\s*5)?$/.exec(typed)?.[1];
  const stars = (String(message.text ?? '').match(/⭐/g) ?? []).length;
  const fromWord = RATING_LABELS.findIndex((word) => word.toLowerCase() === typed) + 1;
  const score = Number(fromId ?? fromDigit ?? (stars >= 1 && stars <= 5 ? stars : 0)) || fromWord;
  // As for a choice: no 'invalid' outlet exists, so this always asks again.
  if (!score) return { handle: 'invalid', retry: true };
  const low = Number(data.lowThreshold) > 0 && score <= Number(data.lowThreshold);
  return { handle: low ? 'low' : 'next', value: score };
}

export function checkRating(data) {
  const problems = [];
  if (!String(data?.question ?? '').trim()) problems.push('write the question.');
  const low = Number(data?.lowThreshold ?? 0);
  if (!(low >= 0 && low <= 4)) problems.push('the low score must be between 0 and 4.');
  return problems;
}
