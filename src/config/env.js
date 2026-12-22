import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import dotenv from 'dotenv';
import { z } from 'zod';

const here = path.dirname(fileURLToPath(import.meta.url));
const backendRoot = path.resolve(here, '../..');

// Load `.env.<NODE_ENV>` first (if present) then `.env` as the fallback.
// dotenv never overwrites an already-set variable, so real process env — what
// the deploy platform injects — always wins over any file on disk.
const nodeEnv = process.env.NODE_ENV ?? 'development';
for (const file of [`.env.${nodeEnv}`, '.env']) {
  const candidate = path.join(backendRoot, file);
  if (existsSync(candidate)) dotenv.config({ path: candidate });
}

const bool = (defaultValue) =>
  z
    .enum(['true', 'false', '1', '0'])
    .default(defaultValue)
    .transform((v) => v === 'true' || v === '1');

const port = z.coerce.number().int().min(1).max(65535);

/**
 * Only variables that Phase 0–1 actually needs are `required` today. Each later
 * phase moves its own keys from the "optional" block into a required group as
 * that phase lands — a missing Cashfree key must fail the boot of a build that
 * charges cards, but must not block Phase 1 development.
 */
const schema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'staging', 'production']).default('development'),
  PORT: port.default(4000),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),

  // --- required from Phase 1 -------------------------------------------------
  DATABASE_URL: z.string().url({ message: 'DATABASE_URL must be a valid Postgres connection URL' }),
  /// Unpooled endpoint. Prisma Migrate needs it because DDL and advisory locks
  /// do not survive PgBouncer. Optional for a plain (non-pooled) Postgres.
  DIRECT_URL: z.string().url().optional(),
  TEST_DATABASE_URL: z.string().url().optional(),
  /// Apply pending migrations at boot, so deploying is just starting the
  /// server. On by default: a schema that can drift from the code it ships
  /// with is a bug waiting for its first request. Turn it off only where
  /// migrations are genuinely run by something else.
  AUTO_MIGRATE: bool('true'),

  // --- public URLs -----------------------------------------------------------
  API_PUBLIC_URL: z.string().url().default('http://localhost:4000'),
  BOT_GEOCODER_URL: z.string().url().default('https://photon.komoot.io/api/'),
  APP_PUBLIC_URL: z.string().url().default('http://localhost:5173'),
  /// Comma-separated list of browser origins allowed to call the API.
  CORS_ORIGINS: z
    .string()
    .default('http://localhost:5173')
    .transform((v) =>
      v
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean),
    ),

  // --- rate limiting ---------------------------------------------------------
  RATE_LIMIT_WINDOW_MS: z.coerce.number().int().positive().default(60_000),
  RATE_LIMIT_MAX: z.coerce.number().int().positive().default(300),

  // --- observability ---------------------------------------------------------
  SENTRY_DSN: z.string().url().optional(),
  SENTRY_TRACES_SAMPLE_RATE: z.coerce.number().min(0).max(1).default(0.1),
  /// Phase 32. Any endpoint taking `{"text": "..."}` (Slack, Google Chat, a
  /// pager bridge). Unset, alerts are logged only — see docs/operations.md.
  ALERT_WEBHOOK_URL: z.string().url().optional(),
  /// The same problem is alerted on at most once per this many minutes.
  ALERT_THROTTLE_MINUTES: z.coerce.number().int().min(1).max(1440).default(15),
  /// Bearer token for `GET /v1/health/metrics`. Unset, the endpoint is a 404:
  /// route names and error rates are not for the public internet.
  METRICS_TOKEN: z.string().min(24, 'METRICS_TOKEN must be at least 24 characters').optional(),
  /// The deployed build (a git sha or tag), stamped on every log line and
  /// alert so "which version did this?" has an answer. Set by the deploy.
  RELEASE: z.string().max(64).optional(),
  TRUST_PROXY: bool('false'),

  // --- Phase 2: auth (required from Phase 2 onwards) -------------------------
  // 32 chars is the floor, not a recommendation — generate 48 random bytes.
  JWT_ACCESS_SECRET: z.string().min(32, 'JWT_ACCESS_SECRET must be at least 32 characters'),
  JWT_REFRESH_SECRET: z.string().min(32, 'JWT_REFRESH_SECRET must be at least 32 characters'),
  ACCESS_TOKEN_TTL: z.string().default('15m'),
  REFRESH_TOKEN_TTL: z.string().default('30d'),
  /// Mixed into API-key hashes so a leaked database alone cannot forge a key.
  API_KEY_PEPPER: z.string().min(16, 'API_KEY_PEPPER must be at least 16 characters'),
  PASSWORD_RESET_TTL_MIN: z.coerce.number().int().positive().default(30),
  LOGIN_MAX_ATTEMPTS: z.coerce.number().int().positive().default(8),
  LOGIN_LOCKOUT_MIN: z.coerce.number().int().positive().default(15),

  // --- Security phase: token keys, MFA, one-time codes, bot guard -------------
  /// Optional separate signing keys per realm. Unset, each realm's key is
  /// derived from JWT_ACCESS_SECRET with HKDF, so the two never share a key
  /// either way: a staff token can never verify as a workspace token or back.
  JWT_ADMIN_ACCESS_SECRET: z.string().min(32, 'JWT_ADMIN_ACCESS_SECRET must be at least 32 characters').optional(),
  JWT_TENANT_ACCESS_SECRET: z.string().min(32, 'JWT_TENANT_ACCESS_SECRET must be at least 32 characters').optional(),
  /// Staff always need a second step at sign-in: the emailed code by default,
  /// the authenticator app once they turn it on. Production refuses `false`.
  ADMIN_MFA_REQUIRED: bool('true'),
  OTP_TTL_MIN: z.coerce.number().int().min(1).max(30).default(10),
  OTP_MAX_ATTEMPTS: z.coerce.number().int().min(1).max(10).default(5),
  /// The shortest gap between two emailed codes for the same thing.
  OTP_RESEND_SECONDS: z.coerce.number().int().min(10).max(600).default(60),
  /// Proof-of-work challenge on anonymous browser forms (sign-in, reset,
  /// contact) once a client looks automated or too busy.
  BOT_GUARD_ENABLED: bool('true'),
  /// Leading zero bits the browser must find: 16 ≈ 65k hashes, about a second.
  BOT_GUARD_DIFFICULTY: z.coerce.number().int().min(8).max(26).default(16),

  // --- Phase 7: payments -----------------------------------------------------
  CASHFREE_APP_ID: z.string().optional(),
  CASHFREE_SECRET_KEY: z.string().optional(),
  CASHFREE_ENV: z.enum(['sandbox', 'production']).default('sandbox'),
  CASHFREE_API_URL: z.string().url().default('https://sandbox.cashfree.com/pg'),
  CASHFREE_API_VERSION: z.string().default('2023-08-01'),
  CASHFREE_WEBHOOK_SECRET: z.string().optional(),

  // --- Phase 8: subscription lifecycle + scheduler ---------------------------
  /// Off by default, and deliberately so. These jobs raise invoices, charge
  /// cards and suspend customers; a developer running the API against a shared
  /// database must not start doing that by accident. Enable on exactly **one**
  /// deployment — with REDIS_URL set, so the distributed lock exists.
  SCHEDULER_ENABLED: bool('false'),
  /// Billing dates are business dates. Running "the 1st of the month" in UTC
  /// when the business operates in IST bills a day early for half the year.
  SCHEDULER_TIMEZONE: z.string().default('Asia/Kolkata'),
  /// How long after a trial ends before the first real charge is attempted.
  TRIAL_GRACE_DAYS: z.coerce.number().int().min(0).max(30).default(0),
  /// Lead time on the "your subscription renews soon" email.
  RENEWAL_REMINDER_DAYS: z.coerce.number().int().min(1).max(30).default(7),
  /// Lead time on the "your trial ends soon" email.
  TRIAL_REMINDER_DAYS: z.coerce.number().int().min(1).max(30).default(3),

  // --- usage & cost (Phase 29) -----------------------------------------------
  /// Percentage of a quota at which the customer is warned. See docs/cost-model.md.
  QUOTA_WARNING_PCT: z.coerce.number().int().min(1).max(99).default(80),
  /// A tenant whose projected monthly margin falls below this percentage raises
  /// `usage.margin_low` for the Admin team, once per tenant per month.
  MARGIN_ALERT_PCT: z.coerce.number().min(-100).max(100).default(30),
  /// Optional JSON overriding the provider rates in src/config/cost-model.js,
  /// e.g. {"models":{"nvidia/x":{"in":1200,"out":4800}},"CALL_MINUTES":150}.
  /// Paise per 1M tokens for models and embeddings; paise per unit otherwise.
  COST_RATES: z.string().optional(),

  // --- email: Brevo ----------------------------------------------------------
  // Used from Phase 2 (password reset); Phase 10 layers templates on top.
  BREVO_API_KEY: z.string().optional(),
  BREVO_SMTP_HOST: z.string().default('smtp-relay.brevo.com'),
  BREVO_SMTP_PORT: port.default(587),
  EMAIL_FROM: z.string().default('AI Agent Platform <no-reply@example.com>'),
  EMAIL_REPLY_TO: z.string().optional(),

  // --- Phase 13: storage -----------------------------------------------------
  /// `local` writes to ./storage and is refused in production; `cloudinary`
  /// requires the three credentials below. `auto` picks cloudinary when they
  /// are present and local otherwise — convenient in development, and still
  /// fatal in production if it lands on local.
  STORAGE_DRIVER: z.enum(['auto', 'local', 'cloudinary']).default('auto'),
  CLOUDINARY_CLOUD_NAME: z.string().optional(),
  CLOUDINARY_API_KEY: z.string().optional(),
  CLOUDINARY_API_SECRET: z.string().optional(),
  /// Every tenant's files live under this prefix, so one account can host more
  /// than one environment without staging uploads landing beside production.
  CLOUDINARY_FOLDER: z.string().default('agent-platform'),

  // --- Phase 13: uploads and ingestion ---------------------------------------
  /// Hard ceiling per file, whatever the plan says. Cloudinary's own free-tier
  /// limit is 10MB for images and 100MB for video; this is the platform's.
  MAX_UPLOAD_MB: z.coerce.number().int().positive().default(50),
  /// How many ingestion jobs one worker runs at once.
  INGESTION_CONCURRENCY: z.coerce.number().int().positive().max(50).default(3),
  /// A claimed job whose worker has not reported back within this window is
  /// treated as crashed and may be taken over.
  INGESTION_LEASE_MS: z.coerce
    .number()
    .int()
    .positive()
    .default(5 * 60_000),
  /// ClamAV over TCP (clamd). Unset means the built-in checks only — see
  /// src/lib/virus-scan.js for exactly what that does and does not catch.
  CLAMAV_HOST: z.string().optional(),
  CLAMAV_PORT: port.default(3310),

  // --- Phase 16: web crawler -------------------------------------------------
  /**
   * Ceilings the crawler will not exceed whatever a customer asks for.
   *
   * A crawler makes requests to somebody else's server from our IP address. If
   * one customer points it at a large site and it walks the whole thing, the
   * complaint — and the block — lands on us, not on them.
   */
  CRAWL_MAX_PAGES: z.coerce.number().int().positive().max(1000).default(300),
  CRAWL_MAX_DEPTH: z.coerce.number().int().min(0).max(5).default(5),
  /// Minimum gap between requests, raised when a site's `Crawl-delay` asks for
  /// more. One request per second is the widely accepted floor for politeness.
  CRAWL_DELAY_MS: z.coerce.number().int().min(0).default(1_000),
  CRAWL_TIMEOUT_MS: z.coerce.number().int().positive().default(20_000),
  /// 2026-12-22: pages drawn by JavaScript are opened in headless Chrome. `auto`
  /// uses BROWSER_PATH or a Chrome/Chromium/Edge found in the usual places.
  BROWSER_RENDERING: z.enum(['auto', 'off']).default('auto'),
  /// 2026-12-22: connect databases on private addresses (localhost, 10.x, …).
  /// For a developer's own machine only; refused in production.
  DATABASE_ALLOW_PRIVATE_HOSTS: bool('false'),
  BROWSER_PATH: z.string().optional(),

  // --- Phase 13: queue -------------------------------------------------------
  REDIS_URL: z.string().optional(),

  // --- Phase 18: model provider (OpenAI-compatible) --------------------------
  LLM_PROVIDER: z.string().default('nvidia'),
  LLM_BASE_URL: z.string().url().default('https://integrate.api.nvidia.com/v1'),
  LLM_API_KEY: z.string().optional(),
  LLM_TEMPERATURE: z.coerce.number().min(0).max(2).default(0.4),
  LLM_MAX_TOKENS: z.coerce.number().int().positive().default(2048),
  /// 2026-12-22: the most one request may carry, input and answer together.
  /// Groq's free tier refuses more than about 7,000; a paid tier takes far more
  /// (set 30000 or above, and the full 500-line instructions are sent).
  LLM_REQUEST_TOKEN_LIMIT: z.coerce.number().int().min(3000).default(7000),
  LLM_FIRST_TOKEN_TIMEOUT_MS: z.coerce.number().int().positive().default(15_000),
  /// Per model in the failover chain, not for the request as a whole. The
  /// chain deliberately ends in a slow last resort — measured at 42s — so one
  /// shared timeout would be either too tight for it or far too loose for the
  /// fast models ahead of it.
  LLM_TIMEOUT_MS: z.coerce.number().int().positive().default(60_000),
  /// What a customer's end user is willing to wait, across the whole chain.
  LLM_REQUEST_BUDGET_MS: z.coerce.number().int().positive().default(45_000),
  LLM_DISABLE_THINKING: bool('true'),
  /// Failover chain, highest priority first. Collected into `env.llmModels`.
  LLM_1_MODEL: z.string().optional(),
  LLM_2_MODEL: z.string().optional(),
  LLM_3_MODEL: z.string().optional(),
  LLM_4_MODEL: z.string().optional(),
  LLM_5_MODEL: z.string().optional(),

  // --- Phase 17: embeddings + vector store -----------------------------------
  EMBED_PROVIDER: z.string().default('nvidia'),
  EMBED_BASE_URL: z.string().url().default('https://integrate.api.nvidia.com/v1'),
  EMBED_API_KEY: z.string().optional(),
  EMBED_MODEL: z.string().default('nvidia/nv-embedqa-e5-v5'),
  /// Must match the model's output dimension — a mismatch only shows up as
  /// nonsense retrieval results, so it is asserted at startup in Phase 17.
  EMBED_DIM: z.coerce.number().int().positive().default(2048),
  EMBED_TIMEOUT_MS: z.coerce.number().int().positive().default(60_000),

  // --- Phase 17: retrieval ---------------------------------------------------
  /// How many passages a search returns by default.
  RAG_TOP_K: z.coerce.number().int().min(1).max(50).default(6),
  /// Below this cosine similarity a passage is not returned at all. A wrong
  /// answer with a citation is worse than "I don't know" — see
  /// docs/rag-architecture.md.
  RAG_MIN_SCORE: z.coerce.number().min(0).max(1).default(0.35),
  /// How many candidates the vector and keyword halves each fetch before they
  /// are fused. More candidates means better recall and a slower query.
  RAG_CANDIDATES: z.coerce.number().int().min(10).max(500).default(60),
  /// HNSW search breadth. Raised above pgvector's default of 40 because every
  /// query here is filtered by namespace, which discards candidates.
  RAG_EF_SEARCH: z.coerce.number().int().min(10).max(1000).default(120),
  VECTOR_DB_URL: z.string().optional(),
  VECTOR_DB_API_KEY: z.string().optional(),

  // --- Phase 15: vision + speech ---------------------------------------------
  /**
   * OCR engine.
   *
   * `local` is Tesseract, running in-process with the language data vendored —
   * no account, no network, and it is genuinely good at screenshots and scans
   * of printed text. `vision` sends the image to the model configured below,
   * which reads handwriting and messy layouts far better but costs money per
   * image. `auto` uses the vision model when it is configured and falls back
   * to Tesseract when it is not.
   */
  OCR_DRIVER: z.enum(['auto', 'local', 'vision', 'off']).default('auto'),
  OCR_LANGUAGES: z.string().default('eng'),
  /// Below this many characters, an image is treated as having no readable
  /// text and is described instead of quoted.
  OCR_MIN_CHARS: z.coerce.number().int().nonnegative().default(24),

  /// Any OpenAI-compatible chat endpoint that accepts image content parts.
  VISION_MODEL: z.string().optional(),
  VISION_BASE_URL: z.string().url().optional(),
  VISION_API_KEY: z.string().optional(),

  /// Any OpenAI-compatible `/audio/transcriptions` endpoint (Whisper and its
  /// many hosted equivalents).
  STT_MODEL: z.string().optional(),
  STT_BASE_URL: z.string().url().optional(),
  STT_API_KEY: z.string().optional(),
  STT_TIMEOUT_MS: z.coerce
    .number()
    .int()
    .positive()
    .default(10 * 60_000),

  // --- voice (Phase 21) -------------------------------------------------------

  /**
   * Spoken replies, over an OpenAI-compatible `/audio/speech` endpoint.
   *
   * Unset, calls still work: the agent answers in text and the caller is told
   * plainly that audio is off. A silent call is worse than a written one.
   */
  TTS_MODEL: z.string().optional(),
  TTS_BASE_URL: z.string().url().optional(),
  TTS_API_KEY: z.string().optional(),
  TTS_VOICE: z.string().default('alloy'),
  /*
   * Far shorter than the transcription timeout. This is a person waiting on a
   * call with nothing to look at — thirty seconds of silence is a hang-up.
   */
  TTS_TIMEOUT_MS: z.coerce.number().int().positive().default(20_000),

  /** How long a voice session may sit idle before it is closed and billed. */
  VOICE_SESSION_TTL_MS: z.coerce
    .number()
    .int()
    .positive()
    .default(15 * 60_000),

  /**
   * Longest single utterance accepted, in seconds.
   *
   * A bound on what one request can cost: transcription is priced per second of
   * audio, and without this a client can post an hour of it.
   */
  VOICE_MAX_UTTERANCE_SECONDS: z.coerce.number().int().positive().default(120),

  /**
   * Whether calls are recorded, and what the caller is told before they are.
   *
   * Off by default, deliberately. Recording somebody without telling them is
   * illegal in much of the world and always a betrayal; making a customer turn
   * it on means somebody decided to.
   */
  VOICE_RECORDING_ENABLED: bool('false'),

  // --- telephony (module 21.01) ----------------------------------------------

  /**
   * The telephony provider, when there is one.
   *
   * `webrtc` is the browser path and needs nothing. A PSTN provider needs an
   * account, a purchased number and — in India — business KYC, so it stays off
   * until somebody has done that.
   */
  TELEPHONY_PROVIDER: z.enum(['none', 'twilio']).default('none'),
  TELEPHONY_ACCOUNT_SID: z.string().optional(),
  TELEPHONY_AUTH_TOKEN: z.string().optional(),
  TELEPHONY_NUMBER: z.string().optional(),
  /**
   * Which agent answers that number.
   *
   * Named explicitly because a phone call carries no workspace: anything
   * inferred here ("the default agent") would eventually connect one company's
   * caller to another company's agent, trained on another company's documents.
   */
  TELEPHONY_AGENT_ID: z.string().uuid().optional(),

  /**
   * ffmpeg, for video: the audio track has to come out before it can be
   * transcribed, and keyframes before they can be described.
   *
   * Detected on PATH when unset. Deliberately not bundled — `ffmpeg-static` is
   * an 80MB binary per platform, and a deployment that wants video can install
   * the package its distribution already ships. Without it, video uploads fail
   * with a message saying exactly that.
   */
  FFMPEG_PATH: z.string().optional(),
  FFPROBE_PATH: z.string().optional(),
  /// How many stills to describe from a video, spread across its duration.
  VIDEO_KEYFRAMES: z.coerce.number().int().min(0).max(20).default(4),
  /// Hard ceiling on media length whatever the plan says, in minutes.
  MAX_MEDIA_MINUTES: z.coerce.number().int().positive().default(180),

  // --- Phase 30: encryption --------------------------------------------------
  /// 32-byte key, base64-encoded, used for AES-256-GCM field encryption.
  FIELD_ENCRYPTION_KEY: z.string().optional(),
});

