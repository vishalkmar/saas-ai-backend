#!/usr/bin/env node
/**
 * The dependency gate CI runs (module 30.03).
 *
 *   npm run security:audit
 *
 * Fails on any **high or critical** advisory in a production dependency that
 * is not on `security/audit-allowlist.json`. Every allowlist entry names the
 * advisory, says why it is acceptable for now, and carries a review date —
 * after which it fails the build again until somebody looks. An exception
 * nobody has to revisit is how a known hole becomes a permanent one.
 *
 * Development-only dependencies (the test runner, the linter) are reported but
 * do not fail the gate: they are never deployed. They are still listed, so they
 * are seen.
 */
import { execSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

const FAIL_AT = new Set(['high', 'critical']);

function audit(omitDev) {
  try {
    // A fixed command with no outside input, so a shell string is safe — and
    // it is what lets `npm` resolve to `npm.cmd` on Windows.
    return JSON.parse(
      execSync(`npm audit --json${omitDev ? ' --omit=dev' : ''}`, {
        encoding: 'utf8',
        maxBuffer: 64 * 1024 * 1024,
      }),
    );
  } catch (error) {
    // npm exits non-zero when it finds anything; the report is still on stdout.
    return JSON.parse(error.stdout);
  }
}

/** Advisory ids (GHSA) behind one package's entry, following `via` chains. */
function advisoriesOf(report, name, seen = new Set()) {
  if (seen.has(name)) return [];
  seen.add(name);
  const entry = report.vulnerabilities?.[name];
  if (!entry) return [];
  return entry.via.flatMap((via) =>
    typeof via === 'string'
      ? advisoriesOf(report, via, seen)
      : [via.url?.split('/').pop() ?? String(via.source)],
  );
}

const allowlist = JSON.parse(
  readFileSync(new URL('../security/audit-allowlist.json', import.meta.url), 'utf8'),
);
const allowed = new Map(allowlist.entries.map((entry) => [entry.advisory, entry]));
const today = new Date().toISOString().slice(0, 10);

const production = audit(true);
const everything = audit(false);

const failures = [];
const accepted = [];

for (const [name, entry] of Object.entries(production.vulnerabilities ?? {})) {
  if (!FAIL_AT.has(entry.severity)) continue;

  for (const advisory of new Set(advisoriesOf(production, name))) {
    const exception = allowed.get(advisory);
    if (!exception) failures.push(`${entry.severity.padEnd(8)} ${name}  ${advisory}  (not on the allowlist)`);
    else if (exception.reviewBy < today) {
      failures.push(
        `${entry.severity.padEnd(8)} ${name}  ${advisory}  (allowlisted until ${exception.reviewBy} — review it)`,
      );
    } else accepted.push(`${name} ${advisory} — ${exception.reason} (review by ${exception.reviewBy})`);
  }
}

const devOnly = Object.entries(everything.vulnerabilities ?? {})
  .filter(([name, entry]) => FAIL_AT.has(entry.severity) && !production.vulnerabilities?.[name])
  .map(([name, entry]) => `${entry.severity} ${name}`);

if (accepted.length > 0) {
  console.log('Accepted for now:');
  for (const line of accepted) console.log(`  ${line}`);
}
if (devOnly.length > 0) console.log(`\nDevelopment-only (not deployed, not failing): ${devOnly.join(', ')}`);

if (failures.length > 0) {
  console.error('\nProduction dependencies with unaccepted high/critical advisories:');
  for (const line of failures) console.error(`  ${line}`);
  console.error('\nUpgrade, or add a reasoned entry with a review date to security/audit-allowlist.json.');
  process.exit(1);
}

console.log('\naudit-gate: no unaccepted high or critical advisories in production dependencies.');
