import { Router } from 'express';

import { asyncHandler } from '../lib/async-handler.js';
import { identify, requireTenantUser } from '../middleware/authenticate.middleware.js';
import { requireTenantPermission as can } from '../middleware/authorize.middleware.js';
import { chatLimiter } from '../middleware/rate-limit.middleware.js';
import { noBody, validate } from '../middleware/validate.middleware.js';
import {
  callOneSchema,
  callsQuerySchema,
  campaignSchema,
  campaignStatusSchema,
  connectPhoneSchema,
  contactsSchema,
  createCallingAgentSchema,
  daysQuerySchema,
  doNotCallSchema,
  idParam,
  markCallSchema,
  saySchema,
  startTestSchema,
  updateCallingAgentSchema,
  updateCampaignSchema,
} from '../schemas/calling.schemas.js';
import { dialSoon } from '../services/calling-line.service.js';
import * as calling from '../services/calling.service.js';

/**
 * The calling agent's console (2026-12-21), `/v1/calling`.
 *
 * `calling:read` sees; `calling:operate` runs campaigns, calls and tests and
 * marks results; `calling:manage` changes the agent itself and its phone line.
 */
const router = Router();
router.use(identify, requireTenantUser);

const tenant = (req) => req.auth.tenantId;
/** Answer with whatever the service returns. */
const reply = (fn, status = 200) =>
  asyncHandler(async (req, res) => {
    res.status(status).json({ data: await fn(req) });
  });

// --- dashboard and setup -----------------------------------------------------

router.get('/dashboard', can('calling:read'), validate({ query: daysQuerySchema }), reply((req) => calling.dashboard(tenant(req), req.query)));

router.get(
  '/agent',
  can('calling:read'),
  reply(async (req) => {
    const agent = await calling.findCallingAgent(tenant(req));
    return {
      options: calling.callingOptions(),
      agent: agent ? calling.presentAgent(agent) : null,
      readiness: agent ? await calling.readiness(tenant(req), agent) : null,
      incoming: calling.incomingAddresses(),
    };
  }),
);
router.post('/agent', can('calling:manage'), validate({ body: createCallingAgentSchema }), reply((req) => calling.createCallingAgent(tenant(req), req.body, req.auth.userId), 201));
router.patch(
  '/agent',
  can('calling:manage'),
  validate({ body: updateCallingAgentSchema }),
  reply(async (req) => {
    const agent = await calling.updateCallingAgent(tenant(req), req.body);
    if (req.body.status === 'ACTIVE') dialSoon(tenant(req));
    return agent;
  }),
);

router.put('/phone', can('calling:manage'), validate({ body: connectPhoneSchema }), reply((req) => calling.connectPhone(tenant(req), req.body)));
router.post('/phone/platform', can('calling:manage'), validate({ body: noBody }), reply((req) => calling.usePlatformNumber(tenant(req))));
router.delete('/phone', can('calling:manage'), reply((req) => calling.disconnectPhone(tenant(req))));
router.post('/approval', can('calling:manage'), validate({ body: noBody }), reply((req) => calling.requestApproval(tenant(req))));

// --- campaigns ---------------------------------------------------------------

router.get('/campaigns', can('calling:read'), reply((req) => calling.listCampaigns(tenant(req))));
router.post('/campaigns', can('calling:operate'), validate({ body: campaignSchema }), reply((req) => calling.createCampaign(tenant(req), req.body), 201));
router.get('/campaigns/:id', can('calling:read'), validate({ params: idParam }), reply((req) => calling.getCampaign(tenant(req), req.params.id)));
router.patch('/campaigns/:id', can('calling:operate'), validate({ params: idParam, body: updateCampaignSchema }), reply((req) => calling.updateCampaign(tenant(req), req.params.id, req.body)));
router.post(
  '/campaigns/:id/contacts',
  can('calling:operate'),
  validate({ params: idParam, body: contactsSchema }),
  reply(async (req) => {
    const result = await calling.addContacts(tenant(req), req.params.id, req.body.contacts, req.auth.userId);
    dialSoon(tenant(req));
    return result;
  }),
);
router.post(
  '/campaigns/:id/status',
  can('calling:operate'),
  validate({ params: idParam, body: campaignStatusSchema }),
  reply(async (req) => {
    const campaign = await calling.setCampaignStatus(tenant(req), req.params.id, req.body, req.auth.userId);
    if (campaign.status === 'RUNNING') dialSoon(tenant(req));
    return campaign;
  }),
);
router.delete('/campaigns/:id', can('calling:operate'), validate({ params: idParam }), reply((req) => calling.deleteCampaign(tenant(req), req.params.id)));

// --- calls -------------------------------------------------------------------

router.get('/calls', can('calling:read'), validate({ query: callsQuerySchema }), reply((req) => calling.listCalls(tenant(req), req.query)));
router.post(
  '/calls',
  can('calling:operate'),
  validate({ body: callOneSchema }),
  reply(async (req) => {
    const call = await calling.callOne(tenant(req), req.body, req.auth.userId);
    dialSoon(tenant(req));
    return call;
  }, 201),
);
router.get('/calls/:id', can('calling:read'), validate({ params: idParam }), reply((req) => calling.getCall(tenant(req), req.params.id)));
router.patch('/calls/:id', can('calling:operate'), validate({ params: idParam, body: markCallSchema }), reply((req) => calling.markCall(tenant(req), req.params.id, req.body)));
router.post('/calls/:id/cancel', can('calling:operate'), validate({ params: idParam, body: noBody }), reply((req) => calling.cancelCall(tenant(req), req.params.id)));
router.get(
  '/calls/:id/recording',
  can('calling:read'),
  validate({ params: idParam }),
  asyncHandler(async (req, res) => {
    const audio = await calling.callRecording(tenant(req), req.params.id);
    res.set({ 'Content-Type': 'audio/mpeg', 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff' });
    res.send(audio);
  }),
);

// --- test calls: the real conversation, no phone -------------------------------

router.post('/tests', can('calling:operate'), chatLimiter, validate({ body: startTestSchema }), reply((req) => calling.startTest(tenant(req), req.body), 201));
router.post('/tests/:id/say', can('calling:operate'), chatLimiter, validate({ params: idParam, body: saySchema }), reply((req) => calling.sayInTest(tenant(req), req.params.id, req.body.text)));
router.post('/tests/:id/end', can('calling:operate'), validate({ params: idParam, body: noBody }), reply((req) => calling.endTest(tenant(req), req.params.id)));

// --- do not call ---------------------------------------------------------------

router.get('/do-not-call', can('calling:read'), reply((req) => calling.listDoNotCall(tenant(req))));
router.post('/do-not-call', can('calling:operate'), validate({ body: doNotCallSchema }), reply((req) => calling.addDoNotCall(tenant(req), req.body.phone, req.body.reason), 201));
router.delete('/do-not-call/:id', can('calling:manage'), validate({ params: idParam }), reply((req) => calling.removeDoNotCall(tenant(req), req.params.id)));

export default router;
