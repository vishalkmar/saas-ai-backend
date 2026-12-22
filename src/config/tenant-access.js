/**
 * Customer workspace access control — the permission catalogue (Phase 40.5).
 *
 * The customer-side twin of `admin-access.js`. Every action a member of a
 * workspace can take is one permission, `<resource>:<action>`; routes ask for
 * a permission, never for a role, so the custom roles an Owner makes in
 * Phase 40.6 need no code change.
 *
 * The keys live in their own namespace (`permissions.side = TENANT`): a
 * workspace's `tickets:read` and the console's `tickets:read` are different
 * permissions that only share a name.
 *
 * `level` is the editor's column, as on the admin side: `read` only looks,
 * `write` changes the workspace's own content, `manage` touches money, access,
 * secrets or what goes out to the customer's customers.
 */

export const TENANT_RESOURCES = [
  {
    key: 'workspace',
    label: 'Workspace',
    description: 'The dashboard home, usage and search; company details and branding.',
    actions: [
      { key: 'read', label: 'View the dashboard, usage and search', level: 'read' },
      { key: 'update', label: 'Edit company details and branding', level: 'manage' },
    ],
  },
  {
    key: 'team',
    label: 'Team',
    description: 'Who is in the workspace and what they can do.',
    actions: [
      { key: 'read', label: 'View team members', level: 'read' },
      { key: 'manage', label: 'Invite, change roles and remove members', level: 'manage' },
    ],
  },
  {
    key: 'agents',
    label: 'AI Agents',
    description: 'The agents themselves and their keys.',
    actions: [
      { key: 'read', label: 'View agents', level: 'read' },
      { key: 'create', label: 'Create agents', level: 'write' },
      { key: 'update', label: 'Edit agents', level: 'write' },
      { key: 'delete', label: 'Delete agents', level: 'manage' },
      { key: 'manage_keys', label: 'Issue agent keys', level: 'manage' },
    ],
  },
  {
    key: 'prompt',
    label: 'System prompt',
    description: 'How each agent is told to behave.',
    actions: [
      { key: 'read', label: 'View prompts and their versions', level: 'read' },
      { key: 'test', label: 'Preview a prompt', level: 'read' },
      { key: 'edit', label: 'Save and discard drafts', level: 'manage' },
      { key: 'publish', label: 'Publish and roll back prompts', level: 'manage' },
    ],
  },
  {
    key: 'knowledge',
    label: 'Data sources',
    description: 'Files, websites and snippets the agents learn from.',
    actions: [
      { key: 'read', label: 'View data sources and their content', level: 'read' },
      { key: 'add', label: 'Upload files, add websites, recrawl and fix transcripts', level: 'write' },
      { key: 'delete', label: 'Delete data sources', level: 'write' },
      { key: 'reindex', label: 'Rebuild an agent’s index', level: 'manage' },
    ],
  },
  {
    key: 'answers',
    label: 'Trained answers',
    description: 'Questions and the exact answers the agent gives.',
    actions: [
      { key: 'read', label: 'View and export answers', level: 'read' },
      { key: 'test', label: 'Test a question', level: 'read' },
      { key: 'edit', label: 'Add, import, edit and switch answers on or off', level: 'write' },
      { key: 'delete', label: 'Delete answers', level: 'write' },
    ],
  },
  {
    key: 'live_apis',
    label: 'Live APIs',
    description: 'Outside APIs an agent may call while it answers.',
    actions: [
      { key: 'read', label: 'View live APIs', level: 'read' },
      { key: 'manage', label: 'Add, edit, test and delete live APIs', level: 'manage' },
    ],
  },
  {
    key: 'bots',
    label: 'Bots',
    description: 'Flow-builder bots.',
    actions: [
      { key: 'read', label: 'View bots and their sessions', level: 'read' },
      { key: 'edit', label: 'Create, edit, copy and test bots', level: 'write' },
      { key: 'publish', label: 'Publish and unpublish bots', level: 'manage' },
      { key: 'delete', label: 'Delete bots', level: 'manage' },
    ],
  },
  {
    key: 'inbox',
    label: 'Inbox',
    description: 'Conversations with your customers.',
    actions: [
      { key: 'read', label: 'Read conversations', level: 'read' },
      { key: 'reply', label: 'Reply, take over from the agent, send email drafts', level: 'write' },
      { key: 'update', label: 'Assign, close, rate and edit contacts', level: 'write' },
    ],
  },
  {
    key: 'playground',
    label: 'Playground',
    description: 'Talking to your agents to try them out.',
    actions: [{ key: 'use', label: 'Chat, ask and call agents in the playground', level: 'read' }],
  },
  {
    key: 'integrations',
    label: 'Integrations',
    description: 'Channels and connections: WhatsApp, email, website widget, database.',
    actions: [
      { key: 'read', label: 'View integrations and their status', level: 'read' },
      { key: 'manage', label: 'Connect, configure and disconnect', level: 'manage' },
    ],
  },
  {
    key: 'api_keys',
    label: 'API keys',
    description: 'Keys for the public API and SDK.',
    actions: [
      { key: 'read', label: 'View API keys', level: 'read' },
      { key: 'manage', label: 'Create and revoke API keys', level: 'manage' },
    ],
  },
  {
    key: 'webhooks',
    label: 'Webhooks',
    description: 'Events sent to your own servers.',
    actions: [
      { key: 'read', label: 'View endpoints and deliveries', level: 'read' },
      { key: 'manage', label: 'Add, edit, test, rotate and delete endpoints', level: 'manage' },
    ],
  },
  {
    key: 'reports',
    label: 'Reports',
    description: 'Generated PDF, Excel and slide reports.',
    actions: [
      { key: 'read', label: 'View and download reports', level: 'read' },
      { key: 'generate', label: 'Generate and re-run reports', level: 'write' },
      { key: 'delete', label: 'Delete reports', level: 'write' },
    ],
  },
  {
    key: 'calling',
    label: 'Calling agent',
    description: 'The AI that makes phone calls: its setup, campaigns and calls.',
    actions: [
      { key: 'read', label: 'View the calling dashboard, calls and transcripts', level: 'read' },
      { key: 'operate', label: 'Run campaigns, make and test calls, mark results', level: 'write' },
      { key: 'manage', label: 'Set up the agent and its phone number', level: 'manage' },
    ],
  },
  {
    key: 'billing',
    label: 'Billing',
    description: 'Plan, subscription, invoices and payments.',
    actions: [
      { key: 'read', label: 'View invoices, subscription and credits', level: 'read' },
      { key: 'manage', label: 'Pay invoices, change plan, cancel or resume', level: 'manage' },
    ],
  },
  {
    key: 'support',
    label: 'Support',
    description: 'Tickets with our support team.',
    actions: [
      { key: 'read', label: 'View support tickets', level: 'read' },
      { key: 'create', label: 'Raise, reply to and close tickets', level: 'write' },
    ],
  },
];

