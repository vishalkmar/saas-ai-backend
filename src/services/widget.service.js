import { assertFeature } from './plan.service.js';
import { ConflictError, ForbiddenError, NotFoundError } from '../lib/errors.js';
import { createLogger } from '../lib/logger.js';
import { prisma } from '../lib/prisma.js';
import { runWithContext } from '../lib/request-context.js';
import { runAsSystem } from '../lib/tenant-scope.js';
import { assertOriginAllowed, authenticateApiKey, issueApiKey, revokeApiKey } from './api-key.service.js';
import { ask } from './conversation.service.js';
import { recordUsage } from './usage.service.js';
import { assertRoom } from './quota.service.js';

const log = createLogger('widget');

/**
 * The chat bubble on a customer's own website (modules 25.03, 25.04, 25.06).
 *
 * ## The key is public, and that is fine
 *
 * A widget key is in the page source of every site that uses it. Anybody can
 * read it, and no amount of obfuscation changes that — so it is not treated as
 * a secret at all. What stops somebody using a stolen key is the **domain
 * lock**: a browser cannot forge `Origin`, so the check is "did this request
 * come from a site the customer registered", not "does this caller know a
 * string".
 *
 * That is why `issueApiKey` refuses to create a widget key with no domains.
 * A key with an empty allow-list would be a key with no protection at all.
 *
 * ## What a visitor is, and is not
 *
 * Nobody using the widget has an account here. A visitor is a random id the
 * browser keeps, which is what makes a conversation continue across a page
 * reload and nothing more. It is never trusted for anything — the tenant, the
 * agent and the limits all come from the key.
 */

/** What the widget shows before a customer changes anything. */
const DEFAULT_APPEARANCE = {
  title: 'Ask us anything',
  subtitle: 'We usually reply straight away',
  greeting: 'Hello — what can I help you with?',
  placeholder: 'Type your question…',
  primaryColor: '#2563eb',
  position: 'right',
  launcherLabel: 'Chat',
  showBranding: true,
};

/**
 * Set up, or update, the widget (module 25.06).
 *
 * The key and the appearance live together because they are one thing to a
 * customer: "my website chat". Underneath, the key is an ordinary
 * `PUBLIC_WIDGET` API key — it inherits domain locking, rate limiting,
 * revocation and the audit trail rather than reimplementing them.
 *
 * @param {object} params
 * @param {string} params.tenantId
 * @param {string} params.agentId
 * @param {string[]} params.allowedDomains
 * @param {object} [params.appearance]
 * @param {object} [params.actor]
 */
export async function configureWidget({ tenantId, agentId, allowedDomains, appearance, actor }) {
  await assertFeature(tenantId, 'website_widget');

  const agent = await prisma.agent.findFirst({
    where: { id: agentId, tenantId, deletedAt: null },
    select: { id: true, name: true },
  });
  if (!agent) throw new NotFoundError('Agent');

  const existing = await currentKey(tenantId);

  /*
   * The key is re-issued when the domains change, and kept otherwise.
   *
   * Changing where a key may be used is exactly the change somebody makes after
   * a key has been misused, so the old one has to stop working. Changing a
   * colour is not, and forcing a customer to re-edit their website to change a
   * colour would be absurd.
   */
  const domainsChanged =
    existing && !sameDomains(existing.allowedDomains, allowedDomains);

  let key = existing;
  let plaintext = null;

  if (!existing || domainsChanged || existing.agentId !== agentId) {
    if (existing) {
      await revokeApiKey(existing.id);
      log.info({ tenantId, reason: domainsChanged ? 'domains' : 'agent' }, 'Re-issued the widget key');
    }

    const issued = await issueApiKey({
      tenantId,
      name: 'Website widget',
      type: 'PUBLIC_WIDGET',
      allowedDomains,
      agentId,
      createdById: actor?.userId,
    });

    key = await currentKey(tenantId);
    plaintext = issued.key;
  }

  // A key that was not re-issued keeps the one already stored.
  const publicKey = plaintext ?? (await storedPublicKey(tenantId));

  const merged = {
    ...DEFAULT_APPEARANCE,
    ...(await storedAppearance(tenantId)),
    ...(appearance ?? {}),
    publicKey,
  };

  const integration = await runAsSystem('save the widget configuration', async () => {
    const row = await prisma.integration.findFirst({
      where: { tenantId, type: 'WEBSITE_WIDGET', deletedAt: null },
    });
    // Phase 48.5: the first widget is a new connection under the plan.
    if (!row) await assertRoom(tenantId, 'integrations');

    return row
      ? prisma.integration.update({
          where: { id: row.id },
          data: { agentId, status: 'CONNECTED', config: merged, lastError: null },
        })
      : prisma.integration.create({
          data: {
            tenantId,
            agentId,
            type: 'WEBSITE_WIDGET',
            name: 'Website widget',
            status: 'CONNECTED',
            config: merged,
            connectedById: actor?.userId ?? null,
          },
        });
  });

  log.info({ tenantId, agentId, domains: allowedDomains.length }, 'Widget configured');

  return {
    publicKey,
    agent,
    allowedDomains: key.allowedDomains,
    appearance: withoutKey(integration.config),
    installed: Boolean(key.lastUsedAt),
    lastUsedAt: key.lastUsedAt,
  };
}

