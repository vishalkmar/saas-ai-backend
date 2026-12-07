import { Router } from 'express';

import { asyncHandler } from '../../lib/async-handler.js';
import { identify, requireAdmin } from '../../middleware/authenticate.middleware.js';
import { requireAdminPermission as can } from '../../middleware/authorize.middleware.js';
import { auditAction } from '../../middleware/audit.middleware.js';
import { noBody, validate } from '../../middleware/validate.middleware.js';
import {
  adminSuppressionSchema,
  emailHealthQuerySchema,
  listEmailLogsQuerySchema,
  previewTemplateSchema,
  revertTemplateSchema,
  saveTemplateSchema,
  templateKeyParam,
} from '../../schemas/email.schemas.js';
import {
  getTemplate,
  listTemplates,
  previewTemplate,
  revertTemplate,
  saveTemplate,
} from '../../services/email-template.service.js';
import {
  getEmailHealth,
  listEmailLogs,
  listSuppressions,
  runEmailRetries,
  suppress,
  unsuppress,
} from '../../services/email.service.js';

const router = Router();

/**
 * Email templates and the send log (spec §6, "Admin — Email Templates").
 *
 * Reading is open to any admin — Support needs to see whether a customer was
 * actually emailed, which is half of every "I never got it" conversation.
 * **Editing a template is Super Admin only**: these messages go out over the
 * company's name to every customer, and a bad edit is visible to all of them
 * before anyone notices.
 */
router.use(identify, requireAdmin);

// --- literal paths first; Express matches in declaration order ---------------

router.get(
  '/health',
  can('emails:read'),
  asyncHandler(async (req, res) => {
    const { sinceDays } = emailHealthQuerySchema.parse(req.query);
    res.json({ data: await getEmailHealth({ sinceDays }) });
  }),
);

router.get(
  '/logs',
  can('emails:read'),
  validate({ query: listEmailLogsQuerySchema }),
  asyncHandler(async (req, res) => {
    res.json(await listEmailLogs(req.query));
  }),
);

/**
 * Run the retry sweep by hand.
 *
 * Defaults to a dry run, like every other job on the platform: seeing what
 * would be re-sent is a different decision from re-sending it.
 */
router.post(
  '/retry',
  auditAction('job.run_manually', { entityType: 'Job', entityId: () => 'email-retry' }),
  validate({ body: noBody }),
  can('emails:manage_delivery'),
  asyncHandler(async (req, res) => {
    res.json({ data: await runEmailRetries({ dryRun: req.query.dryRun !== 'false' }) });
  }),
);

// --- suppression list --------------------------------------------------------

router.get(
  '/suppressions',
  can('emails:read'),
  asyncHandler(async (req, res) => {
    const email = String(req.query.email ?? '').trim();
    if (!email) {
      res.json({ data: [] });
      return;
    }
    res.json({ data: await listSuppressions(email) });
  }),
);

/**
 * Suppress by hand — for a bounce the provider told us about out of band, or a
 * customer who asked support instead of clicking the link.
 */
router.post(
  '/suppressions',
  auditAction('email.suppression_added', {
    entityType: 'EmailSuppression',
    entityId: (req) => req.body.email,
    after: (req) => req.body,
  }),
  can('emails:manage_delivery'),
  validate({ body: adminSuppressionSchema }),
  asyncHandler(async (req, res) => {
    res.status(201).json({
      data: await suppress({ ...req.body, source: 'admin' }),
    });
  }),
);

router.delete(
  '/suppressions',
  auditAction('email.suppression_removed', {
    entityType: 'EmailSuppression',
    entityId: (req) => req.body.email,
    after: (req) => req.body,
  }),
  can('emails:manage_delivery'),
  validate({ body: adminSuppressionSchema.pick({ email: true, category: true }) }),
  asyncHandler(async (req, res) => {
    await unsuppress(req.body.email, req.body.category);
    res.status(204).end();
  }),
);

// --- templates ---------------------------------------------------------------

router.get(
  '/templates',
  can('emails:read'),
  asyncHandler(async (req, res) => {
    res.json({ data: await listTemplates() });
  }),
);

router.get(
  '/templates/:key',
  can('emails:read'),
  validate({ params: templateKeyParam }),
  asyncHandler(async (req, res) => {
    res.json({ data: await getTemplate(req.params.key) });
  }),
);

/**
 * Preview with sample data, or with unsaved edits.
 *
 * A POST rather than a GET because the draft body travels in the request —
 * a template body does not fit in a query string, and putting it there would
 * write every draft into the access log.
 */
router.post(
  '/templates/:key/preview',
  can('emails:read'),
  validate({ params: templateKeyParam, body: previewTemplateSchema }),
  asyncHandler(async (req, res) => {
    res.json({ data: await previewTemplate(req.params.key, req.body) });
  }),
);

/** Saves as a **new version**; the previous one is kept and deactivated. */
router.put(
  '/templates/:key',
  can('emails:edit_templates'),
  validate({ params: templateKeyParam, body: saveTemplateSchema }),
  asyncHandler(async (req, res) => {
    res.json({ data: await saveTemplate(req.params.key, req.body) });
  }),
);

router.post(
  '/templates/:key/revert',
  can('emails:edit_templates'),
  validate({ params: templateKeyParam, body: revertTemplateSchema }),
  asyncHandler(async (req, res) => {
    res.json({ data: await revertTemplate(req.params.key, req.body.reason) });
  }),
);

export default router;
