import { Router } from 'express';

import adminBillingRoutes from './admin/billing.routes.js';
import adminContractRoutes from './admin/contracts.routes.js';
import adminEmailRoutes from './admin/emails.routes.js';
import adminLeadRoutes from './admin/leads.routes.js';
import adminNotificationRoutes from './admin/notifications.routes.js';
import adminPlanRoutes from './admin/plans.routes.js';
import adminAddOnRoutes from './admin/add-ons.routes.js';
import adminQuotaRequestRoutes from './admin/quota-requests.routes.js';
import adminPlatformUsageRoutes from './admin/platform-usage.routes.js';
import adminRevenueRoutes from './admin/revenue.routes.js';
import adminSubscriptionRoutes from './admin/subscriptions.routes.js';
import adminConsoleRoutes from './admin/console.routes.js';
import adminTodayRoutes from './admin/today.routes.js';
import adminTicketRoutes from './admin/tickets.routes.js';
import adminUsageRoutes from './admin/usage.routes.js';
import adminTenantRoutes from './admin/tenants.routes.js';
import apiKeyRoutes from './api-keys.routes.js';
import authRoutes from './auth.routes.js';
import billingRoutes from './billing.routes.js';
import agentRoutes from './agents.routes.js';
import botRoutes from './bots.routes.js';
import inboxRoutes from './inbox.routes.js';
import trainingRoutes from './training.routes.js';
import billingWebhookRoutes from './billing.webhook.routes.js';
import healthRoutes from './health.routes.js';
import publicContractRoutes from './contracts.public.routes.js';
import fileRoutes from './files.routes.js';
import publicEmailRoutes from './emails.public.routes.js';
import publicLeadRoutes from './leads.public.routes.js';
import notificationRoutes from './notifications.routes.js';
import voiceWebhookRoutes from './voice.webhook.routes.js';
import whatsappWebhookRoutes from './whatsapp.webhook.routes.js';
import webhookRoutes from './webhooks.routes.js';
import publicPlanRoutes from './plans.public.routes.js';
import publicSiteRoutes from './site.public.routes.js';
import dataSyncRoutes from './data-sync.routes.js';
import knowledgeDatabaseRoutes from './knowledge-databases.routes.js';
import callingRoutes from './calling.routes.js';
import callingWebhookRoutes from './calling.webhook.routes.js';
import adminCallingRoutes from './admin/calling.routes.js';
import publicApiRoutes from './public-api.routes.js';
import reportRoutes from './reports.routes.js';
import telegramWebhookRoutes from './telegram.webhook.routes.js';
import widgetPublicRoutes from './widget.public.routes.js';
import tenantRoutes from './tenant.routes.js';
import ticketRoutes from './tickets.routes.js';

/**
 * The v1 route table.
 *
 * Groups are mounted in the order of the API Route Reference (spec §6). Each
 * later phase adds its own router here and nowhere else:
 *
 *   Phase 3  → admin/leads.routes.js     /v1/admin/leads/*
 *   Phase 4  → admin/contracts.routes.js /v1/admin/contracts/*
 *   Phase 5  → admin/plans.routes.js     /v1/admin/plans/*
 *   Phase 6  → admin/tenants.routes.js   /v1/admin/tenants/*
 *   Phase 7  → billing.routes.js         /v1/billing/*
 *   Phase 8  → admin/subscriptions.routes.js /v1/admin/subscriptions/*
 *   Phase 12 → tenant.routes.js          /v1/tenant/*
 *   Phase 13 → agents.routes.js          /v1/agents/*
 *   Phase 20 → chat.routes.js            /v1/chat
 *   Phase 28 → reports.routes.js         /v1/reports/*
 *   …
 */
const router = Router();

// Health first: it must answer even if something below fails to initialise.
router.use(healthRoutes);

/*
 * Every sub-router is mounted under an explicit prefix.
 *
 * Mounting at `/` instead would leak that router's `router.use(...)` middleware
 * onto every request that reaches it — the API-key router's `requireTenantUser`
 * would reject admin requests to entirely unrelated paths, which is exactly the
 * kind of failure that looks like a broken token rather than a routing mistake.
 */
router.use('/auth', authRoutes);
router.use('/api-keys', apiKeyRoutes);
router.use('/ai-agents', agentRoutes);

// Phase 3
router.use('/leads', publicLeadRoutes);
router.use('/admin/leads', adminLeadRoutes);

// Phase 4
router.use('/contracts', publicContractRoutes);
router.use('/admin/contracts', adminContractRoutes);
router.use('/files', fileRoutes);

