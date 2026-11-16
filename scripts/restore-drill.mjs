#!/usr/bin/env node
/**
 * Prove a backup restores (module 30.11).
 *
 *   npm run db:restore-drill -- backups/<name>.dump
 *
 * A backup nobody has restored is a hope, not a backup. This restores a dump
 * into a **new, throwaway database** on RESTORE_DRILL_URL's server, then checks:
 *
 *   1. the file matches the sha256 in its manifest (it was not corrupted),
 *   2. pg_restore completes without a single error,
 *   3. every table has exactly the row count recorded when the backup was taken,
 *   4. Prisma's migration history came back with it,
 *
 * and reports how long the restore took — the recovery time to quote in an
 * incident. The throwaway database is dropped afterwards (`--keep` to inspect
 * it). Exits non-zero if any check fails.
 *
 * Environment:
 *   RESTORE_DRILL_URL   a server to restore into, with rights to CREATE DATABASE.
 *                       Never the production server: the script refuses a URL
 *                       that points at DATABASE_URL's or DIRECT_URL's host.
 *                       The server needs the `vector` extension available.
 *   PG_BIN              directory holding pg_restore, if it is not on PATH
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';

import dotenv from 'dotenv';
import pg from 'pg';

dotenv.config();

const dumpPath = process.argv.slice(2).find((a) => !a.startsWith('--'));
const keepDatabase = process.argv.includes('--keep');
const target = process.env.RESTORE_DRILL_URL;
const bin = (name) => (process.env.PG_BIN ? path.join(process.env.PG_BIN, name) : name);

const fail = (message) => {
  console.error(`✗ ${message}`);
  process.exit(1);
};

if (!dumpPath || !existsSync(dumpPath)) fail('Pass the path of a .dump file.');
if (!target) fail('Set RESTORE_DRILL_URL to a server to restore into.');

const hostOf = (url) => {
  try {
    return new URL(url).host;
  } catch {
    return null;
  }
};
const protectedHosts = [process.env.DATABASE_URL, process.env.DIRECT_URL].map(hostOf).filter(Boolean);
if (protectedHosts.includes(hostOf(target))) {
  fail('RESTORE_DRILL_URL points at the application database server. Use a separate server.');
}

const manifestPath = dumpPath.replace(/\.dump$/, '.manifest.json');
if (!existsSync(manifestPath)) fail(`No manifest next to the dump (${manifestPath}).`);
const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));

// --- 1. integrity -------------------------------------------------------------
const sha256 = createHash('sha256').update(readFileSync(dumpPath)).digest('hex');
if (sha256 !== manifest.sha256) fail('The dump does not match its manifest checksum.');
console.log('✓ checksum matches the manifest');

// --- 2. restore into a throwaway database ---------------------------------------
const adminClient = new pg.Client({ connectionString: target });
await adminClient.connect();

/*
 * pg_restore writes settings its own version knows about. A newer pg_restore
 * against an older server fails part-way (the first drill of this script hit
 * exactly that: pg_restore 18 into Postgres 16, `transaction_timeout`). Checked
 * up front, because in a real incident is the wrong time to find out.
 */
const serverMajor = Math.floor(
  Number((await adminClient.query('SHOW server_version_num')).rows[0].server_version_num) / 10_000,
);
const clientMajor = Number(
  /(\d+)/.exec(execFileSync(bin('pg_restore'), ['--version'], { encoding: 'utf8' }))[1],
);
if (clientMajor > serverMajor) {
  await adminClient.end();
  fail(
    `pg_restore ${clientMajor} cannot reliably restore into Postgres ${serverMajor}. Use pg_restore ${serverMajor} (PG_BIN) or a newer server.`,
  );
}
console.log(`✓ pg_restore ${clientMajor} → Postgres ${serverMajor}`);

const scratch = `restore_drill_${Date.now()}`;
await adminClient.query(`CREATE DATABASE "${scratch}"`);

const scratchUrl = new URL(target);
scratchUrl.pathname = `/${scratch}`;

let ok = true;
const started = Date.now();

try {
  execFileSync(
    bin('pg_restore'),
    ['--no-owner', '--no-privileges', '--exit-on-error', `--dbname=${scratchUrl.toString()}`, dumpPath],
    { stdio: ['ignore', 'inherit', 'inherit'] },
  );
  const restoreMs = Date.now() - started;
  console.log(`✓ restored in ${restoreMs} ms`);

  // --- 3. every table, every row -----------------------------------------------
  const client = new pg.Client({ connectionString: scratchUrl.toString() });
  await client.connect();
  try {
    const mismatches = [];
    for (const [table, expected] of Object.entries(manifest.tables)) {
      const result = await client
        .query(`SELECT count(*)::int AS n FROM "${table.replace(/"/g, '""')}"`)
        .catch(() => ({ rows: [{ n: null }] }));
      if (result.rows[0].n !== expected) {
        mismatches.push(`${table}: expected ${expected}, restored ${result.rows[0].n}`);
      }
    }
    if (mismatches.length > 0) {
      ok = false;
      console.error(`✗ row counts differ:\n  ${mismatches.join('\n  ')}`);
    } else {
      console.log(`✓ ${Object.keys(manifest.tables).length} tables, every row count matches`);
    }

    // --- 4. migration history -------------------------------------------------
    const migrations = await client
      .query('SELECT count(*)::int AS n FROM "_prisma_migrations" WHERE finished_at IS NOT NULL')
      .catch(() => null);
    if (migrations === null) {
      console.log('• no _prisma_migrations table (a database built with `db push`, not migrations)');
    } else {
      console.log(`✓ ${migrations.rows[0].n} applied migrations restored`);
    }

    console.log(
      `\nRecovery time for this backup: ${Math.round((Date.now() - started) / 1000)} s ` +
        `(${(readFileSync(dumpPath).length / 1_048_576).toFixed(1)} MB, taken ${manifest.takenAt}).`,
    );
  } finally {
    await client.end();
  }
} catch (error) {
  ok = false;
  console.error(`✗ restore failed: ${error.message}`);
} finally {
  if (!keepDatabase) {
    await adminClient.query(`DROP DATABASE IF EXISTS "${scratch}" WITH (FORCE)`);
  } else {
    console.log(`Kept ${scratch} for inspection.`);
  }
  await adminClient.end();
}

process.exit(ok ? 0 : 1);
