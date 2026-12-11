import { z } from 'zod';

/**
 * Keeping an agent in step with the customer's platform (2026-12-11).
 * Every shape the dashboard and the public API accept for records and syncs.
 */

const field = z.union([z.string(), z.number(), z.boolean(), z.null(), z.array(z.any()), z.record(z.any())]);

/** One record from the customer's system: their id, and what the agent should know about it. */
export const recordSchema = z
  .object({
    id: z.union([z.string().trim().min(1).max(200), z.number()]).transform(String),
    title: z.string().trim().max(300).optional(),
    content: z.string().max(50_000).optional(),
    url: z.string().trim().url().max(2_000).optional(),
    fields: z.record(field).optional(),
  })
  .strict();

const agentChoice = { agentId: z.string().uuid().optional() };

/** PUT /v1/knowledge/records */
export const pushRecordsSchema = z
  .object({ records: z.array(recordSchema).min(1, 'Send at least one record').max(200, 'At most 200 records per call'), ...agentChoice })
  .strict();

/** DELETE /v1/knowledge/records */
export const removeRecordsSchema = z
  .object({ ids: z.array(z.union([z.string().min(1).max(200), z.number()]).transform(String)).min(1).max(500), ...agentChoice })
  .strict();

export const listRecordsQuerySchema = z
  .object({
    agentId: z.string().uuid().optional(),
    syncId: z.string().uuid().optional(),
    q: z.string().trim().max(200).optional(),
    limit: z.coerce.number().int().min(1).max(200).default(50),
  })
  .strict();

const path = z
  .string()
  .trim()
  .max(120)
  .regex(/^[\w$-]+(?:\.[\w$-]+)*$/, 'Use a dotted path like data.items')
  .optional()
  .or(z.literal('').transform(() => undefined));

const column = z
  .string()
  .trim()
  .max(120)
  .regex(/^[\w$.-]+$/, 'A column name')
  .optional()
  .or(z.literal('').transform(() => undefined));

const interval = z.enum(['hourly', 'every6h', 'daily']).nullable().optional();

const urlSync = z
  .object({
    kind: z.literal('URL'),
    name: z.string().trim().min(2).max(80),
    url: z.string().trim().url().max(2_000),
    recordsPath: path,
    idField: path,
    titleField: path,
    contentField: path,
    urlField: path,
    nextField: path,
    headerName: z
      .string()
      .trim()
      .max(80)
      .regex(/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/, 'A header name like Authorization')
      .optional()
      .or(z.literal('').transform(() => undefined)),
    headerValue: z.string().max(2_000).optional(),
    interval,
    deleteMissing: z.boolean().optional(),
  })
  .strict();

const databaseSync = z
  .object({
    kind: z.literal('DATABASE'),
    name: z.string().trim().min(2).max(80),
    sql: z.string().trim().min(10).max(4_000),
    idColumn: column,
    titleColumn: column,
    contentColumn: column,
    urlColumn: column,
    interval,
    deleteMissing: z.boolean().optional(),
  })
  .strict();

export const createSyncSchema = z.discriminatedUnion('kind', [urlSync, databaseSync]);
export const previewSyncSchema = z.discriminatedUnion('kind', [
  urlSync.omit({ name: true, interval: true, deleteMissing: true }),
  databaseSync.omit({ name: true, interval: true, deleteMissing: true }),
]);

export const updateSyncSchema = z
  .object({
    name: z.string().trim().min(2).max(80).optional(),
    status: z.enum(['ACTIVE', 'PAUSED']).optional(),
    interval,
    deleteMissing: z.boolean().optional(),
    headerValue: z.string().max(2_000).optional(),
    // The same field rules as creating one; the service re-checks URL and SQL.
    config: z
      .union([
        urlSync.omit({ kind: true, name: true, interval: true, deleteMissing: true, headerValue: true }).partial().strict(),
        databaseSync.omit({ kind: true, name: true, interval: true, deleteMissing: true }).partial().strict(),
      ])
      .optional(),
  })
  .strict();

export const agentParam = z.object({ agentId: z.string().uuid() });
export const syncParam = z.object({ id: z.string().uuid() });