/**
 * `.env` files carry blank placeholders (`SENTRY_DSN=`) for keys a later phase
 * will fill in. An empty string is "not configured", not "configured with an
 * empty value" — without this, every unfilled placeholder fails its own
 * type check and blocks boot.
 */
const rawEnv = Object.fromEntries(
  Object.entries(process.env).filter(([, value]) => value !== undefined && value !== ''),
);

/*
 * RELEASE from the platform when the deploy did not set it (Phase 32). Every
 * common host exposes the commit it built from under its own name; reading
 * them means the build is identified on whichever host is chosen, with nothing
 * to remember to configure.
 */
rawEnv.RELEASE ??= [
  'RENDER_GIT_COMMIT',
  'RAILWAY_GIT_COMMIT_SHA',
  'SOURCE_VERSION', // Heroku
  'FLY_IMAGE_REF',
  'K_REVISION', // Cloud Run
  'GIT_COMMIT',
]
  .map((name) => rawEnv[name])
  .find(Boolean)
  ?.slice(0, 64);

const parsed = schema.safeParse(rawEnv);

if (!parsed.success) {
  const issues = parsed.error.issues
    .map((i) => `  • ${i.path.join('.') || '(root)'}: ${i.message}`)
    .join('\n');
  // Deliberately not the logger: the logger itself is configured from env.
  console.error(`\nInvalid environment configuration:\n${issues}\n`);
  console.error('See backend/.env.example for the full list of variables.\n');
  process.exit(1);
}

