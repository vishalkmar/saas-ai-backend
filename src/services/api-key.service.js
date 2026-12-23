import { hashSecret, randomToken, safeEqual } from '../lib/crypto.js';
import { ForbiddenError, NotFoundError, UnauthorizedError, ValidationError } from '../lib/errors.js';
import { createLogger } from '../lib/logger.js';
import { prisma } from '../lib/prisma.js';
import { runAsSystem } from '../lib/tenant-scope.js';
import { recordAudit } from './audit.service.js';

const log = createLogger('api-key');

/**
 * Programmatic access: live/test server keys and public widget keys.
 *
 * The plaintext key exists for exactly one moment — the response to the create
 * call. Only `sha256(pepper + key)` is stored, so the platform genuinely cannot
 * show a key again, and a database leak does not hand over working credentials.
 * `keyPrefix` is stored separately so the dashboard can display `sk_live_a1b2…`
 * without holding anything secret.
 */

/** Every scope a key can carry. A key with none of these can do nothing. */
export const API_SCOPES = /** @type {const} */ ({
  CHAT: 'chat',
  READ: 'read',
  TRAIN: 'train',
  REPORTS: 'reports',
  ADMIN: 'admin',
});

const ALL_SCOPES = Object.values(API_SCOPES);

/** Last time each key's `lastUsedAt` was written by this process. */
const stamped = new Map();
const STAMP_EVERY_MS = 60_000;

const PREFIXES = { LIVE: 'sk_live', TEST: 'sk_test', PUBLIC_WIDGET: 'pk_web' };

/**
 * Public widget keys ship inside a `<script>` tag on the tenant's own website —
 * anyone can read them. They are therefore restricted to `chat` and are useless
 * without a matching Origin (see `assertOriginAllowed`).
 */
const PUBLIC_WIDGET_SCOPES = [API_SCOPES.CHAT];

/**
 * @param {object} params
 * @param {string} params.tenantId
 * @param {string} params.name
 * @param {'LIVE'|'TEST'|'PUBLIC_WIDGET'} params.type
 * @param {string[]} [params.scopes]
 * @param {string[]} [params.allowedDomains]
 * @param {string} [params.agentId]
 * @param {string} [params.createdById]
 * @param {Date} [params.expiresAt]
 */
export async function issueApiKey({
  tenantId,
  name,
  type,
  scopes = [API_SCOPES.CHAT],
  allowedDomains = [],
  agentId,
  createdById,
  expiresAt,
}) {
  const unknown = scopes.filter((s) => !ALL_SCOPES.includes(s));
  if (unknown.length > 0) {
    throw new ValidationError([{ path: 'scopes', message: `Unknown scope(s): ${unknown.join(', ')}` }]);
  }

  if (type === 'PUBLIC_WIDGET') {
    if (allowedDomains.length === 0) {
      throw new ValidationError([
        {
          path: 'allowedDomains',
          message: 'A public widget key must be locked to at least one domain.',
        },
      ]);
    }
    scopes = PUBLIC_WIDGET_SCOPES;
  }

  // Security phase: a key can only be bound to one of this workspace's own agents.
  if (agentId) {
    const agent = await prisma.agent.findFirst({ where: { id: agentId, tenantId, deletedAt: null }, select: { id: true } });
    if (!agent) throw new NotFoundError('Agent');
  }

  // 32 bytes of CSPRNG. The prefix is cosmetic — it tells a developer at a
  // glance which environment a leaked key belongs to, which speeds up rotation.
  const secret = randomToken(32);
  const plaintext = `${PREFIXES[type]}_${secret}`;

  const record = await prisma.apiKey.create({
    data: {
      tenantId,
      agentId: agentId ?? null,
      name,
      type,
      scopes,
      allowedDomains: allowedDomains.map(normaliseDomain),
      keyPrefix: plaintext.slice(0, 16),
      keyHash: hashSecret(plaintext),
      createdById: createdById ?? null,
      expiresAt: expiresAt ?? null,
    },
  });

  await recordAudit({
    action: 'apikey.created',
    entityType: 'ApiKey',
    entityId: record.id,
    tenantId,
    after: { name, type, scopes, allowedDomains },
  });

  log.info({ apiKeyId: record.id, tenantId, type }, 'API key issued');

  // The only time `key` is ever returned.
  return { ...present(record), key: plaintext };
}

/**
 * Resolve a presented key. Returns null rather than throwing, so the caller
 * decides whether a missing key is a 401 or simply an anonymous request.
 *
 * @param {string} plaintext
 * @returns {Promise<import('@prisma/client').ApiKey|null>}
 */
