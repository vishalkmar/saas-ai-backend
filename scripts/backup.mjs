#!/usr/bin/env node
/**
 * A logical backup of the database (module 30.11).
 *
 *   npm run db:backup
 *
 * Neon already keeps point-in-time history (the restore window depends on the
 * plan — see docs/security.md, "Backups"). This is the second, independent
 * copy: a `pg_dump` taken on a schedule and kept **outside** Neon, so that a
 * deleted project, a compromised Neon account or a provider outage is not also
 * the loss of every backup.
 *
 * Writes, to BACKUP_DIR (default ./backups, git-ignored):
 *   <name>.dump           pg_dump custom format — compressed, restorable per table
 *   <name>.manifest.json  sha256 of the dump and the row count of every table,
 *                         which `restore-drill.mjs` checks a restore against
 *
 * Environment:
 *   BACKUP_DATABASE_URL   what to back up (default DIRECT_URL, then DATABASE_URL —
 *                         the unpooled endpoint: pg_dump does not survive PgBouncer)
 *   BACKUP_DIR            where to write
 *   BACKUP_KEEP           how many backups to keep (default 14); older ones are deleted
 *   PG_BIN                directory holding pg_dump, if it is not on PATH
 *
 * Encrypt and ship the files off the machine (object storage with its own
 * credentials) as part of the deployment's cron; this script makes the copy, it
 * does not decide where it lives.
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import dotenv from 'dotenv';
import pg from 'pg';

dotenv.config();

const source = process.env.BACKUP_DATABASE_URL ?? process.env.DIRECT_URL ?? process.env.DATABASE_URL;
if (!source) {
  console.error('Set BACKUP_DATABASE_URL (or DIRECT_URL / DATABASE_URL).');
  process.exit(1);
}

const dir = path.resolve(process.env.BACKUP_DIR ?? 'backups');
const keep = Number(process.env.BACKUP_KEEP ?? 14);
const bin = (name) => (process.env.PG_BIN ? path.join(process.env.PG_BIN, name) : name);

mkdirSync(dir, { recursive: true });

const database = new URL(source).pathname.replace(/^\//, '') || 'db';
const stamp = new Date().toISOString().replace(/[:.]/g, '-');
const name = `${database}-${stamp}`;
const dumpPath = path.join(dir, `${name}.dump`);

const started = Date.now();
execFileSync(
  bin('pg_dump'),
  ['--format=custom', '--no-owner', '--no-privileges', '--compress=6', `--file=${dumpPath}`, source],
  { stdio: ['ignore', 'inherit', 'inherit'] },
);

const counts = await rowCounts(source);
const sha256 = createHash('sha256').update(readFileSync(dumpPath)).digest('hex');

writeFileSync(
  path.join(dir, `${name}.manifest.json`),
  `${JSON.stringify({ database, takenAt: new Date().toISOString(), tookMs: Date.now() - started, sha256, tables: counts }, null, 2)}\n`,
);

console.log(`Backed up ${Object.keys(counts).length} tables to ${dumpPath} in ${Date.now() - started} ms.`);

// Retention: newest first, keep `keep`.
const dumps = readdirSync(dir)
  .filter((f) => f.startsWith(`${database}-`) && f.endsWith('.dump'))
  .sort()
  .reverse();
for (const old of dumps.slice(keep)) {
  rmSync(path.join(dir, old), { force: true });
  rmSync(path.join(dir, old.replace(/\.dump$/, '.manifest.json')), { force: true });
  console.log(`Removed old backup ${old}`);
}

/** Exact row counts of every table in `public`. */
export async function rowCounts(url) {
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    const { rows } = await client.query(
      "SELECT tablename FROM pg_tables WHERE schemaname = 'public' ORDER BY tablename",
    );
    const counts = {};
    for (const { tablename } of rows) {
      const result = await client.query(`SELECT count(*)::int AS n FROM "${tablename.replace(/"/g, '""')}"`);
      counts[tablename] = result.rows[0].n;
    }
    return counts;
  } finally {
    await client.end();
  }
}
