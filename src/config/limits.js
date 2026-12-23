/**
 * Every limit a plan can set, in one place (Phase 48.4).
 *
 * A limit is a key, a unit, whether it resets each usage month or is a level,
 * and what measures it. Plans store values in `plan_limits`; this file says what
 * the values mean, so the plan builder, the "My plan" page, the enforcement in
 * 48.5 and the API all describe a limit the same way.
 *
 * **0 means none.** "No limit" is only ever `unlimited: true`. Before 48.4 a
 * quota of 0 meant unlimited in most places and "none" in others; that cannot
 * express a Free plan, and it is the kind of rule that quietly gives a
 * customer everything.
 */

/**
 * @typedef {object} LimitDefinition
 * @property {string} key
 * @property {'count'|'bytes'|'minutes'|'tokens'|'calls'|'messages'|'reports'|'pages'|'per_minute'} unit
 * @property {'level'|'period'|'per_item'} kind  level: how many exist now; period: per usage month; per_item: one file or call
 * @property {'build'|'use'|'store'|'per_item'} group  how "My plan" groups it
 * @property {'HARD'|'OVERAGE'|'SOFT'} defaultMode
 * @property {string} label
 * @property {string} help
 * @property {string} [legacyColumn]  the `PlanVersion` column it replaces
 * @property {(column: number) => { value: number, unlimited: boolean }} [fromColumn]
 */

const MB = 1_048_576;

/** Most old columns: 0 meant unlimited. */
const zeroUnlimited = (value) => (value > 0 ? { value, unlimited: false } : { value: 0, unlimited: true });

/** @type {LimitDefinition[]} */
export const LIMITS = [
  // --- build: how many of each thing may exist -------------------------------
  { key: 'ai_agents', unit: 'count', kind: 'level', group: 'build', defaultMode: 'HARD', label: 'AI agents', help: 'AI agents in this workspace.', legacyColumn: 'maxAgents', fromColumn: zeroUnlimited },
  { key: 'bots', unit: 'count', kind: 'level', group: 'build', defaultMode: 'HARD', label: 'Bots', help: 'Bot flows, drafts included.' },
  { key: 'calling_agents', unit: 'count', kind: 'level', group: 'build', defaultMode: 'HARD', label: 'Calling agents', help: 'AI agents set up to make and take phone calls.' },
  { key: 'team_members', unit: 'count', kind: 'level', group: 'build', defaultMode: 'HARD', label: 'Team members', help: 'People who can sign in to this workspace.', legacyColumn: 'maxTeamMembers', fromColumn: zeroUnlimited },
  { key: 'data_sources', unit: 'count', kind: 'level', group: 'build', defaultMode: 'HARD', label: 'Training sources', help: 'Files, websites, records and tables your agents learn from.', legacyColumn: 'maxDataSources', fromColumn: zeroUnlimited },
  { key: 'knowledge_databases', unit: 'count', kind: 'level', group: 'build', defaultMode: 'HARD', label: 'Connected databases', help: 'Databases your agents read, read-only.' },
  { key: 'live_apis', unit: 'count', kind: 'level', group: 'build', defaultMode: 'HARD', label: 'Live APIs', help: 'APIs your agents can call for live answers.' },
  { key: 'integrations', unit: 'count', kind: 'level', group: 'build', defaultMode: 'HARD', label: 'Channels and integrations', help: 'WhatsApp, Telegram, email, widgets and other connections.' },

  // --- store -------------------------------------------------------------------
  {
    key: 'storage_bytes',
    unit: 'bytes',
    kind: 'level',
    group: 'store',
    defaultMode: 'HARD',
    label: 'Storage',
    help: 'Everything stored: files, learned text, search index, media, recordings and reports.',
    legacyColumn: 'storageMbQuota',
    fromColumn: (mb) => (mb > 0 ? { value: mb * MB, unlimited: false } : { value: 0, unlimited: true }),
  },

  // --- use: each usage month ----------------------------------------------------
  { key: 'messages_per_period', unit: 'messages', kind: 'period', group: 'use', defaultMode: 'HARD', label: 'Messages', help: 'Questions your AI agents answer, every channel, each month.', legacyColumn: 'monthlyMessageQuota', fromColumn: zeroUnlimited },
  {
    key: 'call_minutes_per_period',
    unit: 'minutes',
    kind: 'period',
    group: 'use',
    defaultMode: 'HARD',
    label: 'Call minutes',
    help: 'Minutes your AI spends on phone calls each month.',
    legacyColumn: 'monthlyCallMinutes',
    // Calling read 0 as "no minutes", unlike every other column.
    fromColumn: (value) => ({ value: Math.max(0, value), unlimited: false }),
  },
  { key: 'api_calls_per_period', unit: 'calls', kind: 'period', group: 'use', defaultMode: 'HARD', label: 'API calls', help: 'Requests made with your API keys each month.' },
  { key: 'reports_per_period', unit: 'reports', kind: 'period', group: 'use', defaultMode: 'HARD', label: 'Reports', help: 'Reports generated each month.', legacyColumn: 'monthlyReportQuota', fromColumn: zeroUnlimited },
  { key: 'embedding_tokens_per_period', unit: 'tokens', kind: 'period', group: 'use', defaultMode: 'HARD', label: 'Training volume', help: 'Text turned into search index each month, in tokens.' },
  { key: 'pages_crawled_per_period', unit: 'pages', kind: 'period', group: 'use', defaultMode: 'HARD', label: 'Web pages read', help: 'Website pages read for training each month, refreshes included.' },

  // --- per item -----------------------------------------------------------------
  { key: 'max_file_bytes', unit: 'bytes', kind: 'per_item', group: 'per_item', defaultMode: 'HARD', label: 'Largest file', help: 'The biggest single file you can upload.' },
  { key: 'max_media_minutes', unit: 'minutes', kind: 'per_item', group: 'per_item', defaultMode: 'HARD', label: 'Longest audio or video', help: 'The longest single recording that can be transcribed.', legacyColumn: 'maxMediaMinutes', fromColumn: zeroUnlimited },
  { key: 'api_requests_per_minute', unit: 'per_minute', kind: 'per_item', group: 'per_item', defaultMode: 'HARD', label: 'API requests per minute', help: 'How fast your API keys may call, per minute.' },
];

