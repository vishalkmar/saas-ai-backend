import { z } from 'zod';

/**
 * How far back a revenue view looks.
 *
 * Capped at 36 months because these queries scan invoices without a date-bucket
 * index — an unbounded `months` is a full table scan somebody can trigger from
 * a query string.
 */
export const revenueQuerySchema = z.object({
  months: z.coerce.number().int().min(1).max(36).default(12),
  churnDays: z.coerce.number().int().min(7).max(365).default(30),
});

/**
 * The admin invoice export.
 *
 * Deliberately reuses the same filters as the list endpoint, so what you export
 * is exactly what you were looking at. An export that silently ignores the
 * filter is how a finance team ends up reconciling the wrong rows.
 */
export const exportInvoicesQuerySchema = z.object({
  tenantId: z.string().uuid().optional(),
  status: z.enum(['DRAFT', 'OPEN', 'PAID', 'PARTIALLY_PAID', 'OVERDUE', 'VOID', 'REFUNDED']).optional(),
  type: z.enum(['SETUP_FEE', 'SUBSCRIPTION', 'OVERAGE', 'ONE_OFF', 'CREDIT_NOTE']).optional(),
  q: z.string().trim().max(120).optional(),
  issuedFrom: z.coerce.date().optional(),
  issuedTo: z.coerce.date().optional(),
  /// A hard ceiling on the export. Streaming an unbounded result set through
  /// `res.write` is possible; letting one request pull every invoice the
  /// company has ever issued is not something to enable by accident.
  limit: z.coerce.number().int().min(1).max(10_000).default(5_000),
});