export async function authenticateApiKey(plaintext) {
  if (typeof plaintext !== 'string' || plaintext.length < 20) return null;

  const prefix = plaintext.slice(0, 16);

  // Indexed lookup on the non-secret prefix, then a constant-time comparison of
  // the hash. Scanning every key and comparing would be both slow and a timing
  // oracle for how many keys exist.
  const candidates = await runAsSystem('API key auth resolves the tenant', () =>
    prisma.apiKey.findMany({ where: { keyPrefix: prefix, revokedAt: null } }),
  );

  const expectedHash = hashSecret(plaintext);
  const match = candidates.find((candidate) => safeEqual(candidate.keyHash, expectedHash));
  if (!match) return null;

  if (match.expiresAt && match.expiresAt.getTime() < Date.now()) {
    throw new UnauthorizedError('This API key has expired.');
  }

  const tenant = await runAsSystem('verify the key’s tenant is usable', () =>
    prisma.tenant.findUnique({ where: { id: match.tenantId } }),
  );

  // A suspended tenant's keys must stop working the moment they are suspended,
  // not whenever somebody remembers to revoke each key.
  if (!tenant || tenant.deletedAt || tenant.status !== 'ACTIVE') {
    throw new ForbiddenError('This workspace is not active.');
  }

  // Fire-and-forget: last-used is telemetry, and awaiting a write on the hot
  // path would add a round-trip to every single API request. At most once a
  // minute per key (48.18): under load, a write per call queued every request
  // of a busy key behind one row lock and filled the connection pool.
  const now = Date.now();
  if ((stamped.get(match.id) ?? 0) < now - STAMP_EVERY_MS) {
    if (stamped.size > 50_000) stamped.clear();
    stamped.set(match.id, now);
    runAsSystem('stamp api key usage', () =>
      prisma.apiKey.updateMany({ where: { id: match.id }, data: { lastUsedAt: new Date(now) } }),
    ).catch((error) => log.warn({ err: error, apiKeyId: match.id }, 'Failed to stamp lastUsedAt'));
  }

  return match;
}

/**
 * Domain-lock enforcement for public widget keys (module 2.09).
 *
 * A browser cannot be stopped from sending someone else's public key, but it
 * cannot forge `Origin` — so the check is: does this request come from a site
 * the tenant registered? A missing Origin is refused, because a public key is
 * only ever used from a browser.
 *
 * @param {import('@prisma/client').ApiKey} apiKey
 * @param {string|undefined} origin
 */
export function assertOriginAllowed(apiKey, origin) {
  if (apiKey.type !== 'PUBLIC_WIDGET') return;

  if (!origin) {
    throw new ForbiddenError('This key can only be used from a registered website.');
  }

  let host;
  try {
    host = new URL(origin).hostname.toLowerCase();
  } catch {
    throw new ForbiddenError('This key can only be used from a registered website.');
  }

  const allowed = apiKey.allowedDomains.some((domain) => {
    const d = normaliseDomain(domain);
    // A registered `example.com` covers `www.example.com` and `app.example.com`,
    // which is what a tenant expects, but never `notexample.com`.
    return host === d || host.endsWith(`.${d}`);
  });

  if (!allowed) {
    log.warn({ apiKeyId: apiKey.id, origin }, 'Widget key used from an unregistered origin');
    throw new ForbiddenError('This key is not authorised for this website.');
  }
}

/** @param {import('@prisma/client').ApiKey} apiKey @param {string} scope */
export function hasScope(apiKey, scope) {
  return apiKey.scopes.includes(scope) || apiKey.scopes.includes(API_SCOPES.ADMIN);
}

/** @param {string} tenantId */
export async function listApiKeys(tenantId) {
  const keys = await prisma.apiKey.findMany({
    where: { tenantId, revokedAt: null },
    orderBy: { createdAt: 'desc' },
  });
  return keys.map(present);
}

/** @param {string} id */
export async function revokeApiKey(id) {
  const existing = await prisma.apiKey.findUnique({ where: { id } });
  if (!existing || existing.revokedAt) throw new NotFoundError('API key');

  await prisma.apiKey.update({ where: { id }, data: { revokedAt: new Date() } });

  await recordAudit({
    action: 'apikey.revoked',
    entityType: 'ApiKey',
    entityId: id,
    tenantId: existing.tenantId,
    before: { name: existing.name, type: existing.type },
  });

  return { revoked: true };
}

/**
 * A hostname, from whatever the customer pasted.
 *
 * Forgiving about the two mistakes everybody makes — a full URL and a trailing
 * slash — and about case, because a hostname is case-insensitive.
 *
 * It deliberately does *not* strip a leading `www.`. Doing so silently widens
 * the lock: the matcher already treats a registered `example.com` as covering
 * `www.example.com`, so stripping it turns "only the www site" into "the bare
 * domain and every subdomain of it" — a permission the customer never granted.
 * It also means the domain listed back to them is the one they typed.
 */
function normaliseDomain(domain) {
  return String(domain)
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, '')
    .replace(/\/.*$/, '');
}

/** Never includes `keyHash`. */
function present(key) {
  return {
    id: key.id,
    name: key.name,
    type: key.type,
    keyPrefix: key.keyPrefix,
    scopes: key.scopes,
    allowedDomains: key.allowedDomains,
    agentId: key.agentId,
    rateLimitPerMin: key.rateLimitPerMin,
    lastUsedAt: key.lastUsedAt,
    expiresAt: key.expiresAt,
    createdAt: key.createdAt,
  };
}
