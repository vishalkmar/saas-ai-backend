import { z } from 'zod';

/**
 * Reports Generator request shapes (Phase 28).
 */

export const generateReportSchema = z
  .object({
    /*
     * A question, not a document. Long enough for "conversations per channel
     * per week since 1 October, excluding the playground", short enough that
     * nobody pastes a spreadsheet into it.
     */
    question: z.string().trim().min(5, 'Ask a question of at least a few words.').max(500),
    format: z.enum(['PDF', 'XLSX', 'PPTX']),
    source: z.enum(['workspace', 'database']).default('workspace'),
  })
  .strict();

export const reportIdParam = z.object({ id: z.string().uuid() }).strict();

export const listReportsQuerySchema = z
  .object({
    status: z.enum(['QUEUED', 'RUNNING', 'COMPLETED', 'FAILED']).optional(),
    limit: z.coerce.number().int().min(1).max(100).default(50),
  })
  .strict();
