/**
 * The feature-flag registry — the single source of truth for what a plan can
 * gate (modules 5.03, 5.11).
 *
 * Flags live in code rather than only in the database because they are
 * referenced by code: `hasFeature(tenantId, 'whatsapp')` is a compile-time-ish
 * contract, and a typo in that string should be catchable. Everything else —
 * *which* plans have *which* flags — is data, edited by Admin.
 *
 * `docs/feature-flags.md` is generated from this table and a test fails if the
 * two drift, so the documentation cannot quietly go stale.
 *
 * ## Rules
 *
 * - A key is **permanent**. Renaming one is a data migration across every
 *   `plan_versions.features` blob, so pick the name carefully.
 * - A missing key reads as `false`. Adding a flag therefore does not
 *   retroactively grant it to existing plan versions.
 * - Booleans only. A *limit* is a quota column on `plan_versions`, not a flag:
 *   `max_agents` is a number, `voice_calls` is a flag.
 */

/**
 * @typedef {object} FeatureFlag
 * @property {string} key
 * @property {string} label       shown in the Admin toggle grid
 * @property {string} description what a tenant actually gets
 * @property {string} group       for grouping the grid
 * @property {number} phase       the phase that enforces it
 */

/** @type {FeatureFlag[]} */
export const FEATURE_FLAGS = [
  {
    key: 'website_widget',
    label: 'Website widget',
    description: 'Embeddable chat bubble and its domain-locked public key.',
    group: 'Channels',
    phase: 25,
  },
  {
    key: 'whatsapp',
    label: 'WhatsApp',
    description: 'WhatsApp Business connector, inbound and outbound.',
    group: 'Channels',
    phase: 22,
  },
  {
    key: 'email_channel',
    label: 'Email channel',
    description: 'Agent reads and replies from the tenant’s support inbox.',
    group: 'Channels',
    phase: 23,
  },
  {
    key: 'voice_calls',
    label: 'Voice / calls',
    description: 'Real-time voice agent, call UI and call recording.',
    group: 'Channels',
    phase: 21,
  },
  {
    key: 'api_access',
    label: 'API access',
    description: 'Live API keys and the public REST/SDK surface.',
    group: 'Developer',
    phase: 26,
  },
  {
    key: 'custom_database',
    label: 'Database connector',
    description: 'Read-only connection to the customer’s own database.',
    group: 'Developer',
    phase: 24,
  },
  {
    key: 'ssh_access',
    label: 'SSH / advanced access',
    description: 'Shell-level access for bespoke deployments.',
    group: 'Developer',
    phase: 24,
  },
  {
    key: 'hybrid_search',
    label: 'Hybrid search',
    description: 'Keyword + vector retrieval instead of vector alone.',
    group: 'AI',
    phase: 17,
  },
  {
    key: 'reports_pdf',
    label: 'PDF reports',
    description: 'Generate PDF reports from a plain-language question.',
    group: 'Reporting',
    phase: 28,
  },
  {
    key: 'reports_excel',
    label: 'Excel reports',
    description: 'Generate formatted Excel workbooks.',
    group: 'Reporting',
    phase: 28,
  },
  {
    key: 'reports_ppt',
    label: 'PowerPoint reports',
    description: 'Generate slide decks from query results.',
    group: 'Reporting',
    phase: 28,
  },
  {
    key: 'custom_branding',
    label: 'Custom branding',
    description: 'Remove platform branding from the widget; custom colours and logo.',
    group: 'Account',
    phase: 25,
  },
  {
    key: 'priority_model',
    label: 'Priority model',
    description:
      'Answers come from the strongest model in the failover chain rather than the next one down. ' +
      'Measurably better at grounding an answer in the passages it was given, and at citing them.',
    group: 'AI',
    phase: 18,
  },
  {
    key: 'priority_support',
    label: 'Priority support',
    description: 'Tighter SLA tier on support tickets.',
    group: 'Account',
    phase: 31,
  },
];

export const FEATURE_KEYS = FEATURE_FLAGS.map((flag) => flag.key);

const KEY_SET = new Set(FEATURE_KEYS);

/** @param {string} key */
export function isKnownFeature(key) {
  return KEY_SET.has(key);
}

/**
 * Quota columns on `plan_versions`. Listed here so the Admin editor and the
 * validation layer agree on what exists, and so `docs/feature-flags.md` can
 * describe both halves of a plan in one place.
 *
 * `unit` drives how the Admin form labels the input; `enforcedIn` is the phase
 * that actually stops a tenant exceeding it.
 */
export const PLAN_QUOTAS = [
  { key: 'maxAgents', label: 'Agents', unit: 'count', enforcedIn: 6 },
  { key: 'maxDataSources', label: 'Training sources', unit: 'count', enforcedIn: 13 },
  { key: 'maxTeamMembers', label: 'Team members', unit: 'count', enforcedIn: 12 },
  { key: 'monthlyMessageQuota', label: 'Messages / month', unit: 'count', enforcedIn: 29 },
  { key: 'monthlyCallMinutes', label: 'Call minutes / month', unit: 'minutes', enforcedIn: 21 },
  { key: 'storageMbQuota', label: 'Storage', unit: 'MB', enforcedIn: 13 },
  { key: 'monthlyReportQuota', label: 'Reports / month', unit: 'count', enforcedIn: 28 },
  /*
   * A per-file ceiling, not a monthly budget. Transcription is billed by the
   * minute and the damage is done by one person uploading a three-hour
   * recording, not by steady use.
   *
   * A column on `PlanVersion` is not enough on its own: a quota that is not in
   * this list resolves to `0` through `getQuota`, which every caller reads as
   * "unlimited". The limit then silently does nothing.
   */
  { key: 'maxMediaMinutes', label: 'Audio / video length', unit: 'minutes', enforcedIn: 15 },
];

export const QUOTA_KEYS = PLAN_QUOTAS.map((q) => q.key);

/**
 * Every flag off. Used as the base when creating a plan version so that a new
 * plan starts closed and is opened deliberately, rather than inheriting
 * whatever the last edit happened to leave set.
 */
export function emptyFeatureMatrix() {
  return Object.fromEntries(FEATURE_KEYS.map((key) => [key, false]));
}

/**
 * Normalise a features blob from the database or an API payload.
 *
 * Unknown keys are dropped and missing keys default to `false`, so a flag
 * removed from the registry stops granting anything the moment it is removed,
 * and a stored blob written before a new flag existed does not accidentally
 * grant it.
 *
 * @param {Record<string, unknown>|null|undefined} features
 */
export function normaliseFeatures(features) {
  const source = features ?? {};
  return Object.fromEntries(FEATURE_KEYS.map((key) => [key, source[key] === true]));
}
