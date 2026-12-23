/**
 * Admin console access control — the permission catalogue (Phase 40.1).
 *
 * Every action an admin can take is one permission, written
 * `<resource>:<action>`. Routes ask for a permission, never for a role: a role
 * is only a named bundle of permissions, so a new role (Phase 40.2) needs no
 * code change, and a new route only needs its permission added here.
 *
 * This file is the single source of truth. The `permissions` table is synced
 * from it at boot so custom roles can reference rows; a permission that is not
 * listed here does not exist, whatever the table says.
 *
 * `level` drives the editor's columns (Phase 40.2): `read` actions only look,
 * `write` actions change something, `manage` actions are the dangerous ones —
 * money, access, deleting customers — and are shown apart so nobody grants one
 * by ticking "everything".
 */

export const ADMIN_RESOURCES = [
  {
    key: 'dashboard',
    label: 'Overview',
    description: 'The console home: what needs attention today.',
    actions: [{ key: 'read', label: 'View the overview', level: 'read' }],
  },
  {
    key: 'leads',
    label: 'Leads & Onboarding',
    description: 'The sales pipeline every account starts in.',
    actions: [
      { key: 'read', label: 'View leads and the pipeline', level: 'read' },
      { key: 'export', label: 'Export leads to CSV', level: 'read' },
      { key: 'create', label: 'Add leads', level: 'write' },
      { key: 'update', label: 'Edit leads, move stages, add notes', level: 'write' },
      { key: 'convert', label: 'Convert a signed lead into a customer', level: 'write' },
      { key: 'delete', label: 'Delete leads', level: 'manage' },
    ],
  },
  {
    key: 'contracts',
    label: 'Contracts',
    description: 'Agreements, their PDFs and signatures.',
    actions: [
      { key: 'read', label: 'View contracts and PDFs', level: 'read' },
      { key: 'create', label: 'Draft contracts', level: 'write' },
      { key: 'send', label: 'Send contracts for signature', level: 'write' },
      { key: 'mark_signed', label: 'Upload a signed copy', level: 'write' },
      { key: 'cancel', label: 'Cancel contracts', level: 'manage' },
      { key: 'manage_templates', label: 'Edit contract templates', level: 'manage' },
      { key: 'run_jobs', label: 'Run contract jobs by hand', level: 'manage' },
    ],
  },
  {
    key: 'customers',
    label: 'Customers',
    description: 'Customer workspaces and their lifecycle.',
    actions: [
      { key: 'read', label: 'View customers and their history', level: 'read' },
      { key: 'impersonate', label: 'View a workspace as the customer', level: 'manage' },
      { key: 'activate', label: 'Activate workspaces', level: 'manage' },
      { key: 'change_plan', label: 'Change a customer’s plan', level: 'manage' },
      // Phase 48.16: overrides and quota requests.
      { key: 'manage_limits', label: 'Raise or lower a workspace’s limits, and decide quota requests', level: 'manage' },
      { key: 'suspend', label: 'Suspend and reactivate workspaces', level: 'manage' },
      { key: 'offboard', label: 'Offboard (close) workspaces', level: 'manage' },
      { key: 'export_data', label: 'Export a customer’s data', level: 'manage' },
      { key: 'run_jobs', label: 'Run customer jobs by hand', level: 'manage' },
    ],
  },
  {
    key: 'subscriptions',
    label: 'Subscriptions',
    description: 'What each customer pays for, credits and cancellations.',
    actions: [
      { key: 'read', label: 'View subscriptions, credits and job health', level: 'read' },
      { key: 'cancel', label: 'Cancel and resume subscriptions', level: 'manage' },
      { key: 'issue_credits', label: 'Issue credits', level: 'manage' },
      { key: 'run_jobs', label: 'Run subscription jobs by hand', level: 'manage' },
    ],
  },
  {
    key: 'plans',
    label: 'Plans & Pricing',
    description: 'The plans customers can be put on.',
    actions: [
      { key: 'read', label: 'View plans', level: 'read' },
      { key: 'create', label: 'Create plans', level: 'write' },
      { key: 'update', label: 'Edit plans', level: 'write' },
      { key: 'update_pricing', label: 'Change prices', level: 'manage' },
      { key: 'delete', label: 'Retire plans', level: 'manage' },
    ],
  },
  {
    key: 'calling',
    label: 'Calling agents',
    description: 'Customers’ calling agents: usage, cost, approval and limits. Never transcripts.',
    actions: [
      { key: 'read', label: 'View calling usage, cost and limits', level: 'read' },
      { key: 'manage', label: 'Approve or suspend calling, set limits and numbers', level: 'manage' },
    ],
  },
  {
    key: 'invoices',
    label: 'Payments & Invoices',
    description: 'Invoices, payments and refunds.',
    actions: [
      { key: 'read', label: 'View invoices and payments', level: 'read' },
      { key: 'export', label: 'Export invoices', level: 'read' },
      { key: 'create', label: 'Raise invoices', level: 'manage' },
      { key: 'collect', label: 'Send payment links and record payments', level: 'manage' },
      { key: 'void', label: 'Void invoices', level: 'manage' },
      { key: 'refund', label: 'Refund payments', level: 'manage' },
      { key: 'run_jobs', label: 'Run billing jobs by hand', level: 'manage' },
    ],
  },
  {
    key: 'revenue',
    label: 'Revenue Dashboard',
    description: 'MRR, churn, cohorts and margins.',
    actions: [{ key: 'read', label: 'View revenue', level: 'read' }],
  },
  {
    key: 'usage',
    label: 'Usage & AI Cost',
    description: 'What each customer uses and what it costs us.',
    actions: [{ key: 'read', label: 'View usage and AI cost', level: 'read' }],
  },
  {
    key: 'tickets',
    label: 'Support Tickets',
    description: 'The support queue.',
    actions: [
      { key: 'read', label: 'View tickets', level: 'read' },
      { key: 'reply', label: 'Reply to customers', level: 'write' },
      { key: 'update', label: 'Assign, prioritise and close tickets', level: 'write' },
    ],
  },
  {
    key: 'emails',
    label: 'Email Templates',
    description: 'Transactional email: templates, delivery and suppressions.',
    actions: [
      { key: 'read', label: 'View templates, delivery logs and suppressions', level: 'read' },
      { key: 'edit_templates', label: 'Edit and revert templates', level: 'manage' },
      { key: 'manage_delivery', label: 'Retry failed email, manage suppressions', level: 'manage' },
    ],
  },
  {
    key: 'notifications',
    label: 'Notification Center',
    description: 'Who is told about what, and webhook delivery.',
    actions: [
      { key: 'read', label: 'View notification settings and health', level: 'read' },
      { key: 'configure', label: 'Change notification settings', level: 'manage' },
      { key: 'run_jobs', label: 'Run notification jobs by hand', level: 'manage' },
    ],
  },
  {
    key: 'staff',
    label: 'Staff',
    description: 'The people who can sign in to this console.',
    actions: [
      { key: 'read', label: 'View staff', level: 'read' },
      { key: 'create', label: 'Add staff', level: 'manage' },
      { key: 'update', label: 'Change staff roles and Login IDs, disable and re-enable', level: 'manage' },
      { key: 'reset_password', label: 'Reset passwords and two-step sign-in, unlock locked accounts', level: 'manage' },
      { key: 'sessions', label: 'See where staff are signed in, and sign them out', level: 'manage' },
    ],
  },
  {
    key: 'roles',
    label: 'Roles & Permissions',
    description: 'What each role is allowed to do.',
    actions: [
      { key: 'read', label: 'View roles and their permissions', level: 'read' },
      { key: 'manage', label: 'Create, edit and delete roles', level: 'manage' },
    ],
  },
  {
    key: 'audit',
    label: 'Security & Audit Log',
    description: 'Who did what, and when.',
    actions: [{ key: 'read', label: 'View the audit log', level: 'read' }],
  },
  {
    key: 'system',
    label: 'System Settings',
    description: 'Platform configuration and health.',
    actions: [
      { key: 'read', label: 'View system settings and scheduled jobs', level: 'read' },
      { key: 'run_jobs', label: 'Run any scheduled job by hand', level: 'manage' },
    ],
  },
  {
    key: 'site',
    label: 'Site Configuration',
    description: 'The public website: company and contact details, logo, legal pages and theme.',
    actions: [{ key: 'manage', label: 'Edit the website, its legal pages and theme', level: 'manage' }],
  },
];

