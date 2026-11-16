#!/usr/bin/env node
/**
 * Refuse to ship a credential (module 30.06).
 *
 *   npm run security:secrets            every file git tracks, plus anything staged
 *   npm run security:secrets -- --all   also untracked files in the working tree
 *
 * Exits non-zero, naming file and line, when a tracked file contains something
 * shaped like a real credential. Values are never printed — the log of a CI run
 * that caught a secret must not become the place it leaked.
 *
 * Patterns are for the providers this platform actually uses. Anything that
 * looks like a placeholder (`xxx`, `example`, `changeme`, `<...>`) is ignored,
 * so `.env.example` can still show the shape of a value.
 */
import { execFileSync } from 'node:child_process';
import { readFileSync, statSync } from 'node:fs';

const PATTERNS = [
  { name: 'Brevo API key', re: /xkeysib-[a-f0-9]{64}-[A-Za-z0-9]{16}/ },
  { name: 'Brevo SMTP key', re: /xsmtpsib-[a-f0-9]{64}-[A-Za-z0-9]{16}/ },
  { name: 'NVIDIA API key', re: /nvapi-[A-Za-z0-9_-]{40,}/ },
  { name: 'Cashfree secret', re: /cfsk_ma_(?:prod|test)_[A-Za-z0-9_]{20,}/ },
  { name: 'Platform live API key', re: /sk_live_[A-Za-z0-9]{24,}/ },
  { name: 'Private key', re: /-----BEGIN (?:RSA |EC |OPENSSH |DSA )?PRIVATE KEY-----/ },
  { name: 'AWS access key', re: /AKIA[0-9A-Z]{16}/ },
  { name: 'Cloudinary URL', re: /cloudinary:\/\/\d{6,}:[A-Za-z0-9_-]{20,}@/ },
  {
    name: 'Database URL with a password',
    re: /postgres(?:ql)?:\/\/[^:\s/]+:([^@\s]{8,})@([a-z0-9.-]+)/i,
    // Local test databases and documented placeholders are not secrets.
    allow: (m) => /^(localhost|127\.0\.0\.1|postgres|db)$/.test(m[2]) || /xxx|example|password/i.test(m[0]),
  },
  {
    name: 'Secret assignment',
    re: /^\s*(?:JWT_[A-Z_]*SECRET|API_KEY_PEPPER|FIELD_ENCRYPTION_KEY|[A-Z_]*_API_KEY|[A-Z_]*_SECRET(?:_KEY)?)\s*=\s*['"]?([A-Za-z0-9+/_=-]{24,})/,
    allow: (m) => /change|example|xxx|replace|placeholder|your/i.test(m[1]),
  },
];

const PLACEHOLDER = /xxx|example|changeme|replace[-_]?me|placeholder|<[^>]+>|EXAMPLE_NOT_A_REAL/i;
const SKIP = [
  /(^|\/)package-lock\.json$/,
  /\.(png|jpe?g|gif|webp|ico|pdf|woff2?|traineddata|zip|xlsx|pptx|docx|mp3|wav|mp4)$/i,
];
const MAX_BYTES = 2 * 1024 * 1024;

const all = process.argv.includes('--all');
const git = (...args) => execFileSync('git', args, { encoding: 'utf8' }).split('\n').filter(Boolean);

const files = new Set(git('ls-files'));
if (all) for (const f of git('ls-files', '--others', '--exclude-standard')) files.add(f);

const findings = [];

for (const file of files) {
  if (SKIP.some((re) => re.test(file))) continue;

  // A tracked `.env` is a finding on its own, whatever is in it.
  if (/(^|\/)\.env(\.[^/]*)?$/.test(file) && !/\.example$/.test(file)) {
    findings.push({ file, line: 0, name: 'Tracked .env file' });
    continue;
  }

  let text;
  try {
    if (statSync(file).size > MAX_BYTES) continue;
    text = readFileSync(file, 'utf8');
  } catch {
    continue;
  }

  text.split('\n').forEach((line, index) => {
    for (const pattern of PATTERNS) {
      const match = pattern.re.exec(line);
      if (!match) continue;
      if (pattern.allow?.(match)) continue;
      if (PLACEHOLDER.test(match[0])) continue;
      findings.push({ file, line: index + 1, name: pattern.name });
    }
  });
}

if (findings.length === 0) {
  console.log(`check-secrets: ${files.size} files, nothing found.`);
  process.exit(0);
}

console.error(`check-secrets: ${findings.length} possible credential(s). Values are not shown.\n`);
for (const f of findings) console.error(`  ${f.file}${f.line ? `:${f.line}` : ''}  ${f.name}`);
console.error(
  '\nRemove the value, rotate it with the provider (it may already be in history), and keep it in the\n' +
    'deployment environment instead. See docs/security.md, "Secrets".',
);
process.exit(1);
