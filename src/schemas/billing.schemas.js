import { z } from 'zod';

/** Money is always an integer in minor units — see docs/schema.md §1. */
const minorAmount = z.coerce
  .number()
  .int('Amounts must be whole paise — send 999900 for ₹9,999.00')
  .min(1)
  .max(1_000_000_000_00);

const reason = z.string().trim().min(3, 'Give a reason — it is recorded in the audit log').max(500);

export const listInvoicesQuerySchema = z.object({
  tenantId: z.string().uuid().optional(),
  status: z.enum(['DRAFT', 'OPEN', 'PAID', 'PARTIALLY_PAID', 'OVERDUE', 'VOID', 'REFUNDED']).optional(),
  type: z.enum(['SETUP_FEE', 'SUBSCRIPTION', 'OVERAGE', 'ONE_OFF', 'CREDIT_NOTE']).optional(),
  q: z.string().trim().max(120).optional(),
  issuedFrom: z.coerce.date().optional(),
  issuedTo: z.coerce.date().optional(),
  sort: z.enum(['issuedAt', 'dueAt', 'totalMinor', 'createdAt']).default('issuedAt'),
  order: z.enum(['asc', 'desc']).default('desc'),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(25),
});

export const createInvoiceSchema = z.object({
  tenantId: z.string().uuid(),
  type: z.enum(['ONE_OFF', 'OVERAGE', 'CREDIT_NOTE']).default('ONE_OFF'),
  lineItems: z
    .array(
      z.object({
        description: z.string().trim().min(1).max(200),
        quantity: z.coerce.number().int().min(1).max(100_000).default(1),
        unitAmountMinor: minorAmount,
      }),
    )
    .min(1, 'An invoice needs at least one line'),
  taxRateBps: z.coerce.number().int().min(0).max(10_000).optional(),
  discountMinor: z.coerce.number().int().min(0).default(0),
  dueAt: z.coerce.date().optional(),
  notes: z.string().trim().max(1000).optional(),
});

export const manualPaymentSchema = z.object({
  amountMinor: minorAmount,
  /** Bank reference, cheque number, UTR — whatever proves it arrived. */
  reference: z.string().trim().min(3, 'Record the bank or cheque reference').max(120),
  note: z.string().trim().max(500).optional(),
});

export const refundSchema = z.object({
  /** Omit for a full refund of what remains. */
  amountMinor: minorAmount.optional(),
  reason,
});

export const voidInvoiceSchema = z.object({ reason });

export const invoiceIdParam = z.object({
  id: z.string().uuid('Invalid invoice id'),
});

export const paymentIdParam = z.object({
  id: z.string().uuid('Invalid payment id'),
});