/** Every tenant permission key, in catalogue order. */
export const TENANT_PERMISSIONS = TENANT_RESOURCES.flatMap((resource) =>
  resource.actions.map((action) => `${resource.key}:${action.key}`),
);

const KNOWN = new Set(TENANT_PERMISSIONS);

export const isTenantPermission = (key) => KNOWN.has(key);

/** The keys of one resource, optionally only some levels. */
function of(resource, levels) {
  const entry = TENANT_RESOURCES.find((candidate) => candidate.key === resource);
  if (!entry) throw new Error(`Unknown tenant resource "${resource}"`);
  return entry.actions
    .filter((action) => !levels || levels.includes(action.level))
    .map((action) => `${resource}:${action.key}`);
}

/**
 * What every member could do before 40.5, whatever their role: reading the
 * workspace, and the day-to-day work no route used to restrict.
 */
const EVERY_MEMBER = [
  'workspace:read',
  'team:read',
  'agents:read',
  'prompt:read',
  'prompt:test',
  'knowledge:read',
  'knowledge:add',
  'knowledge:delete',
  'answers:read',
  'answers:test',
  'live_apis:read',
  ...of('bots'),
  ...of('inbox'),
  'playground:use',
  'integrations:read',
  ...of('support'),
];

/**
 * The built-in roles — the `TenantRole` enum — as permission bundles.
 *
 * They grant exactly what each role could do before permissions existed, route
 * for route (tests/unit/tenant-access.test.js pins this), so the move changed
 * what nobody could do. Owner is `*`: every permission, including ones added
 * later, so no workspace can be left without someone able to do everything.
 */
export const SYSTEM_TENANT_ROLES = {
  OWNER: {
    key: 'tenant_owner',
    name: 'Owner',
    description: 'Everything, including billing and the team. Cannot be edited.',
    permissions: '*',
  },
  EDITOR: {
    key: 'tenant_editor',
    name: 'Editor',
    description: 'Train agents, manage content and reports.',
    permissions: [...EVERY_MEMBER, ...of('answers'), ...of('reports'), ...of('calling', ['read', 'write'])],
  },
  DEVELOPER: {
    key: 'tenant_developer',
    name: 'Developer',
    description: 'Agents, live APIs, API keys and webhooks.',
    permissions: [
      ...EVERY_MEMBER,
      ...of('agents'),
      ...of('live_apis'),
      ...of('api_keys'),
      ...of('webhooks'),
      ...of('calling', ['read']),
    ],
  },
};

/** The permission set of a built-in tenant role. */
export function tenantRolePermissions(role) {
  const entry = SYSTEM_TENANT_ROLES[role];
  if (!entry) return new Set();
  return new Set(entry.permissions === '*' ? TENANT_PERMISSIONS : entry.permissions);
}
