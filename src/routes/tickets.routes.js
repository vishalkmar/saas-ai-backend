import { Router } from 'express';

import { asyncHandler } from '../lib/async-handler.js';
import { identify, requireTenantUser } from '../middleware/authenticate.middleware.js';
import { requireTenantPermission } from '../middleware/authorize.middleware.js';
import { createLimiter } from '../middleware/rate-limit.middleware.js';
import { noBody, validate } from '../middleware/validate.middleware.js';
import {
  listTenantTicketsQuery,
  raiseTicketSchema,
  tenantReplySchema,
  ticketIdParam,
} from '../schemas/support.schemas.js';
import {
  getTenantTicket,
  listTenantTickets,
  raiseTicket,
  tenantClose,
  tenantReply,
} from '../services/support.service.js';

/**
 * A customer's support tickets (spec §6 "Support"; Phase 31).
 *
 *   GET  /v1/tickets             the workspace's tickets
 *   POST /v1/tickets             raise one
 *   GET  /v1/tickets/:id         one ticket and its public thread
 *   POST /v1/tickets/:id/reply   answer
 *   POST /v1/tickets/:id/close   "this is sorted"
 *
 * Every member of the workspace can raise and read the workspace's tickets: a
 * support history only one person can see is lost the day they leave.
 */
const router = Router();

router.use(identify, requireTenantUser);

/** Ten tickets an hour per person is generous for people and stops a loop. */
const raiseLimiter = createLimiter({ windowMs: 60 * 60_000, limit: 10, prefix: 'rl:ticket:' });

router.get(
  '/',
  requireTenantPermission('support:read'),
  validate({ query: listTenantTicketsQuery }),
  asyncHandler(async (req, res) => {
    res.json({ data: await listTenantTickets(req.auth.tenantId, req.query) });
  }),
);

router.post(
  '/',
  requireTenantPermission('support:create'),
  raiseLimiter,
  validate({ body: raiseTicketSchema }),
  asyncHandler(async (req, res) => {
    const ticket = await raiseTicket({ tenantId: req.auth.tenantId, userId: req.auth.userId, ...req.body });
    res.status(201).json({ data: ticket });
  }),
);

router.get(
  '/:id',
  requireTenantPermission('support:read'),
  validate({ params: ticketIdParam }),
  asyncHandler(async (req, res) => {
    res.json({ data: await getTenantTicket(req.auth.tenantId, req.params.id) });
  }),
);

router.post(
  '/:id/reply',
  requireTenantPermission('support:create'),
  validate({ params: ticketIdParam, body: tenantReplySchema }),
  asyncHandler(async (req, res) => {
    const ticket = await tenantReply({
      tenantId: req.auth.tenantId,
      userId: req.auth.userId,
      ticketId: req.params.id,
      body: req.body.body,
    });
    res.json({ data: ticket });
  }),
);

router.post(
  '/:id/close',
  requireTenantPermission('support:create'),
  validate({ params: ticketIdParam, body: noBody }),
  asyncHandler(async (req, res) => {
    res.json({ data: await tenantClose({ tenantId: req.auth.tenantId, ticketId: req.params.id }) });
  }),
);

export default router;
