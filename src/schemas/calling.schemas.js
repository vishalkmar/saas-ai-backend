import { z } from 'zod';

import { CALLING_HOURS, CALL_LANGUAGES, CALL_LIMITS, CALL_OUTCOMES, CALL_PURPOSES, CALL_TONES } from '../config/calling.js';

/** Request shapes for the calling agent (2026-12-21), both portals. */

const oneOf = (map) => z.enum(Object.keys(map));
const text = (max) => z.string().trim().max(max);
const phone = z.string().trim().min(6, 'Enter a phone number').max(30);
const hour = z.coerce.number().int().min(CALLING_HOURS.earliest).max(CALLING_HOURS.latest);

const timezone = text(60).refine((value) => {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: value });
    return true;
  } catch {
    return false;
  }
}, 'Not a time zone');

const question = z
  .object({
    key: z.string().trim().regex(/^[a-z][a-z0-9_]{0,39}$/, 'Lowercase letters, digits and _'),
    label: text(200).min(2),
  })
  .strict();

const profile = {
  name: text(40).min(2, 'Give the agent a name'),
  companyName: text(80).min(2, 'Say which company it calls for'),
  purpose: oneOf(CALL_PURPOSES),
  language: oneOf(CALL_LANGUAGES),
  voice: text(80),
  tone: oneOf(CALL_TONES),
  opening: text(500),
  instructions: text(6000),
  questions: z.array(question).max(15),
};

export const createCallingAgentSchema = z
  .object({
    name: profile.name,
    companyName: profile.companyName,
    purpose: profile.purpose.default('LEAD'),
    language: profile.language.default('hi-IN'),
    voice: profile.voice.optional(),
    tone: profile.tone.default('friendly'),
    opening: profile.opening.default(''),
    instructions: profile.instructions.default(''),
  })
  .strict();

export const updateCallingAgentSchema = z
  .object({
    ...profile,
    status: z.enum(['DRAFT', 'ACTIVE', 'PAUSED']),
    voicemailMessage: text(400).nullable(),
    transferNumber: phone.nullable().or(z.literal('')),
    recordCalls: z.boolean(),
    maxCallMinutes: z.coerce.number().int().min(1).max(30),
    windowStart: hour,
    windowEnd: hour,
    days: z.array(z.number().int().min(0).max(6)).min(1, 'Choose at least one day').max(7),
    timezone,
    maxAttempts: z.coerce.number().int().min(1).max(5),
    retryMinutes: z.coerce.number().int().min(15).max(2880),
  })
  .partial()
  .strict();

export const connectPhoneSchema = z
  .object({
    accountSid: z.string().trim().regex(/^AC[0-9a-fA-F]{32}$/, 'An Account SID starts with AC and has 34 characters'),
    authToken: z.string().trim().max(100).optional(),
    fromNumber: phone,
  })
  .strict();

const context = z
  .record(z.union([z.string().max(500), z.number(), z.boolean()]))
  .refine((value) => Object.keys(value).length <= 30, 'At most 30 details per person');

// Loose on purpose: one bad number in a list is reported and skipped by the
// service, not a reason to refuse the other nine hundred.
const listedPhone = z.string().trim().min(1, 'Enter a phone number').max(60);
const contact = z.object({ phone: listedPhone, name: text(80).optional(), context: context.optional() }).strict();

export const campaignSchema = z
  .object({
    name: text(80).min(2, 'Give the campaign a name'),
    purpose: profile.purpose.default('LEAD'),
    brief: text(4000).default(''),
    startAt: z.coerce.date().nullable().optional(),
  })
  .strict();

export const updateCampaignSchema = z
  .object({ name: text(80).min(2), purpose: profile.purpose, brief: text(4000), startAt: z.coerce.date().nullable() })
  .partial()
  .strict()
  .refine((value) => Object.keys(value).length > 0, 'Nothing to change');

export const contactsSchema = z
  .object({ contacts: z.array(contact).min(1, 'Add at least one person').max(CALL_LIMITS.contactsPerRequest) })
  .strict();

export const campaignStatusSchema = z
  .object({ status: z.enum(['RUNNING', 'PAUSED']), consent: z.boolean().optional() })
  .strict();

export const callOneSchema = contact
  .extend({ scheduledAt: z.coerce.date().optional(), consent: z.boolean() })
  .strict();

const flag = z.enum(['true', 'false']).transform((value) => value === 'true');

export const callsQuerySchema = z
  .object({
    status: z
      .enum(['QUEUED', 'DIALING', 'RINGING', 'IN_PROGRESS', 'COMPLETED', 'NO_ANSWER', 'BUSY', 'VOICEMAIL', 'FAILED', 'CANCELLED'])
      .optional(),
    outcome: oneOf(CALL_OUTCOMES).optional(),
    campaignId: z.string().uuid().optional(),
    direction: z.enum(['OUTBOUND', 'INBOUND', 'TEST']).optional(),
    converted: flag.optional(),
    q: text(80).optional(),
    limit: z.coerce.number().int().min(1).max(200).default(50),
    offset: z.coerce.number().int().min(0).default(0),
  })
  .strict();

export const markCallSchema = z
  .object({
    outcome: oneOf(CALL_OUTCOMES).optional(),
    converted: z.boolean().optional(),
    notes: text(2000).optional(),
  })
  .strict()
  .refine((value) => Object.keys(value).length > 0, 'Nothing to change');

export const startTestSchema = z
  .object({ name: text(80).optional(), context: context.optional(), campaignId: z.string().uuid().optional() })
  .strict();
export const saySchema = z.object({ text: text(1000).min(1) }).strict();
export const doNotCallSchema = z.object({ phone, reason: text(200).optional() }).strict();
export const daysQuerySchema = z.object({ days: z.coerce.number().int().min(1).max(90).default(30) }).strict();
export const idParam = z.object({ id: z.string().uuid() }).strict();
export const callIdParam = z.object({ callId: z.string().uuid() }).strict();

export const adminControlsSchema = z
  .object({
    approval: z.enum(['PENDING', 'APPROVED', 'SUSPENDED']),
    approvalNote: text(300).nullable(),
    platformNumber: phone.nullable().or(z.literal('')),
    maxConcurrent: z.coerce.number().int().min(1).max(50),
    dailyCallLimit: z.coerce.number().int().min(1).max(10_000),
    monthlyMinuteCap: z.coerce.number().int().min(0).max(1_000_000).nullable(),
    allowedPrefixes: z.array(z.string().trim().regex(/^\+[1-9]\d{0,3}$/, 'A country code like +91')).min(1).max(20),
  })
  .partial()
  .strict()
  .refine((value) => Object.keys(value).length > 0, 'Nothing to change');
