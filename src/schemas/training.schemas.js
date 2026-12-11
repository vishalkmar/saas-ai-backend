import { z } from 'zod';

import { LIMITS } from '../lib/qa-match.js';

/** Agent training request shapes (2026-11-18): trained answers and live APIs. */

export const agentParam = z.object({ agentId: z.string().uuid() }).strict();
export const answerParam = z.object({ agentId: z.string().uuid(), id: z.string().uuid() }).strict();

const status = z.enum(['DRAFT', 'PUBLISHED']);
const question = z.string().trim().min(1, 'Write the question.').max(LIMITS.question);
const answer = z.string().trim().min(1, 'Write the answer.').max(LIMITS.answer);
const variations = z.array(z.string().trim().max(LIMITS.question)).max(LIMITS.variations);

export const listAnswersQuery = z
  .object({
    status: status.optional(),
    search: z.string().trim().max(100).optional(),
    limit: z.coerce.number().int().min(1).max(200).default(50),
    offset: z.coerce.number().int().min(0).max(100_000).default(0),
  })
  .strict();

export const createAnswerSchema = z
  .object({ question, answer, variations: variations.default([]), status: status.optional() })
  .strict();

export const updateAnswerSchema = z
  .object({
    question: question.optional(),
    answer: answer.optional(),
    variations: variations.optional(),
    status: status.optional(),
  })
  .strict()
  .refine((value) => Object.keys(value).length > 0, 'Nothing to change.');

export const setStatusSchema = z
  .object({
    ids: z.array(z.string().uuid()).min(1).max(LIMITS.perImport).optional(),
    allDrafts: z.boolean().optional(),
    status,
  })
  .strict()
  .refine((value) => value.allDrafts || value.ids?.length, 'Choose which answers to change.');

export const bulkTextSchema = z
  .object({ text: z.string().min(1, 'Paste some questions and answers.').max(2_000_000) })
  .strict();

export const importQuery = z
  .object({ filename: z.string().trim().min(1).max(150).default('answers.csv') })
  .strict();

export const testQuestionSchema = z
  .object({ question: z.string().trim().min(1).max(LIMITS.question) })
  .strict();

// --- Live APIs ----------------------------------------------------------------

export const liveApiParam = z.object({ agentId: z.string().uuid(), id: z.string().uuid() }).strict();

const liveParam = z
  .object({
    name: z.string().trim().min(1).max(40),
    description: z.string().trim().max(200).optional(),
    required: z.boolean().optional(),
    example: z.string().trim().max(100).optional(),
  })
  .strict();
const liveHeader = z.object({ key: z.string().trim().min(1).max(100), value: z.string().max(4000) }).strict();

const liveFields = {
  name: z.string().trim().min(1, 'Name the API.').max(60),
  description: z.string().trim().min(10, 'Describe when the agent should use it.').max(500),
  url: z.string().trim().min(1).max(2000),
  params: z.array(liveParam).max(10),
  headers: z.array(liveHeader).max(10),
  responsePath: z.string().trim().max(200).nullable(),
};

export const createLiveApiSchema = z
  .object({
    ...liveFields,
    params: liveFields.params.default([]),
    headers: liveFields.headers.default([]),
    responsePath: liveFields.responsePath.optional(),
  })
  .strict();

export const updateLiveApiSchema = z
  .object({
    name: liveFields.name.optional(),
    description: liveFields.description.optional(),
    url: liveFields.url.optional(),
    params: liveFields.params.optional(),
    headers: liveFields.headers.optional(),
    responsePath: liveFields.responsePath.optional(),
    enabled: z.boolean().optional(),
  })
  .strict()
  .refine((value) => Object.keys(value).length > 0, 'Nothing to change.');

export const testLiveApiSchema = z
  .object({
    values: z.record(z.string().max(40), z.string().max(200)).default({}),
    question: z.string().trim().max(2000).optional(),
  })
  .strict();