/** Every permission key, `resource:action`. */
export const ADMIN_PERMISSIONS = ADMIN_RESOURCES.flatMap((resource) =>
  resource.actions.map((action) => `${resource.key}:${action.key}`),
);

const KNOWN = new Set(ADMIN_PERMISSIONS);

export function isAdminPermission(key) {
  return KNOWN.has(key);
}

/** All of a resource's permissions, or only those at the given levels. */
function of(resource, levels) {
  const entry = ADMIN_RESOURCES.find((candidate) => candidate.key === resource);
  if (!entry) throw new Error(`Unknown admin resource "${resource}"`);
  return entry.actions
    .filter((action) => !levels || levels.includes(action.level))
    .map((action) => `${resource}:${action.key}`);
}

/**
 * The built-in roles — the `AdminRole` enum — as permission bundles.
 *
 * They grant exactly what each role could do before permissions existed, route
 * for route (tests/unit/admin-access.test.js pins this), so moving to
 * permissions changed what nobody could do. Super Admin is `*`: every
 * permission, including ones added later, so nobody can be locked out of a
 * screen that is newer than their role.
 */
export const SYSTEM_ADMIN_ROLES = {
  SUPER_ADMIN: {
    key: 'super_admin',
    name: 'Super Admin',
    description: 'Everything, including staff, roles and system settings. Cannot be edited.',
    permissions: '*',
  },
  FINANCE_ADMIN: {
    key: 'finance_admin',
    name: 'Finance Admin',
    description: 'Plans, invoices, payments, subscriptions, revenue and AI cost.',
    permissions: [
      'dashboard:read',
      'contracts:read',
      'customers:read',
      ...of('subscriptions'),
      'plans:read',
      ...of('invoices'),
      'revenue:read',
      'usage:read',
      'calling:read',
      'tickets:read',
      'emails:read',
      'notifications:read',
    ],
  },
  SUPPORT_AGENT: {
    key: 'support_agent',
    name: 'Support Agent',
    description: 'The support queue, and viewing a customer’s workspace to help them.',
    permissions: [
      'dashboard:read',
      'leads:read',
      'leads:export',
      'customers:read',
      'customers:impersonate',
      'subscriptions:read',
      'invoices:read',
      'invoices:export',
      'revenue:read',
      ...of('tickets'),
      'emails:read',
      'notifications:read',
    ],
  },
  SALES: {
    key: 'sales',
    name: 'Sales',
    description: 'Leads, contracts and customer accounts.',
    permissions: [
      'dashboard:read',
      ...of('leads'),
      ...of('contracts', ['read', 'write']),
      'contracts:cancel',
      'customers:read',
      'subscriptions:read',
      'plans:read',
      'invoices:read',
      'invoices:export',
      'revenue:read',
      'tickets:read',
      'emails:read',
      'notifications:read',
    ],
  },
};

/** The permission set of a built-in role. */
export function systemRolePermissions(role) {
  const entry = SYSTEM_ADMIN_ROLES[role];
  if (!entry) return new Set();
  return new Set(entry.permissions === '*' ? ADMIN_PERMISSIONS : entry.permissions);
}
