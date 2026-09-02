/**
 * What to tell a customer who is about to write a persona (module 19.07).
 *
 * ## Why this lives in the backend
 *
 * Every rule here describes something the platform *actually does* — the
 * grounding rules that are appended after the persona, the restricted-topic
 * check that runs twice, the fallback that is shown when retrieval finds
 * nothing. Written into the UI as prose, it would drift the first time one of
 * those behaviours changed, and the customer would be reading advice about a
 * product that no longer works that way.
 *
 * Served from the same place the behaviour is implemented, it is at least in
 * the same repository as the thing it describes, and the phase that changes a
 * behaviour is the phase that has to change the sentence.
 *
 * ## Why it is opinionated
 *
 * The people writing these are running a business, not tuning a model. Left
 * with an empty box they write "be helpful and professional", which does
 * nothing, and then conclude the agent is bad. The examples below are the
 * product telling them what actually changes an answer.
 */

/**
 * @typedef {object} GuidanceSection
 * @property {string} title
 * @property {string} body
 * @property {Array<{ good: string, bad: string, why: string }>} [examples]
 */

/** @type {GuidanceSection[]} */
export const PROMPT_GUIDANCE = [
  {
    title: 'Say who the agent is, not how it should behave',
    body:
      'Your agent already answers only from your documents, cites its sources and refuses when it ' +
      'does not know — those rules are added automatically and cannot be switched off. What it ' +
      'cannot know is who it is working for. Spend your words on that.',
    examples: [
      {
        bad: 'You are a helpful and professional assistant. Always be polite and accurate.',
        good:
          'You are the support assistant for Northwind Tools, a UK supplier of workshop machinery. ' +
          'Most people asking are trade customers who already own the equipment.',
        why: 'The first sentence changes nothing — the agent was already going to do that. The second tells it who is asking, which changes what a good answer looks like.',
      },
    ],
  },
  {
    title: 'Name the audience',
    body:
      'The same answer is right or wrong depending on who reads it. Tell the agent whether it is ' +
      'talking to customers, staff, resellers or the public, and what they already know.',
    examples: [
      {
        bad: 'Answer questions about our products.',
        good:
          'You are answering questions from installers who are on site with the customer. They ' +
          'know the product range; they need the specific figure, not an introduction to it.',
        why: '"On site" tells the agent to be brief. "They know the range" tells it to skip the preamble.',
      },
    ],
  },
  {
    title: 'Say what to do when it cannot answer',
    body:
      'The agent refuses rather than guessing whenever your documents do not cover a question. ' +
      'Your fallback message is what the person actually reads at that moment, so write it as your ' +
      'company would — including where to go next.',
    examples: [
      {
        bad: 'I do not know.',
        good:
          'I do not have that in my notes. Our team can help — email support@northwind.example or ' +
          'call 0161 496 0000, weekdays 9–5.',
        why: 'A dead end makes the agent look broken. A route onwards makes a refusal useful.',
      },
    ],
  },
  {
    title: 'Restricted topics are a hard stop, so keep them narrow',
    body:
      'Anything you list here is blocked in both directions: the agent will not raise it, and a ' +
      'question that mentions it is answered with your fallback message without going any further. ' +
      'Use whole phrases. A single common word will block far more than you expect.',
    examples: [
      {
        bad: 'price',
        good: 'competitor pricing',
        why: '"price" blocks nearly every answer a support agent gives. The phrase blocks the thing you actually meant.',
      },
    ],
  },
  {
    title: 'Tone is a nudge, not a personality',
    body:
      'One or two words — "brisk", "warm", "formal". Long tone instructions compete with the ' +
      'question for the model’s attention and tend to produce answers that are more about the ' +
      'voice than about the answer.',
  },
  {
    title: 'Test it before you publish',
    body:
      'Preview runs your draft against your real documents and shows you the answer, the sources it ' +
      'used and every step it took. Try the three questions you are asked most, and one you know is ' +
      'not covered — the second kind is where a persona usually goes wrong.',
  },
];

/**
 * Things worth telling a customer about *their own* draft.
 *
 * Deliberately warnings, not errors: they are heuristics, and a customer who
 * knows their business better than a rule of thumb should be able to publish
 * anyway. Only the checks in `prompt-config.service.js` block a save, and those
 * block things that genuinely cannot work.
 */
export const DRAFT_HINTS = [
  {
    key: 'prompt_too_short',
    /** @param {object} draft */
    test: (draft) => String(draft.systemPrompt ?? '').trim().length < 40,
    message:
      'This prompt is very short. Say who the agent works for and who is asking — that is what ' +
      'changes its answers.',
  },
  {
    key: 'prompt_restates_the_rules',
    test: (draft) =>
      /\b(only|do not|don't|never)\b[^.]*\b(document|context|source|passage|invent|make up)\b/i.test(
        String(draft.systemPrompt ?? ''),
      ),
    message:
      'You do not need to tell the agent to stick to your documents — that rule is always applied, ' +
      'after your prompt, and cannot be overridden. Use the space to describe your business instead.',
  },
  {
    key: 'no_fallback_route',
    test: (draft) => {
      const fallback = String(draft.fallbackMessage ?? '');
      return fallback.trim().length > 0 && !/@|\d{4}|http|team|support|contact/i.test(fallback);
    },
    message:
      'Your fallback message does not point anywhere. Adding an email, a number or "our team can ' +
      'help" turns a dead end into a next step.',
  },
  {
    key: 'tone_is_an_essay',
    test: (draft) => String(draft.tone ?? '').trim().split(/\s+/).filter(Boolean).length > 4,
    message: 'Tone works best as a word or two. Longer instructions tend to crowd out the answer.',
  },
  {
    key: 'high_temperature',
    test: (draft) => Number(draft.temperature) > 0.6,
    message:
      'Above about 0.6 the agent starts rephrasing your documents rather than quoting them, which ' +
      'makes answers less predictable and harder to check.',
  },
];

/**
 * Run the hints over a draft.
 *
 * @param {object} draft
 * @returns {Array<{ key: string, message: string }>}
 */
export function hintsFor(draft) {
  return DRAFT_HINTS.filter((hint) => {
    try {
      return hint.test(draft);
    } catch {
      // A hint that throws is a broken hint, not a broken draft.
      return false;
    }
  }).map(({ key, message }) => ({ key, message }));
}
