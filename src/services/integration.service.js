import { ConflictError, NotFoundError, ValidationError } from '../lib/errors.js';
import { decryptFields, encryptFields, encryptionCapability } from '../lib/field-crypto.js';
import { createLogger } from '../lib/logger.js';
import { prisma } from '../lib/prisma.js';
import { runAsSystem } from '../lib/tenant-scope.js';
import { recordAudit } from './audit.service.js';
import { assertFeature } from './plan.service.js';
import { assertRoom } from './quota.service.js';

const log = createLogger('integration');

/**
 * A customer's connections to other systems (modules 22.01, 22.06).
 *
 * ## Written generically on purpose
 *
 * WhatsApp is the first, and Phase 23 (email), 24 (their database) and 25 (the
 * widget) are all the same shape: credentials that belong to the *customer*,
 * stored encrypted, health-checked, and shown in one hub. Building this as
 * "the WhatsApp settings table" would mean writing it three more times.
 *
 * Each type declares which of its fields are secret and how to check whether it
 * is working. Everything else — storage, encryption, masking, status, audit —
 * is here and happens once.
 *
 * ## Secrets go in and never come back out
 *
 * `credentials` is encrypted at rest and no read path returns it, or any hint at
 * it. A secret field comes back as "set" and nothing more — masking the stored
 * value would mask ciphertext, which says nothing, and masking the real one
 * would mean decrypting on every read of every integration.
 *
 * The decrypted value exists only inside `withCredentials`, for the length of
 * one send.
 */

/**
 * What each integration type stores, keeps secret, and checks.
 *
 * @type {Record<string, { label: string, secrets: string[], feature?: string, check?: Function }>}
 */
const TYPES = {
  WHATSAPP: {
    label: 'WhatsApp Business',
    /*
     * `accessToken` sends messages as the business. `appSecret` verifies inbound
     * webhooks and `verifyToken` completes the subscription handshake — a leak
     * of either lets somebody feed a tenant's agent messages nobody sent.
     */
    secrets: ['accessToken', 'appSecret', 'verifyToken'],
    feature: 'whatsapp',
    required: ['accessToken', 'phoneNumberId'],
  },

  EMAIL: {
    label: 'Email',
    /*
     * Two passwords, because IMAP and SMTP are separate servers and often want
     * separate credentials. A customer on Gmail pastes the same app password
     * twice; one on a corporate Exchange does not.
     */
    secrets: ['imapPassword', 'smtpPassword'],
    feature: 'email_channel',
    required: ['imapHost', 'imapUser', 'imapPassword', 'smtpHost', 'smtpUser', 'fromAddress'],
  },

  TELEGRAM: {
    label: 'Telegram',
    /*
     * The bot token is the whole credential: it can read and send as the bot.
     * `webhookSecret` is generated here (see the channel's prepare hook) and is
     * what Telegram sends back on every webhook, so a forged update is refused.
     * `botId` is not secret — it is the token's public prefix, and the key the
     * webhook route uses to find the integration.
     */
    secrets: ['botToken', 'webhookSecret'],
    required: ['botToken', 'botId', 'webhookSecret'],
  },

  DATABASE: {
    label: 'Your own database',
    /*
     * Only the password. The host, port, database and username are shown back
     * to the customer on the setup screen — they are how somebody recognises
     * which connection this is, and hiding them would make the screen useless.
     */
    // 2026-12-11: plus the SSH tunnel's key, password and key passphrase.
    secrets: ['password', 'sshPassword', 'sshPrivateKey', 'sshPassphrase'],
    feature: 'custom_database',
    required: ['engine', 'host', 'database', 'user', 'password'],
  },
};

/** The types this build knows about, for the hub. */
export function integrationCatalog() {
  return Object.entries(TYPES).map(([type, definition]) => ({
    type,
    label: definition.label,
    feature: definition.feature ?? null,
    required: definition.required ?? [],
  }));
}

/**
 * Connect, or update an existing connection (module 22.01).
 *
 * @param {object} params
 * @param {string} params.tenantId
 * @param {string} params.type
 * @param {string} params.agentId    which agent answers on this channel
 * @param {object} params.credentials
 * @param {object} [params.config]
 * @param {object} [params.actor]
 */
