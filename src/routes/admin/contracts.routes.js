import { Router } from 'express';

import { asyncHandler } from '../../lib/async-handler.js';
import { identify, requireAdmin } from '../../middleware/authenticate.middleware.js';
import { requireAdminPermission as can } from '../../middleware/authorize.middleware.js';
import { auditAction, jobName } from '../../middleware/audit.middleware.js';
import { noBody, validate } from '../../middleware/validate.middleware.js';
import {
  cancelContractSchema,
  contractIdParam,
  createContractSchema,
  listContractsQuerySchema,
  sendContractSchema,
  upsertTemplateSchema,
} from '../../schemas/contract.schemas.js';
import {
  cancelContract,
  createContract,
  expireStaleContracts,
  getContract,
  listContracts,
  listTemplates,
  renderPdf,
  runRenewalReminders,
  sendContract,
  uploadSignedCopy,
  upsertTemplate,
} from '../../services/contract.service.js';

const router = Router();

/**
 * Admin contracts (spec §6, "Admin — Contracts").
 *
 * Sales creates and sends; Finance reads (they raise the setup invoice against
 * a signed contract and need the negotiated numbers). Templates are Super Admin
 * only — they are the platform's legal boilerplate, not a per-deal setting.
 */
router.use(identify, requireAdmin);

// --- templates ---------------------------------------------------------------
// Declared before `/:id` so "templates" is not parsed as a contract id.

router.get(
  '/templates',
  can('contracts:read'),
  asyncHandler(async (req, res) => {
    res.json({ data: await listTemplates() });
  }),
);

router.post(
  '/templates',
  can('contracts:manage_templates'),
  validate({ body: upsertTemplateSchema }),
  asyncHandler(async (req, res) => {
    res.status(201).json({ data: await upsertTemplate(req.body) });
  }),
);

// --- scheduled jobs, runnable by hand until Phase 8 owns the scheduler -------

router.post(
  '/jobs/renewal-reminders',
  auditAction('job.run_manually', { entityType: 'Job', entityId: jobName }),
  validate({ body: noBody }),
  can('contracts:run_jobs'),
  asyncHandler(async (req, res) => {
    res.json(await runRenewalReminders());
  }),
);

router.post(
  '/jobs/expire-stale',
  auditAction('job.run_manually', { entityType: 'Job', entityId: jobName }),
  validate({ body: noBody }),
  can('contracts:run_jobs'),
  asyncHandler(async (req, res) => {
    res.json(await expireStaleContracts());
  }),
);

// --- contracts ---------------------------------------------------------------

router.get(
  '/',
  can('contracts:read'),
  validate({ query: listContractsQuerySchema }),
  asyncHandler(async (req, res) => {
    res.json(await listContracts(req.query));
  }),
);

router.post(
  '/',
  can('contracts:create'),
  validate({ body: createContractSchema }),
  asyncHandler(async (req, res) => {
    res.status(201).json({ data: await createContract(req.body) });
  }),
);

router.get(
  '/:id',
  can('contracts:read'),
  validate({ params: contractIdParam }),
  asyncHandler(async (req, res) => {
    res.json({ data: await getContract(req.params.id) });
  }),
);

router.get(
  '/:id/pdf',
  can('contracts:read'),
  validate({ params: contractIdParam }),
  asyncHandler(async (req, res) => {
    const contract = await getContract(req.params.id);
    // Rendered, never stored: downloading a document must not add a version to
    // its history. New versions are issued only on send and on signature.
    const buffer = await renderPdf(req.params.id);

    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `inline; filename="${contract.number}.pdf"`);
    res.send(buffer);
  }),
);

router.post(
  '/:id/send',
  can('contracts:send'),
  validate({ params: contractIdParam, body: sendContractSchema }),
  asyncHandler(async (req, res) => {
    res.json({ data: await sendContract(req.params.id, req.body) });
  }),
);

router.post(
  '/:id/upload-signed',
  can('contracts:mark_signed'),
  validate({ params: contractIdParam }),
  asyncHandler(async (req, res) => {
    // Raw PDF bytes on the body — no multipart parser is pulled in for a single
    // endpoint that accepts exactly one file of one type.
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);

    const contract = await uploadSignedCopy(req.params.id, {
      buffer: Buffer.concat(chunks),
      filename: req.get('x-filename') ?? 'signed.pdf',
      signerName: req.get('x-signer-name') ?? undefined,
    });

    res.json({ data: contract });
  }),
);

router.post(
  '/:id/cancel',
  can('contracts:cancel'),
  validate({ params: contractIdParam, body: cancelContractSchema }),
  asyncHandler(async (req, res) => {
    res.json({ data: await cancelContract(req.params.id, req.body.reason) });
  }),
);

export default router;