/**
 * The LLM failover chain, collapsed from LLM_1_MODEL…LLM_5_MODEL into an
 * ordered array with the gaps removed, so Phase 18 iterates a list instead of
 * probing five numbered variables.
 */
const llmModels = [1, 2, 3, 4, 5]
  .map((n) => parsed.data[`LLM_${n}_MODEL`])
  .filter((model) => typeof model === 'string' && model.length > 0);

/**
 * What production refuses to start without (module 30.06).
 *
 * Each of these has a development default that is fine on a laptop and a
 * hole on the internet: credentials stored in the clear, a CORS list that
 * trusts localhost, a rate limiter keyed on the proxy's address. Failing at
 * boot puts the fix in front of whoever is deploying, before any customer data
 * exists to be exposed.
 */
export function productionProblems(config) {
  if (config.NODE_ENV !== 'production') return [];
  const problems = [];

  if (!config.FIELD_ENCRYPTION_KEY) {
    problems.push(
      'FIELD_ENCRYPTION_KEY is required: integration credentials and webhook secrets are encrypted with it.',
    );
  }
  if ((config.CORS_ORIGINS ?? []).some((origin) => /localhost|127\.0\.0\.1/.test(origin))) {
    problems.push('CORS_ORIGINS must not include localhost in production.');
  }
  if (!config.TRUST_PROXY) {
    problems.push(
      'TRUST_PROXY must be true behind Cloudflare, or every client shares one rate limit and HTTPS cannot be enforced.',
    );
  }
  if (config.JWT_ACCESS_SECRET && config.JWT_ACCESS_SECRET === config.JWT_REFRESH_SECRET) {
    problems.push('JWT_ACCESS_SECRET and JWT_REFRESH_SECRET must differ.');
  }

  // Security phase: a secret that is long but guessable is not a secret.
  const secrets = {
    JWT_ACCESS_SECRET: 32,
    JWT_REFRESH_SECRET: 32,
    JWT_ADMIN_ACCESS_SECRET: 32,
    JWT_TENANT_ACCESS_SECRET: 32,
    API_KEY_PEPPER: 32,
    FIELD_ENCRYPTION_KEY: 32,
  };
  for (const [name, minLength] of Object.entries(secrets)) {
    const problem = weakSecret(config[name], minLength);
    if (problem) problems.push(`${name} ${problem}`);
  }
  const keys = ['JWT_ACCESS_SECRET', 'JWT_ADMIN_ACCESS_SECRET', 'JWT_TENANT_ACCESS_SECRET', 'API_KEY_PEPPER']
    .map((name) => config[name])
    .filter(Boolean);
  if (new Set(keys).size !== keys.length) {
    problems.push('JWT_*_SECRET and API_KEY_PEPPER must all be different values.');
  }
  if (config.DATABASE_ALLOW_PRIVATE_HOSTS) {
    problems.push('DATABASE_ALLOW_PRIVATE_HOSTS must be off in production: customers could reach this server’s own network.');
  }
  if (config.ADMIN_MFA_REQUIRED === false) {
    problems.push('ADMIN_MFA_REQUIRED must stay true in production: every staff sign-in needs a second step.');
  }
  return problems;
}