/** What the dashboard shows (module 25.06). */
export async function widgetSettings(tenantId) {
  const key = await currentKey(tenantId);

  if (!key) {
    return { configured: false, appearance: DEFAULT_APPEARANCE, allowedDomains: [] };
  }

  const integration = await prisma.integration.findFirst({
    where: { tenantId, type: 'WEBSITE_WIDGET', deletedAt: null },
    include: { agent: { select: { id: true, name: true } } },
  });

  return {
    configured: true,
    publicKey: integration?.config?.publicKey ?? null,
    agent: integration?.agent ?? null,
    allowedDomains: key.allowedDomains,
    appearance: { ...DEFAULT_APPEARANCE, ...withoutKey(integration?.config) },
    /*
     * Whether the script has ever actually run on a page. A customer who has
     * pasted the snippet incorrectly otherwise has no way to tell the
     * difference between "not installed" and "nobody has asked anything".
     */
    installed: Boolean(key.lastUsedAt),
    lastUsedAt: key.lastUsedAt,
  };
}

/** Turn the widget off. */
export async function disableWidget(tenantId) {
  const key = await currentKey(tenantId);
  if (!key) throw new NotFoundError('Widget');

  await revokeApiKey(key.id);

  await runAsSystem('disable the widget', () =>
    prisma.integration.updateMany({
      where: { tenantId, type: 'WEBSITE_WIDGET', deletedAt: null },
      data: { status: 'DISCONNECTED', deletedAt: new Date() },
    }),
  );

  log.info({ tenantId }, 'Widget disabled');
  return { disabled: true };
}

/**
 * What the script needs to draw itself (module 25.01).
 *
 * Public, and deliberately small: colours, wording, and the agent's name. No
 * tenant id, no agent id, nothing about the workspace — a page that embeds this
 * should learn nothing it could not already see.
 *
 * @param {string} publicKey
 * @param {string|undefined} origin
 */
export async function widgetBootstrap(publicKey, origin) {
  const key = await authenticateApiKey(publicKey);

  if (!key || key.type !== 'PUBLIC_WIDGET') throw new NotFoundError('Widget');

  // The domain lock applies here too, so an unregistered site cannot even read
  // the customer's wording and colours.
  assertOriginAllowed(key, origin);

  const integration = await runAsSystem('load a widget configuration', () =>
    prisma.integration.findFirst({
      where: { tenantId: key.tenantId, type: 'WEBSITE_WIDGET', deletedAt: null },
      include: { agent: { select: { name: true } } },
    }),
  );

  if (!integration) throw new NotFoundError('Widget');

  return {
    // The key is in the config row but never sent back out: the page already
    // has it, and echoing it adds nothing but a second place to leak it from.
    appearance: { ...DEFAULT_APPEARANCE, ...withoutKey(integration.config) },
    agentName: integration.agent?.name ?? 'Support',
  };
}

/**
 * One question from a visitor (module 25.04).
 *
 * @param {object} params
 * @param {string} params.publicKey
 * @param {string} params.question
 * @param {string} [params.sessionId]  the browser's own id for this conversation
 * @param {string|undefined} params.origin
 */