export const LIMIT_KEYS = LIMITS.map((limit) => limit.key);

const BY_KEY = new Map(LIMITS.map((limit) => [limit.key, limit]));

/** @param {string} key */
export function limitFor(key) {
  return BY_KEY.get(key) ?? null;
}

/** Old quota names (Phase 5–29) → limit keys. */
export const LEGACY_QUOTA_KEYS = Object.fromEntries(
  LIMITS.filter((limit) => limit.legacyColumn).map((limit) => [limit.legacyColumn, limit.key]),
);

/**
 * What the dropped PlanVersion columns defaulted to (Phase 48.18). A saved
 * version missing a row for one of these limits had this value before, and
 * keeps it.
 */
export const LEGACY_COLUMN_DEFAULTS = {
  maxAgents: 1,
  maxDataSources: 25,
  maxTeamMembers: 3,
  monthlyMessageQuota: 1000,
  monthlyCallMinutes: 0,
  storageMbQuota: 1024,
  monthlyReportQuota: 10,
  maxMediaMinutes: 30,
  overagePer1kMessagesMinor: 0,
  overagePerCallMinuteMinor: 0,
};

/** Overage prices that lived on `PlanVersion` columns. */
export const LEGACY_OVERAGE = {
  messages_per_period: { priceColumn: 'overagePer1kMessagesMinor', unit: 1000 },
  call_minutes_per_period: { priceColumn: 'overagePerCallMinuteMinor', unit: 1 },
};

/**
 * What a workspace without a live subscription may use (Phase 48.4).
 *
 * A lapsed or cancelled account used to resolve to "no plan", which every quota
 * read as unlimited. It now gets the Free plan's limits — taken from the Free
 * plan once one is published (48.6), and these until then.
 */
export const FREE_FALLBACK = {
  ai_agents: 1,
  bots: 1,
  calling_agents: 0,
  team_members: 2,
  data_sources: 25,
  knowledge_databases: 0,
  live_apis: 0,
  integrations: 1,
  storage_bytes: 100 * MB,
  messages_per_period: 500,
  call_minutes_per_period: 0,
  api_calls_per_period: 1000,
  reports_per_period: 5,
  embedding_tokens_per_period: 2_000_000,
  pages_crawled_per_period: 100,
  max_file_bytes: 10 * MB,
  max_media_minutes: 10,
  api_requests_per_minute: 30,
};

export const FREE_PLAN_KEY = 'free';
