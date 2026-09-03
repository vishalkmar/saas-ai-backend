import { z } from 'zod';

import { queryBoolean } from './query.js';

import { CHANNELS, eventKeys } from '../config/events.js';

export const listNotificationsQuerySchema = z.object({
  unreadOnly: queryBoolean(false),
  limit: z.coerce.number().int().min(1).max(100).default(50),
  /// Cursor for "load older": everything created before this instant.
  before: z.coerce.date().optional(),
});

export const markReadSchema = z.object({
  ids: z.array(z.string().uuid()).min(1).max(200),
});

export const setPreferenceSchema = z.object({
  /// An event key, or `*` for every event at once.
  eventType: z.union([z.literal('*'), z.enum(eventKeys())]),
  channel: z.enum(CHANNELS),
  enabled: z.boolean(),
});

/**
 * A webhook endpoint.
 *
 * The URL is checked again in the service — `assertDeliverableUrl` is the SSRF
 * guard, and it lives there rather than here because it must apply to every
 * path that sets a URL, not only the ones that came through this schema.
 */
export const createEndpointSchema = z.object({
  url: z.string().url().max(2000),
  events: z.array(z.string().max(120)).min(1, 'Subscribe to at least one event').max(50),
});

export const updateEndpointSchema = z.object({
  url: z.string().url().max(2000).optional(),
  events: z.array(z.string().max(120)).min(1).max(50).optional(),
  isActive: z.boolean().optional(),
});

export const endpointIdParam = z.object({ id: z.string().uuid() });
