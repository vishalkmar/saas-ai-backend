import { execFile } from 'node:child_process';
import { createRequire } from 'node:module';
import path from 'node:path';
import { promisify } from 'node:util';

import { env, isTest } from '../config/env.js';
import { createLogger } from './logger.js';

const log = createLogger('migrate');
const run = promisify(execFile);
const require = createRequire(import.meta.url);

/**
 * Apply pending migrations at boot, so deploying is just starting the server.
 *
 * ## Why in-process and not a deploy step
 *
 * A separate `prisma migrate deploy` in a release command is one more thing
 * that can be forgotten, skipped on a rollback, or configured on one platform
 * and not another — and when it is missed the symptom is not "migrations did
 * not run", it is a column-not-found error deep in a request an hour later.
 * Running it here means the code and the schema it needs ship together and
 * cannot separate.
 *
 * ## Why `migrate deploy` and never `migrate dev`
 *
 * `migrate dev` can decide the database has drifted and **reset it** — dropping
 * every table. It is an interactive development command and must never run
 * unattended. `migrate deploy` only applies migration files that have not been
 * applied yet, and refuses anything else.
 *
 * ## Concurrency
 *
 * Prisma takes a Postgres advisory lock for the duration, so several instances
 * booting at once is safe: one applies, the rest wait and find nothing to do.
 *
 * ## Failure
 *
 * Throws. The caller must not start serving traffic — an API answering requests
 * against a schema it was not built for corrupts data quietly, which is worse
 * than being down loudly.
 */
export async function applyMigrations() {
  if (isTest) return { skipped: true, reason: 'test' };

  if (!env.AUTO_MIGRATE) {
    log.warn('AUTO_MIGRATE is off — the schema must be migrated some other way');
    return { skipped: true, reason: 'disabled' };
  }

  const startedAt = Date.now();
  log.info('Applying database migrations…');

  try {
    const { stdout } = await run(process.execPath, [prismaCli(), 'migrate', 'deploy'], {
      cwd: path.resolve(path.dirname(require.resolve('../../package.json'))),
      env: {
        ...process.env,
        // Prisma Migrate needs a direct (unpooled) connection: DDL and advisory
        // locks do not survive PgBouncer. Falling back to DATABASE_URL is
        // correct for a plain Postgres, where the two are the same thing.
        DIRECT_URL: env.DIRECT_URL ?? env.DATABASE_URL,
      },
      // A large migration on a cold database can genuinely take minutes.
      timeout: 5 * 60_000,
      maxBuffer: 10 * 1024 * 1024,
    });

    const applied = countApplied(stdout);
    log.info(
      { applied, durationMs: Date.now() - startedAt },
      applied > 0 ? `Applied ${applied} migration(s)` : 'Database schema is already up to date',
    );

    return { applied, durationMs: Date.now() - startedAt };
  } catch (error) {
    // Prisma writes the useful part to stdout, not the Error message.
    log.fatal(
      { err: error, stdout: error.stdout, stderr: error.stderr },
      'Migrations failed — refusing to start',
    );
    throw new Error(`Database migration failed: ${error.stderr || error.stdout || error.message}`);
  }
}

/**
 * The Prisma CLI's entry script, resolved from `node_modules` rather than
 * shelled out to as `npx prisma`. `npx` on a server with a cold cache will try
 * to reach the network and can install a *different* version than the one the
 * generated client was built from.
 */
function prismaCli() {
  const pkgPath = require.resolve('prisma/package.json');
  const pkg = require('prisma/package.json');
  const bin = typeof pkg.bin === 'string' ? pkg.bin : pkg.bin?.prisma;

  if (!bin) throw new Error('Could not locate the Prisma CLI — is `prisma` installed?');
  return path.join(path.dirname(pkgPath), bin);
}

/** `prisma migrate deploy` reports "N migrations found" then applies them. */
function countApplied(stdout = '') {
  if (/No pending migrations/i.test(stdout)) return 0;
  return (stdout.match(/^Applying migration/gm) ?? []).length;
}
