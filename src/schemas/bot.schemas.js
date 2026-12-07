import { z } from 'zod';

import { HTTP_METHODS, LIMITS } from '../lib/bot-flow.js';

/**
 * Bot request shapes (Phase 38).
 *
 * The flow itself is checked loosely here — ids, types and sizes — and
 * properly by `checkStructure`/`checkPublishable` in lib/bot-flow.js, which can
 * say *which step* is wrong in words a person can act on. A zod path like
 * `nodes.14.data.buttons.2.title` is not that.
 */

const channelType = z.enum(['WHATSAPP', 'WEB_WIDGET', 'TELEGRAM']);
const trigger = z.string().trim().min(1).max(500);

export const botIdParam = z.object({ id: z.string().uuid() }).strict();
export const sessionIdParam = z.object({ id: z.string().uuid(), sessionId: z.string().uuid() }).strict();

export const listBotsQuery = z
  .object({
    search: z.string().trim().max(100).optional(),
    channel: channelType.optional(),
    status: z.enum(['DRAFT', 'PUBLISHED']).optional(),
  })
  .strict();

const settings = {
  name: z.string().trim().min(1, 'Name the bot.').max(80),
  channelType,
  triggerType: z.enum(['KEYWORD', 'DEFAULT']),
  triggers: z.array(trigger).max(20, 'At most 20 trigger phrases.'),
  matchMode: z.enum(['exact', 'contains']),
  allChannels: z.boolean(),
  integrationIds: z.array(z.string().uuid()).max(50),
  completionWaitMinutes: z.coerce
    .number()
    .int()
    .min(1, 'Wait at least a minute.')
    .max(1440, 'Wait at most 24 hours (1440 minutes).'),
};

export const createBotSchema = z
  .object({
    ...settings,
    triggerType: settings.triggerType.default('KEYWORD'),
    triggers: settings.triggers.default([]),
    matchMode: settings.matchMode.default('exact'),
    allChannels: settings.allChannels.default(true),
    integrationIds: settings.integrationIds.default([]),
    completionWaitMinutes: settings.completionWaitMinutes.default(1),
  })
  .strict();

export const updateBotSchema = z
  .object(Object.fromEntries(Object.entries(settings).map(([key, schema]) => [key, schema.optional()])))
  .strict()
  .refine((value) => Object.keys(value).length > 0, { message: 'Nothing to change.' });

const node = z
  .object({
    id: z.string().min(1).max(64),
    type: z.string().min(1).max(40),
    position: z.object({ x: z.number(), y: z.number() }).passthrough(),
    data: z.record(z.unknown()).default({}),
  })
  .passthrough();

const edge = z
  .object({
    id: z.string().max(200).optional(),
    source: z.string().min(1).max(64),
    sourceHandle: z.string().max(80).nullable().optional(),
    target: z.string().min(1).max(64),
  })
  .passthrough();

export const saveFlowSchema = z
  .object({
    flow: z.object({
      nodes: z.array(node).max(LIMITS.nodes),
      edges: z.array(edge).max(LIMITS.edges),
    }),
  })
  .strict();

const pair = z.object({ key: z.string().max(512), value: z.string().max(2048) });

/** "Test API" in the API Call dialog: the step's settings plus sample variables. */
export const testApiSchema = z
  .object({
    method: z.enum(HTTP_METHODS),
    url: z.string().trim().min(1, 'Enter the URL.').max(2048),
    headers: z.array(pair).max(30).default([]),
    params: z.array(pair).max(30).default([]),
    body: z.string().max(20_000).default(''),
    // Nested, as the runtime's scope is: `{ contact: { name } }` fills {{contact.name}}.
    variables: z
      .record(z.unknown())
      .refine((value) => JSON.stringify(value).length <= 20_000, 'Sample values are too large.')
      .default({}),
  })
  .strict();

const testMessage = z
  .object({
    text: z.string().max(4096).default(''),
    replyId: z.string().max(200).nullable().optional(),
    location: z
      .object({ latitude: z.number().min(-90).max(90), longitude: z.number().min(-180).max(180) })
      .optional(),
    media: z
      .object({
        kind: z.enum(['image', 'video', 'audio', 'document']),
        id: z.string().max(200).optional(),
        filename: z.string().max(150).optional(),
        mimeType: z.string().max(100).optional(),
      })
      .strict()
      .optional(),
  })
  .strict();

export const startTestSchema = z.object({ text: z.string().max(4096).default('') }).strict();
export const replyTestSchema = testMessage;

export const sessionsQuery = z
  .object({
    limit: z.coerce.number().int().min(1).max(200).default(50),
    tests: z
      .enum(['true', 'false'])
      .optional()
      .transform((value) => value === 'true'),
  })
  .strict();
