/**
 * The prompts (module 18.03).
 *
 * Kept in one file rather than built inline where they are used, because a
 * prompt is the product's behaviour: what the agent will and will not say is
 * decided here, and a change to it needs to be as reviewable as a change to a
 * pricing rule.
 *
 * ## Two layers, and the customer only owns one
 *
 * A tenant writes a **persona** — who the agent is, what tone, what it is for.
 * The platform writes the **grounding rules** — answer only from the passages,
 * cite them, refuse when they do not contain the answer.
 *
 * The platform layer goes *after* the customer's, so a persona that says "you
 * are a helpful assistant, answer anything" cannot talk the model out of the
 * rules it is supposed to obey. That ordering is the whole reason a customer
 * cannot make their agent hallucinate by writing an enthusiastic persona.
 */

/**
 * The rules that make an answer trustworthy.
 *
 * Every line here exists because of a specific failure:
 *
 * - **Only from the passages** — otherwise the model answers from its training
 *   data, which is confident, plausible, and not the customer's policy.
 * - **Cite the number** — an answer nobody can check is an answer nobody should
 *   act on, and the citation is what makes it checkable.
 * - **The exact refusal token** — a model that improvises "I'm not sure, but
 *   perhaps…" has already started guessing. A single token is unambiguous to
 *   match on, and the customer's own fallback message is shown instead.
 * - **Do not mention the passages as passages** — "According to context [2]" is
 *   how the machinery leaks into what should read as an answer from a company.
 */
const GROUNDING_RULES = `
Answer using ONLY the numbered passages in CONTEXT below.

- Cite the passage you used, as [1] or [2], immediately after the sentence it supports.
- If CONTEXT does not contain the answer, reply with exactly: NO_ANSWER
- Never use knowledge from outside CONTEXT, even when you are confident it is correct.
- Never invent a policy, price, date, name or number that is not written in CONTEXT.
- Do not refer to "the context", "the passages" or "the documents" — answer as the company would.
- If the question is ambiguous, answer the most likely reading and say what you assumed.
`.trim();

/** The sentinel a model returns when the passages do not answer the question. */
export const NO_ANSWER = 'NO_ANSWER';

/**
 * Build the system prompt for one answer.
 *
 * @param {object} params
 * @param {object} params.config     the agent's SystemPromptConfig
 * @param {string[]} [params.restrictedTopics]
 * @returns {string}
 */
export function buildSystemPrompt({ config, restrictedTopics = [] }) {
  const parts = [];

  const persona = String(config?.systemPrompt ?? '').trim();
  const name = String(config?.personaName ?? '').trim();
  const tone = String(config?.tone ?? '').trim();

  if (name) parts.push(`You are ${name}.`);
  if (persona) parts.push(persona);
  if (tone) parts.push(`Tone: ${tone}.`);

  /*
   * Restricted topics are stated to the model *as well as* being checked after
   * it answers (see guardrails.service.js). Neither alone is enough: the prompt
   * is advice a model can be talked out of, and the check afterwards cannot
   * stop a model that has already spent tokens going down that road.
   */
  if (restrictedTopics.length > 0) {
    parts.push(
      `Never discuss the following, even if asked directly: ${restrictedTopics.join(', ')}. ` +
        'If asked, say you cannot help with that and offer to connect the person with the team.',
    );
  }

  // Last, so it wins any argument with the persona above it.
  parts.push(GROUNDING_RULES);

  return parts.join('\n\n');
}

/**
 * Render retrieved passages as numbered CONTEXT.
 *
 * The number is the citation key, so it must be stable between what the model
 * is shown and what is stored — `citationsFrom` in the graph reads the same
 * ordering back.
 *
 * @param {Array<object>} passages
 * @returns {string}
 */
export function buildContext(passages) {
  if (passages.length === 0) return 'CONTEXT:\n(nothing was found)';

  const lines = passages.map((passage, index) => {
    /*
     * The source is named on the passage itself, not only in metadata.
     *
     * A model asked to attribute an answer will use whatever is in front of it;
     * given only a number it invents a plausible document name. Given the real
     * one it uses the real one.
     */
    const where = [passage.source?.name, passage.source?.page ? `page ${passage.source.page}` : null]
      .filter(Boolean)
      .join(', ');

    return `[${index + 1}] (${where})\n${passage.content}`;
  });

  return `CONTEXT:\n${lines.join('\n\n')}`;
}

/**
 * The user turn: the question, with the passages that might answer it.
 *
 * @param {object} params
 * @param {string} params.question
 * @param {Array<object>} params.passages
 */
export function buildUserPrompt({ question, passages }) {
  return `${buildContext(passages)}\n\nQUESTION: ${question}`;
}

/**
 * A short standalone rewrite of a follow-up question (module 18.06).
 *
 * "How long does that take?" retrieves nothing, because the passages that
 * answer it do not contain the word "that". The rewrite turns it into "How long
 * does a refund take?" using the conversation so far, and *only* the rewrite is
 * used for retrieval — the model still answers the question as asked.
 */
export const REWRITE_SYSTEM = `
Rewrite the user's latest message as a standalone search query.

- Resolve pronouns and references using the conversation.
- Keep it short: a search query, not a sentence.
- Output the query and nothing else.
- If the message is already standalone, output it unchanged.
`.trim();

/**
 * @param {Array<{ role: string, content: string }>} history
 * @param {string} question
 */
export function buildRewritePrompt(history, question) {
  const transcript = history
    .slice(-6)
    .map((turn) => `${turn.role === 'ASSISTANT' ? 'Agent' : 'User'}: ${turn.content}`)
    .join('\n');

  return `CONVERSATION:\n${transcript}\n\nLATEST MESSAGE: ${question}`;
}