const PLACEHOLDER = /change.?me|replace|example|placeholder|secret123|password|your[-_]|xxxx|test[-_]/i;

/**
 * Why a secret is weak, or null. Unset optional secrets are not judged here.
 * Low variety catches `aaaa…` and a repeated word; the placeholder list
 * catches the value copied from `.env.example` and never changed.
 */
export function weakSecret(value, minLength) {
  if (!value) return null;
  if (value.length < minLength) return `must be at least ${minLength} characters.`;
  if (new Set(value).size < 12) return 'has too little variety to be random; generate one (openssl rand -base64 48).';
  if (PLACEHOLDER.test(value)) return 'looks like a placeholder; generate a real random value.';
  return null;
}

const productionIssues = productionProblems(parsed.data);
if (productionIssues.length > 0) {
  const list = productionIssues.map((p) => `  • ${p}`).join('\n');
  // Deliberately not the logger, as above.
  console.error(`\nRefusing to start in production:\n${list}\n`);
  process.exit(1);
}

export const env = Object.freeze({ ...parsed.data, llmModels });

export const isProduction = env.NODE_ENV === 'production';
export const isTest = env.NODE_ENV === 'test';
export const isDevelopment = env.NODE_ENV === 'development';

/**
 * Assert that a later phase's variables are present before using that phase's
 * feature. Call this at the top of the service that needs them, so a missing
 * key fails loudly at the seam that needs it instead of somewhere downstream.
 *
 * @param {string} feature human-readable feature name, used in the error
 * @param {string[]} keys env keys that must be set
 */
export function requireEnv(feature, keys) {
  const missing = keys.filter((k) => !env[k]);
  if (missing.length > 0) {
    throw new Error(`${feature} is not configured — missing env: ${missing.join(', ')}`);
  }
}
