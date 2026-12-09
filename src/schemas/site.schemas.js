import { z } from 'zod';

/**
 * Site Configuration (Phase 41). Every field optional on update: the screen
 * saves one section at a time.
 */
const text = (max) => z.string().trim().max(max);

export const updateSiteSchema = z
  .object({
    company: z
      .object({
        name: text(120).min(1, 'A company name is required'),
        productName: text(80).min(1, 'A product name is required'),
        tagline: text(240),
      })
      .partial()
      .strict()
      .optional(),
    contact: z
      .object({
        email: z.string().trim().email('That is not an email address').max(200).or(z.literal('')),
        phone: text(40),
        whatsapp: z
          .string()
          .trim()
          .regex(/^\d{8,15}$/, 'Digits only, with the country code, e.g. 919540792427')
          .or(z.literal('')),
        address: text(300),
      })
      .partial()
      .strict()
      .optional(),
    theme: z
      .object({
        brandColor: z.string().regex(/^#[0-9a-fA-F]{6}$/, 'Use a six-digit hex colour, like #4F46E5'),
      })
      .strict()
      .optional(),
    legal: z
      .object({ privacy: text(60_000), terms: text(60_000), refund: text(60_000) })
      .partial()
      .strict()
      .optional(),
  })
  .strict()
  .refine((value) => Object.keys(value).length > 0, { message: 'Nothing to change' });

/** A logo, as a data URL from the browser: PNG, JPEG or WebP, at most 512 KB. */
/** privacy | terms | refund. */
export const legalSlugParam = z.object({ slug: z.enum(['privacy', 'terms', 'refund']) }).strict();

export const siteLogoSchema = z
  .object({
    dataUrl: z
      .string()
      .max(720_000, 'The logo must be 512 KB or smaller')
      .regex(/^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/, 'Upload a PNG, JPEG or WebP image'),
  })
  .strict();