export async function widgetAsk({ publicKey, question, sessionId, origin }) {
  const key = await authenticateApiKey(publicKey);

  if (!key || key.type !== 'PUBLIC_WIDGET') {
    throw new ForbiddenError('That widget key is not valid.');
  }

  assertOriginAllowed(key, origin);

  if (!key.agentId) {
    throw new ConflictError('This widget is not connected to an agent yet.');
  }

  /*
   * Answered inside a tenant context.
   *
   * The widget's endpoints are public — nothing has authenticated, so nothing
   * has set one, and every tenant-scoped query inside `ask()` is denied by
   * default. `END_USER` because that is exactly who is asking: a visitor to
   * somebody's website, with no account here.
   */
  const context = {
    tenantId: key.tenantId,
    actorType: 'END_USER',
    requestId: `widget:${key.id}`,
  };

  const result = await runWithContext(context, () =>
    ask({
      tenantId: key.tenantId,
      agentId: key.agentId,
      question,
      channel: 'WEB_WIDGET',
      /*
       * The browser's session id keys the conversation. It is a random string
       * the visitor's own browser generated — useful for continuity and trusted
       * for nothing: a forged one reaches another *visitor's* conversation on
       * the same site, which is why nothing sensitive is ever in one.
       */
      externalId: sessionId,
      endUser: { identifier: sessionId, meta: { channel: 'widget', origin } },
      apiKeyId: key.id,
    }),
  );

  await recordUsage({
    tenantId: key.tenantId,
    agentId: key.agentId,
    conversationId: result.conversationId,
    metric: 'MESSAGES',
    quantity: 1,
    unit: 'messages',
    channel: 'widget',
    actorType: 'END_USER',
    resourceType: 'conversation',
    resourceId: result.conversationId,
    idempotencyKey: result.messageId ? `message:${result.messageId}` : undefined,
    meta: { channel: 'widget', answered: result.answered, reason: result.reason },
  });

  /*
   * Deliberately narrow. A visitor gets the answer and its sources; the trace,
   * the model, the token counts and the reason are the customer's business and
   * are visible to them in the dashboard, not on their own website.
   */
  return {
    answer: result.answer,
    answered: result.answered,
    citations: (result.citations ?? []).map((citation) => ({
      label: citation.label,
      marker: citation.marker,
    })),
    conversationId: result.conversationId,
  };
}

// =============================================================================

async function currentKey(tenantId) {
  return prisma.apiKey.findFirst({
    where: { tenantId, type: 'PUBLIC_WIDGET', revokedAt: null },
    orderBy: { createdAt: 'desc' },
  });
}

async function storedAppearance(tenantId) {
  const row = await prisma.integration.findFirst({
    where: { tenantId, type: 'WEBSITE_WIDGET', deletedAt: null },
    select: { config: true },
  });

  return row?.config ?? {};
}

/**
 * The public key, stored in the widget's own row.
 *
 * ## Why this is kept in the clear
 *
 * Every other key in this product is hashed, and that is right: they are
 * secrets, presented once. A widget key is the opposite — it goes into a script
 * tag on a public website, so it is readable by anyone who views the source,
 * and it authorises nothing on its own. The control is the domain lock.
 *
 * A customer therefore has to be able to read it *again* — after they change
 * laptop, or hand the snippet to whoever maintains their site. Hashing
 * something designed to be published, and then making them re-issue it and
 * re-edit their website when they lose it, protects nobody.
 *
 * It lives here rather than in `keyPrefix` because that field means "the first
 * sixteen characters" everywhere else, and `authenticateApiKey` looks up on it.
 */
async function storedPublicKey(tenantId) {
  const row = await prisma.integration.findFirst({
    where: { tenantId, type: 'WEBSITE_WIDGET', deletedAt: null },
    select: { config: true },
  });

  return row?.config?.publicKey ?? null;
}

/** The appearance, without the key that shares its row. */
function withoutKey(config) {
  const { publicKey: _ignored, ...appearance } = config ?? {};
  return appearance;
}

function sameDomains(a = [], b = []) {
  const left = [...a].map((d) => String(d).toLowerCase()).sort();
  const right = [...b].map((d) => String(d).toLowerCase()).sort();
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

export { DEFAULT_APPEARANCE };