// Phase 5
router.use('/plans', publicPlanRoutes);
// Phase 41: the public website's settings and legal pages.
router.use('/public/site', publicSiteRoutes);
router.use('/admin/plans', adminPlanRoutes);
router.use('/admin/add-ons', adminAddOnRoutes);
router.use('/admin/quota-requests', adminQuotaRequestRoutes);
router.use('/admin/platform-usage', adminPlatformUsageRoutes);

// Phase 6 — the customer directory also owns impersonation, which is tenant-scoped.
router.use('/admin/tenants', adminTenantRoutes);

// Phase 7 — the webhook is mounted before the authenticated billing routes so a
// gateway callback never passes through tenant auth it cannot satisfy.
router.use('/billing/webhook', billingWebhookRoutes);
router.use('/billing', billingRoutes);
router.use('/admin/billing', adminBillingRoutes);

// Phase 8
router.use('/admin/subscriptions', adminSubscriptionRoutes);

// Phase 9
router.use('/admin/revenue', adminRevenueRoutes);

// Phase 29 — what each tenant costs to serve against what they pay.
router.use('/admin/usage', adminUsageRoutes);

// Phase 12 — a customer administering their own workspace. Every route here
// takes its tenant from the session, never from the client.
router.use('/tenant', tenantRoutes);

// Phase 11 — one router for both realms: an admin and a tenant user ask the
// same questions about their own notifications.
router.use('/notifications', notificationRoutes);
// Phase 21 — inbound telephone calls. Public like the payment webhook, and
// authorised the same way: a signature over the request, not a bearer token,
// because a telephone network has nowhere to put one.
router.use('/voice/telephony', voiceWebhookRoutes);
// 2026-12-21: the calling agent's line, signed per workspace account.
router.use('/voice/agent', callingWebhookRoutes);

// Phase 22 — one URL for every customer's WhatsApp. Which tenant a delivery
// belongs to is decided by the phone number inside the payload, and the
// signature is checked against *that* tenant's secret.
// Phase 25 — the embed script and the endpoints it calls. Open to any origin,
// because the callers are customers' own websites; what protects them is the
// domain lock on the public key, not a CORS list.
router.use('/widget', widgetPublicRoutes);

router.use('/webhooks/whatsapp', whatsappWebhookRoutes);
// Telegram pushes here (2026-11-18). Before '/webhooks', for the reason the line above gives.
router.use('/webhooks/telegram', telegramWebhookRoutes);

router.use('/webhooks', webhookRoutes);
router.use('/admin/notifications', adminNotificationRoutes);

// Phase 10 — the unsubscribe link is public: it is clicked from an email by
// somebody who is very likely not logged in.
router.use('/emails', publicEmailRoutes);
router.use('/admin/emails', adminEmailRoutes);

// Phase 28 — the Reports Generator, at the path the spec names (§6 "Reports").
// Dashboard users only: a report is a file of the customer's data, generated
// in the background, and not part of the frozen public API.
router.use('/reports', reportRoutes);

// Phase 31 — support tickets: the customer's side at the path the spec names
// (§6 "Support"), the queue under /admin.
router.use('/tickets', ticketRoutes);
router.use('/admin/tickets', adminTicketRoutes);

// Phase 38 — bots: visual flows that run on a channel before the AI agent.
router.use('/bots', botRoutes);
// Phase 39 — the inbox: every conversation, whoever answered it.
router.use('/inbox', inboxRoutes);
// Agent training: trained answers and live APIs (2026-11-18).
router.use('/training', trainingRoutes);
// 2026-12-11: keeping an agent in step with the customer's platform.
router.use('/data-sync', dataSyncRoutes);
// 2026-12-22: databases an agent learns from, table by table.
router.use('/knowledge-databases', knowledgeDatabaseRoutes);
// 2026-12-21: the calling agent, and our controls over it.
router.use('/calling', callingRoutes);
router.use('/admin/calling', adminCallingRoutes);

// Phase 36: staff, the audit log and the system overview (Super Admin).
router.use('/admin/console', adminConsoleRoutes);
router.use('/admin/today', adminTodayRoutes);

/*
 * Phase 26 — the frozen public API, mounted last and at the root.
 *
 * At the root because its URLs are part of the contract: an SDK user writes
 * `POST /v1/chat`, not `/v1/some-namespace/chat`. It is the one router allowed
 * to do this, and it is safe here for two reasons — every path it claims is
 * explicit and unclaimed above, and it attaches its authentication per route
 * rather than with `router.use`, so a request matching nothing falls through to
 * the 404 handler instead of being told it needs a key.
 *
 * Last, so nothing here can shadow a route defined above it.
 */
router.use('/', publicApiRoutes);

router.get('/', (req, res) => {
  res.json({
    name: 'AI-Agent SaaS Platform API',
    version: 'v1',
    documentation: '/docs',
    status: 'ok',
  });
});

export default router;
