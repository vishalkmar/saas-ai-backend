import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import dotenv from 'dotenv';

/**
 * Vitest global setup.
 *
 * Runs before `src/config/env.js` is imported by any test, so it can guarantee
 * the values that module validates.
 *
 * ## The test environment is built here, not inherited
 *
 * This file deliberately does **not** call `dotenv.config()`. Loading `.env`
 * would put every real credential in it — Cashfree, Brevo, Cloudinary, the
 * model providers — into the test process, and the services read those to
 * decide whether to make live calls. Phase 7 spent a long time root-causing
 * intermittent "Worker exited unexpectedly" failures that turned out to be
 * exactly that: the suite firing ~30 live HTTPS requests at a payment gateway,
 * some still in flight at teardown.
 *
 * So the file is *parsed* rather than *applied*, and exactly one value is taken
 * from it: which database to point at. Everything else the suite needs is
 * written explicitly below, where it can be read.
 */
process.env.NODE_ENV = 'test';
process.env.LOG_LEVEL = process.env.TEST_LOG_LEVEL ?? 'silent';
// 2026-12-22: no headless Chrome in the suite — slow, and not on every machine.
process.env.BROWSER_RENDERING ??= 'off';

/**
 * `TEST_DATABASE_URL`, read straight from `.env` without applying the rest.
 *
 * It has to be read here because this file runs before `src/config/env.js`
 * loads anything. Without it the fallback below wins, and the suite silently
 * runs against a database nobody configured — which is how a developer whose
 * pgvector container is on a non-default port ends up testing against an empty
 * database on 5432 and getting "table does not exist" for every fixture.
 *
 * A value the CI runner exports still wins: `process.env` is checked first.
 */
function testDatabaseUrlFromEnvFile() {
  if (process.env.TEST_DATABASE_URL) return process.env.TEST_DATABASE_URL;

  try {
    const file = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../.env');
    return dotenv.parse(readFileSync(file)).TEST_DATABASE_URL || null;
  } catch {
    // No .env is a normal state — CI supplies the variable directly.
    return null;
  }
}

process.env.DATABASE_URL =
  testDatabaseUrlFromEnvFile() ??
  'postgresql://postgres:postgres@localhost:5432/saas_system_test?schema=public';

// Prisma needs an unpooled URL for DDL. The test database is local and never
// pooled, so pointing both at the same place is correct rather than a shortcut.
process.env.DIRECT_URL = process.env.DATABASE_URL;

/**
 * `src/config/env.js` parses and freezes the environment on first import, so a
 * variable set inside a `beforeAll` is already too late — the frozen copy has
 * the old value. Anything a test needs must be set here, before any module
 * under test is loaded.
 *
 * `||=` rather than `??=`: a placeholder line like `CASHFREE_WEBHOOK_SECRET=`
 * sets the variable to the **empty string**, which `??=` leaves alone, and
 * `env.js` then discards empty strings as "not configured" — a default that
 * looks applied and is not.
 */
process.env.JWT_ACCESS_SECRET ||= 'test-access-secret-value-that-is-long-enough-32';
process.env.JWT_REFRESH_SECRET ||= 'test-refresh-secret-value-that-is-long-enough-32';
process.env.API_KEY_PEPPER ||= 'test-api-key-pepper-long-enough';
process.env.CASHFREE_WEBHOOK_SECRET ||= 'test-webhook-secret';
// Phase 32: lets tests reach the metrics endpoint, which is a 404 without it.
process.env.METRICS_TOKEN ||= 'test-metrics-token-long-enough-for-zod';
// Security phase: the suite signs staff in with a password alone unless a test
// turns the second step on through `__setAdminMfaRequiredForTests`; the bot
// guard is exercised by its own test, not by every form post.
process.env.ADMIN_MFA_REQUIRED = 'false';
process.env.BOT_GUARD_ENABLED = 'false';

/**
 * Every third party is switched **off** for the whole suite.
 *
 * The services check whether their credentials are present and short-circuit
 * when they are not, so blanking these is what keeps `npm test` from talking to
 * anything real. Tests that need a provider's behaviour stub the specific
 * function they exercise — see tests/integration/billing.test.js.
 *
 * Two reasons this is right regardless of the crash it once caused: a suite
 * that calls a live payment gateway fails whenever that third party has a bad
 * day, for reasons that are not ours; and nothing should be creating records in
 * a real payment account as a side effect of running tests.
 */
process.env.CASHFREE_APP_ID = '';
process.env.CASHFREE_SECRET_KEY = '';
process.env.BREVO_API_KEY = '';
process.env.CLOUDINARY_CLOUD_NAME = '';
process.env.CLOUDINARY_API_KEY = '';
process.env.CLOUDINARY_API_SECRET = '';
process.env.LLM_API_KEY = '';
process.env.EMBED_API_KEY = '';
process.env.SENTRY_DSN = '';
// Phase 32: an alert is an HTTP call to a chat webhook — never from a test run.
process.env.ALERT_WEBHOOK_URL = '';

/*
 * ClamAV is a TCP connection to a daemon that may or may not be on the machine
 * running the suite. Blanked so the scanner takes its built-in path — which is
 * deterministic, needs nothing installed, and is what the scanning tests
 * actually assert on. A test asserting "this file is clean" must not depend on
 * whose laptop it runs on.
 */
process.env.CLAMAV_HOST = '';

// The storage seam falls back to the local driver with Cloudinary blanked
// above; this makes it explicit rather than incidental.
process.env.STORAGE_DRIVER = 'local';

// No scheduler timers inside a test run. `startScheduler` also refuses when
// NODE_ENV is test; this makes the intent explicit from both directions.
process.env.SCHEDULER_ENABLED = 'false';

// Redis is a shared, long-lived connection. A test run must not hold one open
// — an unclosed handle at teardown is indistinguishable from a hung worker.
process.env.REDIS_URL = '';