export async function connectIntegration({ tenantId, type, agentId, credentials, config, actor }) {
  const definition = TYPES[type];
  if (!definition) throw new NotFoundError('Integration type');

  if (definition.feature) await assertFeature(tenantId, definition.feature);

  /*
   * Refused rather than stored in the clear.
   *
   * The customer is handing over a token that can message their own customers
   * as them. A deployment misconfigured to keep that in plaintext is not a
   * degraded mode, it is the breach — and failing here is what makes it fixable
   * before anything is written.
   */
  const encryption = encryptionCapability();
  if (!encryption.available) {
    throw new ValidationError(
      [{ field: 'credentials', message: encryption.reason }],
      'This deployment cannot store credentials securely yet.',
    );
  }

  const agent = await prisma.agent.findFirst({
    where: { id: agentId, tenantId, deletedAt: null },
    select: { id: true, name: true },
  });
  if (!agent) throw new NotFoundError('Agent');

  const existing = await prisma.integration.findFirst({
    where: { tenantId, type, deletedAt: null },
  });

  /*
   * Merged with what is already stored, so a customer re-saving the form
   * without re-typing their token keeps it. The UI cannot show the token back
   * to them, so requiring it on every edit would mean fetching it from Meta
   * again to change a phone number.
   */
  const given = { ...(existing ? await storedCredentials(existing) : {}), ...credentials };

  // A channel may derive or generate fields before the record is checked
  // (Telegram: the bot id from the token, and its webhook secret).
  const merged = definition.prepare ? await definition.prepare(given) : given;

  /*
   * Checked against the *merged* record, not the patch.
   *
   * A customer editing a phone number sends only that field — the token is
   * already stored and the UI cannot show it back to them. Checking the patch
   * alone rejects every edit with "accessToken is required", which is both
   * wrong and impossible to work around.
   */
  const missing = (definition.required ?? []).filter((field) => !merged[field]);
  if (missing.length > 0) {
    throw new ValidationError(
      missing.map((field) => ({ field, message: `${field} is required.` })),
      'Some details are missing.',
    );
  }

  const sealed = encryptFields(merged, definition.secrets);
  // Phase 48.5: a new connection counts against the plan; editing one does not.
  if (!existing) await assertRoom(tenantId, 'integrations');

  const saved = await runAsSystem('connect an integration', () =>
    existing
      ? prisma.integration.update({
          where: { id: existing.id },
          data: {
            agentId,
            credentials: sealed,
            config: { ...(existing.config ?? {}), ...(config ?? {}) },
            status: 'PENDING_VERIFICATION',
            lastError: null,
          },
        })
      : prisma.integration.create({
          data: {
            tenantId,
            agentId,
            type,
            name: definition.label,
            credentials: sealed,
            config: config ?? {},
            status: 'PENDING_VERIFICATION',
            connectedById: actor?.userId ?? null,
          },
        }),
  );

  await recordAudit({
    action: existing ? 'integration.updated' : 'integration.connected',
    entityType: 'Integration',
    entityId: saved.id,
    tenantId,
    after: { type, agentId },
    actor,
  });

  log.info({ tenantId, type, integrationId: saved.id }, 'Integration saved');

  // Checked immediately: a customer who has just pasted a token wants to know
  // now whether it works, not the first time somebody messages them.
  return checkIntegration(tenantId, saved.id);
}

/**
 * Ask the other end whether the connection works (module 22.06).
 *
 * @param {string} tenantId
 * @param {string} integrationId
 */
export async function checkIntegration(tenantId, integrationId) {
  const integration = await requireIntegration(tenantId, integrationId);
  const definition = TYPES[integration.type];

  if (!definition?.check) {
    // Nothing to ask: the record is as connected as it can be.
    return present(await setStatus(integration.id, 'CONNECTED', null, {}));
  }

  try {
    /*
     * Whatever a check returns is stored in `config` and `config` is public —
     * it is what the hub shows. A check must therefore return only things a
     * customer may see (a display name, a quality rating), never anything
     * derived from the credentials it was given.
     */
    const detail = await definition.check(await readCredentials(integration));
    log.info({ integrationId, type: integration.type }, 'Integration verified');
    return present(await setStatus(integration.id, 'CONNECTED', null, detail));
  } catch (error) {
    /*
     * The provider's own words are kept. Meta says "Session has expired on
     * Wednesday", which tells a customer exactly what to do; any wording
     * invented here would be worse.
     */
    log.warn({ integrationId, err: error.message }, 'Integration check failed');
    return present(await setStatus(integration.id, 'ERROR', error.message, {}));
  }
}

/** Every connection this workspace has, for the hub. */
export async function listIntegrations(tenantId) {
  const integrations = await prisma.integration.findMany({
    where: { tenantId, deletedAt: null },
    include: { agent: { select: { id: true, name: true } } },
    orderBy: { createdAt: 'asc' },
  });

  return integrations.map(present);
}

export async function getIntegration(tenantId, integrationId) {
  return present(await requireIntegration(tenantId, integrationId));
}

/** By type, which is how a channel finds its own settings. */
export async function findByType(tenantId, type) {
  const integration = await prisma.integration.findFirst({
    where: { tenantId, type, deletedAt: null },
  });

  return integration ? present(integration) : null;
}

/**
 * Disconnect.
 *
 * Soft, and the credentials are cleared rather than kept "in case they
 * reconnect". A disconnected integration that still holds a live token is a
 * customer believing they have revoked access when they have not.
 */
export async function disconnectIntegration(tenantId, integrationId, actor) {
  const integration = await requireIntegration(tenantId, integrationId);

  const removed = await runAsSystem('disconnect an integration', () =>
    prisma.integration.update({
      where: { id: integration.id },
      data: {
        status: 'DISCONNECTED',
        credentials: {},
        deletedAt: new Date(),
      },
    }),
  );

  await recordAudit({
    action: 'integration.disconnected',
    entityType: 'Integration',
    entityId: integration.id,
    tenantId,
    before: { type: integration.type },
    actor,
  });

  log.info({ tenantId, type: integration.type }, 'Integration disconnected');
  return present(removed);
}

