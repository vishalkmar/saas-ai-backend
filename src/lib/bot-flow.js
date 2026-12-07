/**
 * The bot flow format, and everything about it that needs no database (Phase 38).
 *
 * A flow is what the editor draws and what the runtime walks:
 *
 * ```
 * { nodes: [{ id, type, position: { x, y }, data: { ... } }],
 *   edges: [{ id, source, sourceHandle, target }] }
 * ```
 *
 * An edge leaves a node from a named **handle** — "next" for a plain step,
 * "success"/"failure" for an API call, one handle per button for a question
 * with buttons. Which handles a node has is decided here, in `NODE_TYPES`, and
 * nowhere else: the editor draws them from the same names the runtime follows,
 * so a drawn connection is always one the runtime knows how to take.
 *
 * Everything in this file is pure, so the rules a flow is checked against can
 * be tested without Postgres or a phone.
 */

/** Hard limits. A flow is drawn by hand; anything past these is a mistake or abuse. */
import { checkChoice, checkDate, checkRating, choiceHandles, ratingHandles } from './bot-ask.js';
import { checkAdvancedNode, safeName } from './bot-input.js';

export const LIMITS = Object.freeze({
  nodes: 200,
  edges: 400,
  text: 4096,
  buttons: 3,
  buttonTitle: 20,
  listItems: 10,
  listTitle: 24,
  /** Steps taken in one go without waiting for the contact — a loop guard. */
  stepsPerRun: 60,
  /** Entries kept in a session's log. */
  logEntries: 300,
  delaySeconds: 24 * 60 * 60,
  apiTimeoutMs: 10_000,
  apiResponseBytes: 256 * 1024,
  variables: 100,
  variableValue: 4096,
});

/** A variable name: what `{{name}}` refers to. */
export const VARIABLE_NAME = /^[a-zA-Z_][a-zA-Z0-9_]{0,39}$/;

/**
 * Every step a flow may contain.
 *
 * `handles` is either a fixed list or a function of the node's data (a
 * question's handles are its answers). `waits` marks a step that stops the run
 * until the contact answers.
 */
export const NODE_TYPES = Object.freeze({
  start: { group: 'start', handles: ['next'] },

  // --- send a message ---------------------------------------------------------
  send_text: { group: 'send', handles: ['next', 'failure'] },
  send_media: { group: 'send', handles: ['next', 'failure'] },
  send_template: { group: 'send', handles: ['next', 'failure'] },
  send_cta_url: { group: 'send', handles: ['next', 'failure'] },
  send_location: { group: 'send', handles: ['next', 'failure'] },
  send_form: { group: 'send', handles: ['next', 'invalid', 'timeout'], waits: true },

  // --- ask a question -----------------------------------------------------------
  ask_text: { group: 'ask', handles: ['next', 'invalid', 'timeout'], waits: true },
  ask_media: { group: 'ask', handles: ['next', 'invalid', 'timeout'], waits: true },
  ask_button: {
    group: 'ask',
    waits: true,
    handles: (data) => [
      ...(Array.isArray(data?.buttons) ? data.buttons : []).map((button) => `btn:${button?.id}`),
      'fallback',
      'next',
      'timeout',
    ],
  },
  ask_list: {
    group: 'ask',
    waits: true,
    handles: (data) => [
      ...(Array.isArray(data?.items) ? data.items : []).map((item) => `item:${item?.id}`),
      'fallback',
      'next',
      'timeout',
    ],
  },
  ask_location: { group: 'ask', handles: ['next', 'invalid', 'timeout'], waits: true },
  // 2026-11-18 (src/lib/bot-ask.js): one path per option; a calendar date; 1–5 stars.
  ask_choice: { group: 'ask', waits: true, handles: (data) => choiceHandles(data) },
  ask_date: { group: 'ask', handles: ['next', 'invalid', 'timeout'], waits: true },
  ask_rating: { group: 'ask', waits: true, handles: (data) => ratingHandles(data) },

  // --- logic --------------------------------------------------------------------
  condition: { group: 'logic', handles: ['true', 'false'] },
  delay: { group: 'logic', handles: ['complete', 'interrupt'] },

  // --- integrations ---------------------------------------------------------------
  api_call: { group: 'integration', handles: ['success', 'failure'] },

  // --- actions --------------------------------------------------------------------
  assign_conversation: { group: 'action', handles: ['next'] },
  unassign_conversation: { group: 'action', handles: ['next'] },
  update_contact: { group: 'action', handles: ['next'] },
  resolve_conversation: { group: 'action', handles: ['next'] },
  add_note: { group: 'action', handles: ['next'] },
});

