import { z } from 'zod';

/** Request shapes for a workspace's AI agents (`/v1/ai-agents`). */

const name = z.string().trim().min(2, 'Give your AI a name of at least 2 characters.').max(60);
const description = z.string().trim().max(240).optional();

export const createAgentSchema = z.object({ name, description }).strict();

export const updateAgentSchema = z
  .object({ name: name.optional(), description: z.string().trim().max(240).nullable().optional() })
  .strict()
  .refine((body) => body.name !== undefined || body.description !== undefined, {
    message: 'Nothing to change.',
  });

export const agentKeySchema = z.object({ type: z.enum(['TEST', 'LIVE']) }).strict();

export const agentIdParam = z.object({ id: z.string().uuid() });
