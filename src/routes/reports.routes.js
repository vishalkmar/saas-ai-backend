import { Router } from 'express';

import { asyncHandler } from '../lib/async-handler.js';
import { identify, requireTenantUser } from '../middleware/authenticate.middleware.js';
import { requireTenantPermission } from '../middleware/authorize.middleware.js';
import { noBody, validate } from '../middleware/validate.middleware.js';
import { generateReportSchema, listReportsQuerySchema, reportIdParam } from '../schemas/report.schemas.js';
import {
  deleteReport,
  downloadReport,
  getReport,
  listReports,
  requestReport,
  rerunReport,
} from '../services/report.service.js';

/**
 * The Reports Generator (spec §6 "Reports"; Phase 28).
 *
 *   POST   /v1/reports/generate
 *   GET    /v1/reports
 *   GET    /v1/reports/:id
 *   GET    /v1/reports/:id/download
 *   POST   /v1/reports/:id/rerun
 *   DELETE /v1/reports/:id
 *
 * **Owners and Editors.** The spec's role table gives Reports to the Editor
 * and not to the Developer, whose job is keys and integrations. A report reads
 * the whole workspace's conversations and, when connected, the customer's own
 * database — that is business data, not developer tooling.
 *
 * Generation answers `202 Accepted` with the report row: the file is made in
 * the background and the screen polls the row until it is ready.
 */
const router = Router();

router.use(identify, requireTenantUser);

router.post(
  '/generate',
  requireTenantPermission('reports:generate'),
  validate({ body: generateReportSchema }),
  asyncHandler(async (req, res) => {
    const report = await requestReport({
      tenantId: req.auth.tenantId,
      userId: req.auth.userId,
      ...req.body,
    });
    res.status(202).json({ data: report });
  }),
);

router.get(
  '/',
  requireTenantPermission('reports:read'),
  validate({ query: listReportsQuerySchema }),
  asyncHandler(async (req, res) => {
    const { reports, quota } = await listReports(req.auth.tenantId, req.query);
    res.json({ data: reports, quota });
  }),
);

router.get(
  '/:id',
  requireTenantPermission('reports:read'),
  validate({ params: reportIdParam }),
  asyncHandler(async (req, res) => {
    res.json({ data: await getReport(req.auth.tenantId, req.params.id) });
  }),
);

/**
 * The file itself (module 28.06).
 *
 * Always through this route, never a storage URL: a report is the customer's
 * data, and the only check that it is *theirs* is the tenant filter here.
 */
router.get(
  '/:id/download',
  requireTenantPermission('reports:read'),
  validate({ params: reportIdParam }),
  asyncHandler(async (req, res) => {
    const file = await downloadReport(req.auth.tenantId, req.params.id);

    res.setHeader('Content-Type', file.contentType);
    res.setHeader('Content-Length', String(file.buffer.length));
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="${file.filename.replace(/"/g, '')}"; filename*=UTF-8''${encodeURIComponent(file.filename)}`,
    );
    // Somebody else's report must never come out of a shared cache.
    res.setHeader('Cache-Control', 'private, no-store');
    res.end(file.buffer);
  }),
);

router.post(
  '/:id/rerun',
  requireTenantPermission('reports:generate'),
  validate({ body: noBody, params: reportIdParam }),
  asyncHandler(async (req, res) => {
    const report = await rerunReport(req.auth.tenantId, req.params.id, req.auth.userId);
    res.status(202).json({ data: report });
  }),
);

router.delete(
  '/:id',
  requireTenantPermission('reports:delete'),
  validate({ params: reportIdParam }),
  asyncHandler(async (req, res) => {
    await deleteReport(req.auth.tenantId, req.params.id);
    res.status(204).end();
  }),
);

export default router;
