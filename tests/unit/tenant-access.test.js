import { describe, expect, it } from 'vitest';

import {
  SYSTEM_TENANT_ROLES,
  TENANT_PERMISSIONS,
  tenantRolePermissions,
} from '../../src/config/tenant-access.js';

/**
 * Phase 40.5 — every workspace route names a permission, and the built-in
 * roles can do exactly what they could before permissions existed.
 *
 * The routers are walked as Express holds them, so a route added later
 * without a permission fails here rather than shipping open.
 */

const ROUTERS = {
  '/v1/tenant': '../../src/routes/tenant.routes.js',
  '/v1/ai-agents': '../../src/routes/agents.routes.js',
  '/v1/api-keys': '../../src/routes/api-keys.routes.js',
  '/v1/billing': '../../src/routes/billing.routes.js',
  '/v1/bots': '../../src/routes/bots.routes.js',
  '/v1/calling': '../../src/routes/calling.routes.js',
  '/v1/inbox': '../../src/routes/inbox.routes.js',
  '/v1/reports': '../../src/routes/reports.routes.js',
  '/v1/tickets': '../../src/routes/tickets.routes.js',
  '/v1/training': '../../src/routes/training.routes.js',
  '/v1/webhooks': '../../src/routes/webhooks.routes.js',
};

/** Open to every member, by design: the dashboard shell. */
const OPEN = new Set(['GET /v1/tenant/me']);

const routes = [];
for (const [prefix, file] of Object.entries(ROUTERS)) {
  const router = (await import(file)).default;
  for (const layer of router.stack) {
    if (!layer.route) continue;
    const guards = layer.route.stack.map((entry) => entry.handle.tenantPermissions).filter(Boolean);
    for (const method of Object.keys(layer.route.methods)) {
      routes.push({
        id: `${method.toUpperCase()} ${prefix}${layer.route.path === '/' ? '' : layer.route.path}`,
        method: method.toUpperCase(),
        path: `${prefix}${layer.route.path}`,
        permissions: guards.flat(),
      });
    }
  }
}

/**
 * Who could call each route before 40.5 (`requireTenantRole`); anything not
 * listed was open to every member. Owners always passed.
 */
const OWNER_ONLY_TENANT = new Set([
  'PATCH /v1/tenant/profile',
  'PATCH /v1/tenant/branding',
  'POST /v1/tenant/team',
  'PATCH /v1/tenant/team/:id/role',
  'PUT /v1/tenant/team/:id/permissions',
  'POST /v1/tenant/team/:id/resend-invite',
  'DELETE /v1/tenant/team/:id',
  'PUT /v1/tenant/agents/:id/prompt/draft',
  'DELETE /v1/tenant/agents/:id/prompt/draft',
  'POST /v1/tenant/agents/:id/prompt/publish',
  'POST /v1/tenant/agents/:id/prompt/versions/:version/rollback',
  'POST /v1/tenant/integrations',
  'DELETE /v1/tenant/integrations/:id',
  'POST /v1/tenant/whatsapp/test',
  'POST /v1/tenant/whatsapp/template',
  'PUT /v1/tenant/widget',
  'DELETE /v1/tenant/widget',
  'PUT /v1/tenant/database/tables',
  'POST /v1/tenant/database/try',
  'PATCH /v1/tenant/email/settings',
  'POST /v1/tenant/email/poll',
  'POST /v1/tenant/agents/:id/reindex',
  // New in Phase 40.6: making roles is team management, which was the Owner's.
  'POST /v1/tenant/roles',
  'PATCH /v1/tenant/roles/:id',
  'DELETE /v1/tenant/roles/:id',
]);

function before({ id, method, path }) {
  if (OWNER_ONLY_TENANT.has(id)) return ['OWNER'];
  if (path.startsWith('/v1/billing')) return ['OWNER'];
  // Phase 48.14/48.16: changing alarms and asking for higher limits are billing decisions.
  if (path.startsWith('/v1/tenant/usage/') && method !== 'GET' && !path.endsWith('/preview')) return ['OWNER'];
  // New on 2026-12-21: everybody sees; Editors run calls; only Owners set it up.
  if (path.startsWith('/v1/calling')) {
    if (method === 'GET') return ['OWNER', 'EDITOR', 'DEVELOPER'];
    const setup = ['/agent', '/phone', '/approval'].some((part) => path.startsWith(`/v1/calling${part}`));
    return setup || (method === 'DELETE' && path.includes('do-not-call')) ? ['OWNER'] : ['OWNER', 'EDITOR'];
  }
  if (path.startsWith('/v1/reports')) return ['OWNER', 'EDITOR'];
  if (path.startsWith('/v1/webhooks') || path.startsWith('/v1/api-keys')) return ['OWNER', 'DEVELOPER'];
  if (path.startsWith('/v1/ai-agents') && method !== 'GET') return ['OWNER', 'DEVELOPER'];
  if (path.startsWith('/v1/training/agents/:agentId/live-apis') && method !== 'GET') {
    return ['OWNER', 'DEVELOPER'];
  }
  if (path.startsWith('/v1/training/agents/:agentId/answers') && method !== 'GET' && !path.endsWith('/test')) {
    return ['OWNER', 'EDITOR'];
  }
  return ['OWNER', 'EDITOR', 'DEVELOPER'];
}

describe('the workspace permission catalogue', () => {
  it('has unique resource:action keys', () => {
    expect(new Set(TENANT_PERMISSIONS).size).toBe(TENANT_PERMISSIONS.length);
    for (const key of TENANT_PERMISSIONS) expect(key).toMatch(/^[a-z_]+:[a-z_]+$/);
  });

  it('gives the Owner everything, including permissions added later', () => {
    expect(SYSTEM_TENANT_ROLES.OWNER.permissions).toBe('*');
    expect([...tenantRolePermissions('OWNER')].sort()).toEqual([...TENANT_PERMISSIONS].sort());
  });

  it('only lists real permissions in the built-in roles', () => {
    for (const role of ['EDITOR', 'DEVELOPER']) {
      for (const key of tenantRolePermissions(role)) expect(TENANT_PERMISSIONS).toContain(key);
    }
  });
});

describe('every workspace route', () => {
  it('found the routers', () => {
    expect(routes.length).toBeGreaterThan(120);
  });

  it('names a permission, apart from the shell', () => {
    const open = routes.filter((route) => route.permissions.length === 0).map((route) => route.id);
    expect(open).toEqual([...OPEN]);
  });

  it('lets each built-in role do exactly what it could before', () => {
    const changed = [];
    for (const route of routes.filter((candidate) => !OPEN.has(candidate.id))) {
      const allowed = before(route);
      for (const role of ['OWNER', 'EDITOR', 'DEVELOPER']) {
        const held = tenantRolePermissions(role);
        const may = route.permissions.every((key) => held.has(key));
        if (may !== allowed.includes(role)) changed.push(`${role} ${may ? 'gained' : 'lost'} ${route.id}`);
      }
    }
    expect(changed).toEqual([]);
  });
});
