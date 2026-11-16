import { Router } from 'express';

import { asyncHandler } from '../../lib/async-handler.js';
import { prisma } from '../../lib/prisma.js';
import { runAsSystem } from '../../lib/tenant-scope.js';
import { identify, requireAdmin } from '../../middleware/authenticate.middleware.js';
import { requireAdminRole } from '../../middleware/authorize.middleware.js';
import { validate } from '../../middleware/validate.middleware.js';
import {
  queueQuerySchema,
  staffReplySchema,
  ticketIdParam,
  updateTicketSchema,
} from '../../schemas/support.schemas.js';
import {
  getTicketForStaff,
  listAssignees,
  listQueue,
  staffReply,
  updateTicket,
} from '../../services/support.service.js';

/**
 * The support queue (module 31.04).
 *
 *   GET   /v1/admin/tickets               the queue, soonest-due first
 *   GET   /v1/admin/tickets/assignees     who a ticket can be given to
 *   GET   /v1/admin/tickets/:id           a ticket, internal notes included
 *   POST  /v1/admin/tickets/:id/reply     reply, or leave an internal note
 *   PATCH /v1/admin/tickets/:id           status, priority, category, owner
 *
 * Every staff member can read the queue — Sales asking "is this customer
 * having problems?" before a renewal call is a fair question. Only Support
 * (and Super Admin) can answer, assign or move a ticket (spec §10).
 */
const router = Router();

router.use(identify, requireAdmin);

const canRead = requireAdminRole('SUPPORT_AGENT', 'FINANCE_ADMIN', 'SALES');
const canWork = requireAdminRole('SUPPORT_AGENT');

router.get(
  '/',
  canRead,
  validate({ query: queueQuerySchema }),
  asyncHandler(async (req, res) => {
    const { tickets, summary } = await listQueue(req.query, req.auth.userId);
    res.json({ data: tickets, summary });
  }),
);

router.get(
  '/assignees',
  canRead,
  asyncHandler(async (_req, res) => {
    res.json({ data: await listAssignees() });
  }),
);

router.get(
  '/:id',
  canRead,
  validate({ params: ticketIdParam }),
  asyncHandler(async (req, res) => {
    res.json({ data: await getTicketForStaff(req.params.id) });
  }),
);

router.post(
  '/:id/reply',
  canWork,
  validate({ params: ticketIdParam, body: staffReplySchema }),
  asyncHandler(async (req, res) => {
    const staff = await runAsSystem('load the replying staff member', () =>
      prisma.adminStaff.findUnique({ where: { id: req.auth.userId }, select: { id: true, firstName: true } }),
    );
    res.json({ data: await staffReply({ ticketId: req.params.id, staff, ...req.body }) });
  }),
);

router.patch(
  '/:id',
  canWork,
  validate({ params: ticketIdParam, body: updateTicketSchema }),
  asyncHandler(async (req, res) => {
    res.json({ data: await updateTicket({ ticketId: req.params.id, patch: req.body }) });
  }),
);

export default router;
