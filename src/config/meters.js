/**
 * Every metered thing, in one place (Phase 48.1).
 *
 * The catalogue is what makes a usage row mean something: its unit, whether it
 * is a flow that adds up (`counter`) or a level measured now (`gauge`), which
 * part of the product it usually belongs to, and how it is described to a
 * customer. Dashboards, the usage explorer and the limits in Phase 48.4 read
 * this list rather than knowing metric names themselves, so a new meter is one
 * entry here plus the call that records it.
 *
 * `feature` is the default when a caller does not say: a message is CHAT unless
 * it arrived through the API, tokens are whatever the surrounding work was.
 */

/** @typedef {'CHAT'|'BOT'|'TRAINING'|'CALLING'|'API'|'REPORTS'|'INBOX'|'INTEGRATION'|'SYSTEM'} UsageFeature */

/**
 * @typedef {object} Meter
 * @property {string} key           the `UsageMetric` value
 * @property {'counter'|'gauge'} kind
 * @property {string} unit          the unit as stored on usage rows (kept as the
 *                                  pre-48.1 writers stored it, so old and new rows agree)
 * @property {UsageFeature} feature default feature
 * @property {boolean} billable     can appear on an invoice
 * @property {string} label         customer-facing name
 * @property {string} help          one line a customer can understand
 */

/** @type {Meter[]} */
export const METERS = [
  {
    key: 'MESSAGES',
    kind: 'counter',
    unit: 'messages',
    feature: 'CHAT',
    billable: true,
    label: 'Messages',
    help: 'Questions your AI agents answered, on every channel.',
  },
  {
    key: 'TOKENS_IN',
    kind: 'counter',
    unit: 'tokens',
    feature: 'CHAT',
    billable: false,
    label: 'AI input tokens',
    help: 'Text sent to the AI model: your instructions, the passages it read and the question.',
  },
  {
    key: 'TOKENS_OUT',
    kind: 'counter',
    unit: 'tokens',
    feature: 'CHAT',
    billable: false,
    label: 'AI output tokens',
    help: 'Text the AI model wrote back.',
  },
  {
    key: 'EMBEDDINGS',
    kind: 'counter',
    unit: 'tokens',
    feature: 'TRAINING',
    billable: false,
    label: 'Search index tokens',
    help: 'Text turned into the numbers the AI uses to find the right passage.',
  },
  {
    key: 'CALL_MINUTES',
    kind: 'counter',
    unit: 'minutes',
    feature: 'CALLING',
    billable: true,
    label: 'Call minutes',
    help: 'Minutes your AI spent on phone calls, rounded up per call.',
  },
  {
    key: 'DOCUMENTS_INGESTED',
    kind: 'counter',
    unit: 'documents',
    feature: 'TRAINING',
    billable: false,
    label: 'Sources learned',
    help: 'Files, pages, records and tables your agents finished learning.',
  },
  {
    key: 'REPORTS_GENERATED',
    kind: 'counter',
    unit: 'report',
    feature: 'REPORTS',
    billable: false,
    label: 'Reports',
    help: 'Reports generated as PDF, Excel or PowerPoint.',
  },
  {
    key: 'STORAGE_MB',
    kind: 'gauge',
    unit: 'MB',
    feature: 'TRAINING',
    billable: false,
    label: 'Storage',
    help: 'Everything stored for your workspace, measured now.',
  },
  {
    key: 'API_CALLS',
    kind: 'counter',
    unit: 'calls',
    feature: 'API',
    billable: true,
    label: 'API calls',
    help: 'Requests made with your API keys and SDKs.',
  },
  {
    key: 'PAGES_CRAWLED',
    kind: 'counter',
    unit: 'pages',
    feature: 'TRAINING',
    billable: false,
    label: 'Web pages read',
    help: 'Pages fetched from websites you train on, including refreshes.',
  },
  {
    key: 'MEDIA_MINUTES',
    kind: 'counter',
    unit: 'minutes',
    feature: 'TRAINING',
    billable: false,
    label: 'Audio and video minutes',
    help: 'Minutes of audio and video turned into text for training.',
  },
  {
    key: 'BOT_SESSIONS',
    kind: 'counter',
    unit: 'sessions',
    feature: 'BOT',
    billable: false,
    label: 'Bot conversations',
    help: 'Conversations that ran through one of your bot flows.',
  },
  {
    key: 'WEBHOOK_DELIVERIES',
    kind: 'counter',
    unit: 'deliveries',
    feature: 'INTEGRATION',
    billable: false,
    label: 'Webhook deliveries',
    help: 'Events sent to your webhook endpoints, counted once per event delivered.',
  },
  {
    key: 'DATABASE_ROWS_READ',
    kind: 'counter',
    unit: 'rows',
    feature: 'TRAINING',
    billable: false,
    label: 'Database rows read',
    help: 'Rows read from databases you connected, while learning them.',
  },
];

export const METER_KEYS = METERS.map((meter) => meter.key);

const BY_KEY = new Map(METERS.map((meter) => [meter.key, meter]));

/** @param {string} key */
export function meterFor(key) {
  return BY_KEY.get(key) ?? null;
}

export const USAGE_FEATURES = ['CHAT', 'BOT', 'TRAINING', 'CALLING', 'API', 'REPORTS', 'INBOX', 'INTEGRATION', 'SYSTEM'];

export const USAGE_ACTORS = ['MEMBER', 'API_KEY', 'END_USER', 'SYSTEM'];

/**
 * The feature a conversation channel belongs to.
 *
 * The playground and voice tests are still the agent answering questions, so
 * they count as chat; a phone call is calling; anything through an API key is API.
 *
 * @param {string|null|undefined} channel  a `Channel` value or a lower-case name
 * @returns {UsageFeature}
 */
export function featureForChannel(channel) {
  switch (String(channel ?? '').toUpperCase()) {
    case 'API':
      return 'API';
    case 'VOICE':
    case 'PHONE':
      return 'CALLING';
    default:
      return 'CHAT';
  }
}

/**
 * A channel as stored on a usage row: lower case, short.
 *
 * @param {string|null|undefined} channel
 */
export function channelName(channel) {
  if (!channel) return null;
  const name = String(channel).toLowerCase();
  return name === 'web_widget' ? 'widget' : name;
}
