import { z } from 'zod';

import { emailSchema } from './auth.schemas.js';

/**
 * Lead pipeline request shapes.
 *
 * The public capture schema and the admin schema are deliberately different:
 * a stranger on the marketing site may set their own contact details and
 * nothing else, while a salesperson may set ownership, stage and plan interest.
 * One shared schema would mean a form on the public internet could assign
 * itself an owner or jump the pipeline.
 */

export const LEAD_STAGES = ['NEW', 'CONTACTED', 'CONTRACT_SENT', 'SIGNED', 'ACTIVATED', 'LOST'];

const trimmed = (max) => z.string().trim().min(1).max(max);

/**
 * A company website, always as an http(s) URL (security phase).
 *
 * This was any string, and the admin console shows it as a link — so a
 * stranger could submit `javascript:…` from the public form and have it run in
 * a staff member's session on click. `acme.com` is accepted and becomes
 * `https://acme.com`; any other scheme, or credentials in the URL, is refused.
 */
export const websiteSchema = z
  .string()
  .trim()
  .max(255)
  .transform((value, ctx) => {
    if (!value) return undefined;
    const withScheme = /^[a-z][a-z0-9+.-]*:/i.test(value) ? value : `https://${value}`;
    try {
      const url = new URL(withScheme);
      if ((url.protocol === 'http:' || url.protocol === 'https:') && !url.username && !url.password && url.hostname.includes('.')) {
        return url.href;
      }
    } catch {
      /* falls through to the issue below */
    }
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Enter a website like https://example.com' });
    return z.NEVER;
  });

/** POST /v1/leads — unauthenticated, from the marketing site. */
export const publicLeadSchema = z.object({
  companyName: trimmed(160),
  contactName: trimmed(120),
  email: emailSchema,
  phone: z.string().trim().max(40).optional(),
  website: websiteSchema.optional(),
  companySize: z.string().trim().max(40).optional(),
  message: z.string().trim().max(4000).optional(),

  // Attribution, captured from the page rather than typed by the visitor.
  utmSource: z.string().trim().max(120).optional(),
  utmMedium: z.string().trim().max(120).optional(),
  utmCampaign: z.string().trim().max(120).optional(),
  interestedPlanKey: z.string().trim().max(60).optional(),

  /**
   * Honeypot. Hidden from humans by CSS, so anything that fills it in is a
   * bot. Named plausibly on purpose — `honeypot` would be skipped by any
   * scraper worth worrying about.
   */
  companyFax: z.string().max(200).optional(),
});

/** POST /v1/admin/leads — a salesperson entering a lead by hand. */
export const createLeadSchema = z.object({
  companyName: trimmed(160),
  contactName: trimmed(120),
  email: emailSchema,
  phone: z.string().trim().max(40).optional(),
  website: websiteSchema.optional(),
  companySize: z.string().trim().max(40).optional(),
  message: z.string().trim().max(4000).optional(),
  source: z.string().trim().max(80).optional(),
  ownerId: z.string().uuid().optional(),
  interestedPlanId: z.string().uuid().optional(),
  nextFollowUpAt: z.coerce.date().optional(),
});

export const updateLeadSchema = z
  .object({
    companyName: trimmed(160).optional(),
    contactName: trimmed(120).optional(),
    email: emailSchema.optional(),
    phone: z.string().trim().max(40).nullable().optional(),
    website: websiteSchema.nullable().optional(),
    companySize: z.string().trim().max(40).nullable().optional(),
    ownerId: z.string().uuid().nullable().optional(),
    interestedPlanId: z.string().uuid().nullable().optional(),
    nextFollowUpAt: z.coerce.date().nullable().optional(),
  })
  // An empty PATCH is almost always a client bug; failing loudly beats writing
  // an audit entry that records no change at all.
  .refine((body) => Object.keys(body).length > 0, { message: 'Provide at least one field to update' });

export const updateStageSchema = z.object({
  // ACTIVATED is absent by design: a lead becomes activated only as a side
  // effect of a tenant being provisioned (Phase 6), never by dragging a card.
  stage: z.enum(['NEW', 'CONTACTED', 'CONTRACT_SENT', 'SIGNED', 'LOST']),
  reason: z.string().trim().max(500).optional(),
});

export const addNoteSchema = z.object({
  body: trimmed(4000),
});

export const convertLeadSchema = z.object({
  /** Defaults to a slug derived from the company name when omitted. */
  slug: z
    .string()
    .trim()
    .toLowerCase()
    .regex(/^[a-z0-9][a-z0-9-]{1,78}[a-z0-9]$/, 'Use lowercase letters, numbers and hyphens')
    .optional(),
  name: trimmed(160).optional(),
  contactEmail: emailSchema.optional(),
  accountManagerId: z.string().uuid().optional(),
});

export const listLeadsQuerySchema = z.object({
  stage: z.enum(LEAD_STAGES).optional(),
  ownerId: z.string().uuid().optional(),
  planId: z.string().uuid().optional(),
  /** Free text across company, contact and email. */
  q: z.string().trim().max(120).optional(),
  createdFrom: z.coerce.date().optional(),
  createdTo: z.coerce.date().optional(),
  /** Only leads whose follow-up date has passed. */
  overdue: z
    .enum(['true', 'false'])
    .optional()
    .transform((v) => v === 'true'),
  stalledDays: z.coerce.number().int().min(1).max(365).optional(),
  sort: z.enum(['createdAt', 'updatedAt', 'nextFollowUpAt', 'companyName']).default('createdAt'),
  order: z.enum(['asc', 'desc']).default('desc'),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(25),
});

export const leadIdParam = z.object({
  id: z.string().uuid('Invalid lead id'),
});