export const CONDITION_OPERATORS = Object.freeze([
  'equals',
  'not_equals',
  'contains',
  'not_contains',
  'starts_with',
  'ends_with',
  'greater_than',
  'less_than',
  'is_set',
  'is_not_set',
  'matches',
]);

export const HTTP_METHODS = Object.freeze(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']);

/** Contact fields an Update Contact step may write. Anything else goes under `fields`. */
export const CONTACT_FIELDS = Object.freeze(['name', 'email', 'company', 'leadStatus', 'marketingOptIn']);

/** The flow a new bot starts with: a start point and nothing else. */
export function emptyFlow() {
  return { nodes: [{ id: 'start', type: 'start', position: { x: 80, y: 200 }, data: {} }], edges: [] };
}

/** The handles a node may be connected from. */
export function handlesOf(node) {
  const spec = NODE_TYPES[node?.type];
  if (!spec) return [];
  return typeof spec.handles === 'function' ? spec.handles(node.data) : spec.handles;
}

// =============================================================================
//  Validation
// =============================================================================

/**
 * Check a flow's *shape*: the things that make it unreadable rather than
 * unfinished. Run on every save — a draft may be half-built, but never corrupt.
 *
 * @returns {string[]} problems; empty when the flow is well-formed
 */
export function checkStructure(flow) {
  const problems = [];

  if (!flow || !Array.isArray(flow.nodes) || !Array.isArray(flow.edges)) {
    return ['The flow must have a list of steps and a list of connections.'];
  }
  if (flow.nodes.length > LIMITS.nodes) problems.push(`A flow can have at most ${LIMITS.nodes} steps.`);
  if (flow.edges.length > LIMITS.edges) problems.push(`A flow can have at most ${LIMITS.edges} connections.`);

  const ids = new Set();
  let starts = 0;

  for (const node of flow.nodes) {
    if (!node || typeof node.id !== 'string' || !node.id) {
      problems.push('Every step needs an id.');
      continue;
    }
    if (ids.has(node.id)) problems.push(`Two steps share the id "${node.id}".`);
    ids.add(node.id);
    if (!NODE_TYPES[node.type]) problems.push(`"${node.type}" is not a step this editor knows.`);
    for (const key of ['buttons', 'items', 'fields', 'rules', 'responseMappings', 'variables']) {
      if (node.data?.[key] != null && !Array.isArray(node.data[key])) problems.push(`${key} must be a list.`);
      if (
        key !== 'variables' &&
        Array.isArray(node.data?.[key]) &&
        node.data[key].some((value) => !value || typeof value !== 'object' || Array.isArray(value))
      )
        problems.push(`${key} must contain objects.`);
    }
    if (node.type === 'start') starts += 1;
  }

  if (starts !== 1) problems.push('A flow must have exactly one start point.');

  const nodesById = new Map(
    flow.nodes.filter((node) => node && typeof node.id === 'string').map((node) => [node.id, node]),
  );
  const used = new Set();

  for (const edge of flow.edges) {
    const source = nodesById.get(edge?.source);
    if (!source || !nodesById.has(edge?.target)) {
      problems.push('A connection points at a step that does not exist.');
      continue;
    }
    if (edge.target === edge.source) problems.push('A step cannot connect to itself.');
    if (nodesById.get(edge.target).type === 'start')
      problems.push('Nothing can connect into the start point.');

    const handle = edge.sourceHandle ?? 'next';
    if (!handlesOf(source).includes(handle)) {
      problems.push(`A connection leaves "${labelOf(source)}" from an outlet it does not have.`);
    }
    // One outlet may lead to several steps (they run top to bottom), but the
    // same connection twice would run its step twice.
    const key = `${edge.source}:${handle}->${edge.target}`;
    if (used.has(key)) problems.push(`"${labelOf(source)}" is connected to the same step twice.`);
    used.add(key);
  }

  return problems;
}

/**
 * Check a flow is *finished* — every step filled in. Run on Publish, because a
 * live bot that sends an empty message or calls an empty URL fails in front of
 * a customer.
 *
 * @returns {{ nodeId: string|null, message: string }[]}
 */
export function checkPublishable(flow) {
  const structural = checkStructure(flow).map((message) => ({ nodeId: null, message }));
  if (structural.length > 0) return structural;

  const problems = [];
  const add = (node, message) => problems.push({ nodeId: node.id, message: `${labelOf(node)}: ${message}` });

  const start = flow.nodes.find((node) => node.type === 'start');
  if (!flow.edges.some((edge) => edge.source === start.id)) {
    problems.push({ nodeId: start.id, message: 'Connect the start point to the first step.' });
  }

  for (const node of flow.nodes) {
    const data = node.data ?? {};
    for (const problem of checkAdvancedNode(node.type, data)) add(node, problem);
    if (NODE_TYPES[node.type]?.waits && data.invalidAction === 'fallback') {
      const outlet = ['ask_button', 'ask_list'].includes(node.type) ? 'fallback' : 'invalid';
      if (!flow.edges.some((edge) => edge.source === node.id && edge.sourceHandle === outlet))
        add(node, 'connect the fallback outlet or choose another invalid response action.');
    }

    switch (node.type) {
      case 'send_text':
        if (!filled(data.text)) add(node, 'write the message.');
        break;
      case 'send_media':
        if (!filled(data.url) && !filled(data.mediaKey)) add(node, 'upload media or add the media URL.');
        if (!['image', 'video', 'document', 'audio'].includes(data.mediaType))
          add(node, 'choose a media type.');
        break;
      case 'send_template':
        if (!filled(data.template)) add(node, 'name the approved template.');
        break;
      case 'send_cta_url':
        if (!filled(data.body)) add(node, 'write the message.');
        if (!filled(data.buttonText)) add(node, 'name the button.');
        if (!filled(data.url)) add(node, 'add the link.');
        break;
      case 'send_location':
        if (!Number.isFinite(Number(data.latitude)) || !Number.isFinite(Number(data.longitude))) {
          add(node, 'enter a latitude and longitude.');
        }
        break;
      case 'ask_text':
      case 'ask_media':
      case 'ask_location':
        if (!filled(data.question)) add(node, 'write the question.');
        if (data.variable && !VARIABLE_NAME.test(data.variable)) add(node, 'the variable name is not valid.');
        break;
      case 'ask_button': {
        const buttons = data.buttons ?? [];
        if (!filled(data.body)) add(node, 'write the question.');
        if (buttons.length === 0) add(node, 'add at least one button.');
        if (buttons.length > LIMITS.buttons) add(node, `WhatsApp allows at most ${LIMITS.buttons} buttons.`);
        if (buttons.some((button) => !filled(button.title))) add(node, 'every button needs a label.');
        if (buttons.some((button) => String(button.title ?? '').length > LIMITS.buttonTitle)) {
          add(node, `button labels can be at most ${LIMITS.buttonTitle} characters.`);
        }
        if (new Set(buttons.map((button) => norm(button.title))).size !== buttons.length) {
          add(node, 'two buttons have the same label.');
        }
        if (data.variable && !VARIABLE_NAME.test(data.variable)) add(node, 'the variable name is not valid.');
        break;
      }
      case 'ask_list': {
        const items = data.items ?? [];
        if (!filled(data.body)) add(node, 'write the question.');
        if (!filled(data.buttonText)) add(node, 'name the button that opens the list.');
        if (items.length === 0) add(node, 'add at least one option.');
        if (items.length > LIMITS.listItems)
          add(node, `WhatsApp allows at most ${LIMITS.listItems} options.`);
        if (items.some((item) => !filled(item.title))) add(node, 'every option needs a title.');
        if (items.some((item) => String(item.title ?? '').length > LIMITS.listTitle)) {
          add(node, `option titles can be at most ${LIMITS.listTitle} characters.`);
        }
        if (data.variable && !VARIABLE_NAME.test(data.variable)) add(node, 'the variable name is not valid.');
        break;
      }
      case 'ask_choice':
      case 'ask_date':
      case 'ask_rating': {
        const check = { ask_choice: checkChoice, ask_date: checkDate, ask_rating: checkRating }[node.type];
        for (const problem of check(data)) add(node, problem);
        if (data.variable && !VARIABLE_NAME.test(data.variable)) add(node, 'the variable name is not valid.');
        break;
      }
      case 'condition': {
        const rules = data.rules ?? [];
        if (rules.length === 0) add(node, 'add at least one rule.');
        for (const rule of rules) {
          if (!filled(rule.variable)) add(node, 'every rule needs a variable.');
          if (!CONDITION_OPERATORS.includes(rule.operator)) add(node, 'a rule has no comparison.');
        }
        break;
      }
      case 'delay': {
        const seconds = delaySeconds(data);
        if (!(seconds > 0)) add(node, 'set how long to wait.');
        if (seconds > LIMITS.delaySeconds) add(node, 'a delay can be at most 24 hours.');
        break;
      }
      case 'api_call':
        if (!HTTP_METHODS.includes(data.method)) add(node, 'choose an HTTP method.');
        if (!filled(data.url)) add(node, 'add the URL.');
        for (const mapping of data.responseMappings ?? []) {
          if (!safeName(mapping.variable)) add(node, 'a response variable name is not valid.');
        }
        break;
      case 'assign_conversation':
        if (
          data.assigneeType === 'team'
            ? !Array.isArray(data.memberIds) || !data.memberIds.length
            : !filled(data.assigneeId)
        )
          add(node, 'choose who to assign to.');
        if (data.assigneeType && !['user', 'team', 'bot'].includes(data.assigneeType))
          add(node, 'choose User, Team or Bot.');
        break;
      case 'update_contact':
        if (!(data.fields ?? []).length) add(node, 'choose at least one field to update.');
        break;
      case 'add_note':
        if (!filled(data.note)) add(node, 'write the note.');
        break;
      default:
        break;
    }
  }

  return problems;
}

function labelOf(node) {
  return node?.data?.label || String(node?.type ?? 'step').replace(/_/g, ' ');
}

function filled(value) {
  return typeof value === 'string' ? value.trim().length > 0 : value !== undefined && value !== null;
}

// =============================================================================
//  Runtime helpers
// =============================================================================

/** Lower-case, collapsed whitespace, no trailing punctuation: how a phrase is compared. */
export function norm(text) {
  return String(text ?? '')
    .toLowerCase()
    .normalize('NFKC')
    .replace(/\s+/g, ' ')
    .replace(/[\s.!?]+$/u, '')
    .trim();
}

/**
 * Does this message start this bot?
 *
 * "exact" compares the whole message, which is what a click-to-chat link with a
 * prefilled message produces. "contains" is looser and so riskier: a bot
 * triggered by "price" also answers "what is the price of shipping?".
 *
 * @returns {number} how specific the match is (the trigger's length), 0 for none
 */
export function matchTrigger(bot, text) {
  const message = norm(text);
  if (!message) return 0;

  let best = 0;
  for (const trigger of bot.triggers ?? []) {
    const phrase = norm(trigger);
    if (!phrase) continue;
    const hit = bot.matchMode === 'contains' ? message.includes(phrase) : message === phrase;
    if (hit) best = Math.max(best, phrase.length);
  }
  return best;
}

/** Read `a.b.0.c` out of an object. */
export function getPath(source, path) {
  if (!path) return source;
  const parts = String(path)
    .replace(/\[(\d+)\]/g, '.$1')
    .split('.')
    .filter(Boolean);

  let value = source;
  for (const part of parts) {
    if (value === null || value === undefined) return undefined;
    // Own properties only: `{{constructor.name}}` must not walk into a prototype.
    if (!Object.prototype.hasOwnProperty.call(Object(value), part)) return undefined;
    value = value[part];
  }
  return value;
}

/**
 * Replace `{{name}}` with the session's variables.
 *
 * An unknown variable becomes an empty string rather than the literal braces —
 * a customer should never be sent "Hello {{name}}".
 *
 * @param {string} template
 * @param {object} scope
 * @param {{ encode?: (value: string) => string }} [options]
 */
export function interpolate(template, scope, { encode } = {}) {
  if (typeof template !== 'string') return template;
  return template.replace(/\{\{\s*([a-zA-Z_][\w.[\]]*)\s*\}\}/g, (_, path) => {
    const value = getPath(scope, path);
    if (value === undefined || value === null) return '';
    const text = typeof value === 'object' ? JSON.stringify(value) : String(value);
    return encode ? encode(text) : text;
  });
}

/** Evaluate a Condition step: every rule ("all") or any rule ("any"). */
export function evaluateCondition(data, scope) {
  const rules = data?.rules ?? [];
  if (rules.length === 0) return false;

  const results = rules.map((rule) => evaluateRule(rule, scope));
  return data.match === 'any' ? results.some(Boolean) : results.every(Boolean);
}

function evaluateRule(rule, scope) {
  const raw = getPath(scope, String(rule.variable ?? '').replace(/^\{\{\s*|\s*\}\}$/g, ''));
  const left =
    raw === undefined || raw === null ? '' : String(typeof raw === 'object' ? JSON.stringify(raw) : raw);
  const right = interpolate(String(rule.value ?? ''), scope);
  const a = left.toLowerCase().trim();
  const b = right.toLowerCase().trim();

  switch (rule.operator) {
    case 'equals':
      return a === b;
    case 'not_equals':
      return a !== b;
    case 'contains':
      return a.includes(b);
    case 'not_contains':
      return !a.includes(b);
    case 'starts_with':
      return a.startsWith(b);
    case 'ends_with':
      return a.endsWith(b);
    case 'greater_than':
      return Number(left) > Number(right);
    case 'less_than':
      return Number(left) < Number(right);
    case 'is_set':
      return a.length > 0;
    case 'is_not_set':
      return a.length === 0;
    case 'matches':
      try {
        // Bounded: a pattern is written by the workspace, but a pathological one
        // must not be run against a long message.
        return new RegExp(right, 'i').test(left.slice(0, 1000));
      } catch {
        return false;
      }
    default:
      return false;
  }
}

/** A Delay step's length in seconds. */
export function delaySeconds(data) {
  const amount = Number(data?.amount ?? 0);
  const unit = { seconds: 1, minutes: 60, hours: 3600 }[data?.unit ?? 'seconds'] ?? 1;
  return Math.round(amount * unit);
}

/** Validate an answer to an Ask Text step. */
export function validateAnswer(validation, text) {
  const value = String(text ?? '').trim();
  switch (validation) {
    case 'email':
      return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value);
    case 'number':
      return value !== '' && Number.isFinite(Number(value.replace(/,/g, '')));
    case 'phone':
      return /^\+?[\d\s()-]{7,20}$/.test(value);
    default:
      return value.length > 0;
  }
}
