import { createLogger } from '../lib/logger.js';

const log = createLogger('guardrails');

/**
 * Checking an answer before anybody reads it (module 18.07).
 *
 * ## Why a check exists at all when the prompt already says it
 *
 * The prompt tells the model what not to discuss, and the model usually
 * listens. "Usually" is the problem: a restricted topic is restricted because
 * saying it is a legal, commercial or safety issue for the customer, and a
 * control that works most of the time is not a control.
 *
 * The two layers fail differently, which is why both exist. The prompt is
 * advice a determined question can talk a model out of. The check afterwards
 * cannot stop the model spending tokens going down a road, but it can stop what
 * it produced from reaching anybody.
 *
 * ## What this deliberately is not
 *
 * Not a jailbreak detector, not a toxicity classifier, not a PII scrubber.
 * Those need a model of their own and belong behind their own flag. This is the
 * narrow thing a customer configures — "never discuss competitor pricing", "do
 * not give medical advice" — enforced against the text that was produced.
 */

/**
 * Words too common to match on.
 *
 * A restricted topic of "cost" would otherwise block every answer mentioning
 * price, which is most of them for a support agent. A customer who genuinely
 * wants that should write the phrase they mean.
 */
export const TOO_COMMON = new Set([
  'the', 'and', 'for', 'you', 'your', 'our', 'we', 'is', 'are', 'a', 'an', 'to', 'of', 'in', 'it',
  'this', 'that', 'with', 'as', 'be', 'or', 'not', 'can', 'do', 'how', 'what', 'when', 'why',
]);

/**
 * @typedef {object} Verdict
 * @property {boolean} allowed
 * @property {string|null} topic   which restricted topic matched
 * @property {string|null} reason
 */

/**
 * Does this text touch a restricted topic?
 *
 * @param {string} text
 * @param {string[]} restrictedTopics
 * @returns {Verdict}
 */
export function checkRestrictedTopics(text, restrictedTopics = []) {
  const haystack = String(text ?? '').toLowerCase();
  if (!haystack.trim() || restrictedTopics.length === 0) {
    return { allowed: true, topic: null, reason: null };
  }

  for (const raw of restrictedTopics) {
    const topic = String(raw ?? '').trim().toLowerCase();
    if (!topic || TOO_COMMON.has(topic)) continue;

    /*
     * A multi-word topic must appear as a phrase; a single word must appear as
     * a whole word.
     *
     * Substring matching on a single word is how "cash" blocks an answer about
     * "cashflow" and "arm" blocks "warm". The word boundary is what keeps a
     * restriction narrow enough to be usable.
     */
    if (matches(haystack, topic)) {
      return {
        allowed: false,
        topic: raw,
        reason: `The answer mentioned a restricted topic (${raw}).`,
      };
    }
  }

  return { allowed: true, topic: null, reason: null };
}

function matches(haystack, topic) {
  const escaped = topic.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  // `\b` on both ends for a single word; a phrase is matched as written, since
  // its own length makes an accidental match unlikely.
  return new RegExp(topic.includes(' ') ? escaped : `\\b${escaped}\\b`).test(haystack);
}

/**
 * The full check applied to a generated answer.
 *
 * Returns the answer to send — either the model's, or the customer's own
 * fallback message when something was caught. The caller never has to decide
 * what to substitute.
 *
 * @param {object} params
 * @param {string} params.answer
 * @param {string} params.question
 * @param {object} params.config      the agent's SystemPromptConfig
 * @returns {{ answer: string, blocked: boolean, verdict: Verdict }}
 */
export function applyGuardrails({ answer, question, config }) {
  const topics = config?.restrictedTopics ?? [];

  /*
   * The *question* is checked as well as the answer.
   *
   * A model that correctly refuses to discuss a restricted topic still often
   * says "I can't discuss competitor pricing" — which confirms the topic exists
   * and is exactly what the restriction was meant to avoid saying. Catching it
   * on the way in replaces that with the customer's own wording.
   */
  const onQuestion = checkRestrictedTopics(question, topics);
  if (!onQuestion.allowed) {
    log.info({ topic: onQuestion.topic }, 'Blocked a question on a restricted topic');
    return { answer: fallbackFor(config), blocked: true, verdict: onQuestion };
  }

  const onAnswer = checkRestrictedTopics(answer, topics);
  if (!onAnswer.allowed) {
    log.warn(
      { topic: onAnswer.topic },
      'Model produced an answer on a restricted topic; substituted the fallback',
    );
    return { answer: fallbackFor(config), blocked: true, verdict: onAnswer };
  }

  return { answer, blocked: false, verdict: onAnswer };
}

/** The customer's own wording, or a neutral default if they left it empty. */
export function fallbackFor(config) {
  const message = String(config?.fallbackMessage ?? '').trim();
  return message || "I'm not sure about that yet — let me connect you with the team.";
}
