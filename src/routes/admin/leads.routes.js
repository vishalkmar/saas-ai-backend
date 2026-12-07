import { Router } from 'express';

import { asyncHandler } from '../../lib/async-handler.js';
import { identify, requireAdmin } from '../../middleware/authenticate.middleware.js';
import { requireAdminPermission as can } from '../../middleware/authorize.middleware.js';
import { validate } from '../../middleware/validate.middleware.js';
import {
  addNoteSchema,
  convertLeadSchema,
  createLeadSchema,
  leadIdParam,
  listLeadsQuerySchema,
  updateLeadSchema,
  updateStageSchema,
} from '../../schemas/lead.schemas.js';
import {
  addNote,
  archiveLead,
  convertToTenant,
  createLead,
  exportLeadsCsv,
  getLead,
  getPipeline,
  listLeads,
  updateLead,
  updateStage,
} from '../../services/lead.service.js';

const router = Router();

/**
 * UTF-8 byte-order mark. Excel decodes a CSV as the system codepage unless the
 * file starts with one, which turns every accented name into mojibake. Written
 * as an escape so it is visible in the source instead of being an invisible
 * character somebody deletes by accident.
 */
const BOM = String.fromCharCode(0xfeff);

/**
 * Admin lead pipeline (spec §6, "Admin — Leads").
 *
 * Per the roles matrix (§10.1), Sales owns this area. Support Agents get read
 * access — a customer asking "did you get my enquiry?" is a support call — but
 * cannot move a lead or convert one. Super Admin passes every check implicitly.
 */
router.use(identify, requireAdmin);

// -----------------------------------------------------------------------------
// Read
// -----------------------------------------------------------------------------

router.get(
  '/pipeline',
  can('leads:read'),
  validate({ query: listLeadsQuerySchema.partial() }),
  asyncHandler(async (req, res) => {
    res.json(await getPipeline(req.query));
  }),
);

/**
 * Mounted before `/:id` on purpose — Express matches in order, so a route
 * defined after a `/:id` pattern would be swallowed by it and `export` would
 * arrive as a lead id.
 */
router.get(
  '/export',
  can('leads:export'),
  validate({ query: listLeadsQuerySchema.partial() }),
  asyncHandler(async (req, res) => {
    const { csv, count } = await exportLeadsCsv(req.query);
    const filename = `leads-${new Date().toISOString().slice(0, 10)}.csv`;

    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.setHeader('X-Total-Count', String(count));
    // A UTF-8 BOM, written as an escape rather than a literal so it is visible
    // in the source. Without it Excel decodes the file as the system codepage
    // and mangles every accented name.
    res.send(BOM + csv);
  }),
);

router.get(
  '/',
  can('leads:read'),
  validate({ query: listLeadsQuerySchema }),
  asyncHandler(async (req, res) => {
    res.json(await listLeads(req.query));
  }),
);

router.get(
  '/:id',
  can('leads:read'),
  validate({ params: leadIdParam }),
  asyncHandler(async (req, res) => {
    res.json({ data: await getLead(req.params.id) });
  }),
);

// -----------------------------------------------------------------------------
// Write
// -----------------------------------------------------------------------------

router.post(
  '/',
  can('leads:create'),
  validate({ body: createLeadSchema }),
  asyncHandler(async (req, res) => {
    res.status(201).json({ data: await createLead(req.body) });
  }),
);

router.patch(
  '/:id',
  can('leads:update'),
  validate({ params: leadIdParam, body: updateLeadSchema }),
  asyncHandler(async (req, res) => {
    res.json({ data: await updateLead(req.params.id, req.body) });
  }),
);

router.patch(
  '/:id/stage',
  can('leads:update'),
  validate({ params: leadIdParam, body: updateStageSchema }),
  asyncHandler(async (req, res) => {
    res.json({ data: await updateStage(req.params.id, req.body) });
  }),
);

router.post(
  '/:id/notes',
  can('leads:update'),
  validate({ params: leadIdParam, body: addNoteSchema }),
  asyncHandler(async (req, res) => {
    res.status(201).json({ data: await addNote(req.params.id, req.body.body) });
  }),
);

router.post(
  '/:id/convert',
  can('leads:convert'),
  validate({ params: leadIdParam, body: convertLeadSchema }),
  asyncHandler(async (req, res) => {
    // Creates a PENDING tenant only. Activation is a separate, explicit admin
    // action in Phase 6 — see lead.service.js.
    res.status(201).json({ data: await convertToTenant(req.params.id, req.body) });
  }),
);

router.delete(
  '/:id',
  can('leads:delete'),
  validate({ params: leadIdParam }),
  asyncHandler(async (req, res) => {
    await archiveLead(req.params.id, req.query.reason);
    res.status(204).end();
  }),
);

export default router;
