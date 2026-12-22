import { z } from 'zod';

/**
 * Persona configuration request shapes (Phase 19).
 *
 * The bounds here are about what a *request* may contain. What makes a
 * configuration unworkable — a restricted topic so common it blocks every
 * answer, a topic the persona itself mentions — is checked in
 * `prompt-config.service.js`, because that needs the other fields to decide and
 * because the message it produces is advice rather than "invalid input".
 */

const uuid = z.string().uuid();

/**
 * The persona fields.
 *
 * Every one is optional so the editor can PATCH a single field as somebody
 * types, rather than round-tripping the whole document and racing another
 * editor in the same workspace.
 */
const personaFields = {
  personaName: z.string().trim().min(1).max(60),
  /*
   * Short on purpose. A tone of several sentences competes with the question
   * for the model's attention and produces answers that are more about the
   * voice than about the answer — measured in Phase 18, and said plainly in the
   * in-product guidance.
   */
  tone: z.string().trim().max(60).nullable(),
  // 2026-12-22: room for the recommended 500-line instructions and more.
  systemPrompt: z.string().trim().min(1).max(40000),
  fallbackMessage: z.string().trim().min(1).max(1000),
  /*
   * Twenty is generous for a real restriction list. Beyond that a customer is
   * not restricting topics, they are writing a blocklist — which this is not,
   * and which would make every answer slower for no benefit they can measure.
   */
  restrictedTopics: z.array(z.string().trim().min(1).max(80)).max(20),
  languages: z.array(z.string().trim().min(2).max(12)).min(1).max(20),

  // --- advanced -------------------------------------------------------------

  /*
   * Capped below 1. Above about 0.6 the agent starts rephrasing documents
   * rather than quoting them; at 1 it invents. The ceiling is a guard rail on a
   * setting whose downside a customer cannot easily see.
   */
  temperature: z.coerce.number().min(0).max(1),
  maxTokens: z.coerce.number().int().min(64).max(4096),
  topK: z.coerce.number().int().min(1).max(20),
  scoreThreshold: z.coerce.number().min(0).max(1),
};

export const saveDraftSchema = z
  .object(Object.fromEntries(Object.entries(personaFields).map(([key, value]) => [key, value.optional()])))
  .strict()
  .refine((body) => Object.keys(body).length > 0, {
    message: 'Nothing to save.',
  });

export const agentIdParam = z.object({ id: uuid }).strict();

export const versionParam = z
  .object({
    id: uuid,
    // Version 0 is the draft and is not something to roll back to.
    version: z.coerce.number().int().min(1),
  })
  .strict();

/**
 * Trying a configuration before publishing it (module 19.04).
 *
 * `config` is an *unsaved* draft — the editor previews what is on screen, not
 * what was last saved, because the gap between the two is exactly where a
 * customer loses confidence in a preview.
 */
export const previewSchema = z
  .object({
    question: z.string().trim().min(1).max(4000),
    config: z.object(Object.fromEntries(
      Object.entries(personaFields).map(([key, value]) => [key, value.optional()]),
    )).strict().optional(),
    /** false renders the prompt without spending a model call. */
    run: z.boolean().default(true),
  })
  .strict();