/**
 * Run something with the decrypted credentials.
 *
 * The only path that decrypts. A callback rather than a getter, so the plain
 * token exists for the length of one call and is never handed to something that
 * might log it, serialise it, or put it in an error.
 *
 * @param {object} integration  a raw row
 * @param {(credentials: object) => Promise<any>} fn
 */
export async function withCredentials(integration, fn) {
  return fn(await readCredentials(integration));
}

/**
 * Find the integration a webhook belongs to.
 *
 * A provider's callback carries *its* identifier — a phone number id, a mailbox
 * address — and nothing about which workspace that is. This is the only link
 * back, so it deliberately searches across tenants and is called from
 * `runAsSystem` for that reason.
 *
 * @param {string} type
 * @param {string} field  the config key holding the provider's id
 * @param {string} value
 */
export async function findByProviderId(type, field, value) {
  if (!value) return null;

  return runAsSystem('find an integration by its provider id', () =>
    prisma.integration.findFirst({
      where: {
        type,
        deletedAt: null,
        credentials: { path: [field], equals: value },
      },
      include: { agent: { select: { id: true, name: true } } },
    }),
  );
}

// =============================================================================

async function requireIntegration(tenantId, integrationId) {
  const integration = await prisma.integration.findFirst({
    where: { id: integrationId, tenantId, deletedAt: null },
    include: { agent: { select: { id: true, name: true } } },
  });

  if (!integration) throw new NotFoundError('Integration');
  return integration;
}

/** Decrypt what is stored, without insisting it is complete. */
function storedCredentials(integration) {
  const definition = TYPES[integration.type];
  return decryptFields(integration.credentials ?? {}, definition?.secrets ?? []);
}

/**
 * The same, but for a path that is about to *use* them.
 *
 * A record missing half its credentials can be edited but cannot send, and
 * discovering that at the API would give the customer one of Meta's error codes
 * instead of "reconnect this".
 */
async function readCredentials(integration) {
  const definition = TYPES[integration.type];
  const plain = storedCredentials(integration);

  /*
   * 2026-12-11: the SSH server's host key, pinned on the first successful
   * check (it lives in `config`, which the check writes). Only for the same SSH
   * host: pointing the connection at a new server starts a new pin.
   */
  if (
    integration.type === 'DATABASE' &&
    plain.sshHost &&
    !plain.sshHostKey &&
    integration.config?.sshHost === plain.sshHost &&
    integration.config?.sshHostKey
  ) {
    plain.sshHostKey = integration.config.sshHostKey;
  }

  for (const field of definition?.required ?? []) {
    if (!plain[field]) {
      throw new ConflictError(
        'This connection is missing part of its credentials. Reconnect it to fix that.',
      );
    }
  }

  return plain;
}

/**
 * Record the outcome of a check.
 *
 * What the check learned is **merged** into `config`, never substituted for it.
 * The same object holds the customer's own settings — whether email replies
 * send automatically, which mailbox to read — and replacing it turns a routine
 * health check into a silent reset of everything they configured.
 */
function setStatus(id, status, lastError, detail) {
  return runAsSystem('update an integration status', async () => {
    const current = await prisma.integration.findUnique({
      where: { id },
      select: { config: true },
    });

    return prisma.integration.update({
      where: { id },
      data: {
        status,
        lastError,
        lastCheckedAt: new Date(),
        config: { ...(current?.config ?? {}), ...(detail ?? {}) },
      },
      include: { agent: { select: { id: true, name: true } } },
    });
  });
}

/**
 * The shape an API may return.
 *
 * Credentials become a masked hint. Nothing else in this codebase should have
 * to remember that rule, which is why every read path goes through here.
 */
function present(integration) {
  const definition = TYPES[integration.type];
  const stored = integration.credentials ?? {};

  const hints = {};
  for (const [key, value] of Object.entries(stored)) {
    if (typeof value !== 'string' || value === '') continue;
    /*
     * A secret is reported as *set*, never as a hint at its contents. Masking
     * the stored value would mask ciphertext, which says nothing; masking the
     * real one would mean decrypting on every read, which is exactly what this
     * file exists to avoid.
     */
    hints[key] = definition?.secrets?.includes(key) ? '••••••••' : value;
  }

  return {
    id: integration.id,
    type: integration.type,
    name: integration.name,
    status: integration.status,
    agent: integration.agent ?? null,
    config: integration.config ?? {},
    /** Which fields are set, without saying what they are set to. */
    credentials: hints,
    lastCheckedAt: integration.lastCheckedAt,
    lastError: integration.lastError,
    createdAt: integration.createdAt,
    updatedAt: integration.updatedAt,
  };
}

/** Registered by the channel that owns it, so this file imports no channel. */
export function registerIntegrationCheck(type, check) {
  if (TYPES[type]) TYPES[type].check = check;
}

/** Registered by the channel that owns it, like the check. */
export function registerIntegrationPrepare(type, prepare) {
  if (TYPES[type]) TYPES[type].prepare = prepare;
}
