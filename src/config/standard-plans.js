/**
 * The three self-serve plans (Phase 48.6): Free, Starter and Growth.
 * Enterprise stays the custom, contract-led plan.
 *
 * Prices are today's for Starter and Growth; Free is new. These are starting
 * values: staff change them in the plan builder, and `syncStandardPlans` only
 * applies them when asked (seed, or `scripts/sync-standard-plans.mjs --apply`).
 * Limit values are in each limit's unit (`src/config/limits.js`); a limit not
 * listed keeps what the plan already has.
 */

const MB = 1_048_576;
const GB = 1024 * MB;
const rupees = (amount) => amount * 100;

const hard = (value) => ({ value, unlimited: false, mode: 'HARD' });
const billed = (value, overagePriceMinor, overageUnit = 1) => ({ value, unlimited: false, mode: 'OVERAGE', overagePriceMinor, overageUnit });

export const STANDARD_PLANS = [
  {
    key: 'free',
    name: 'Free',
    description: 'Try an AI agent on your website, free for ever.',
    sortOrder: 0,
    pricing: { monthlyPriceMinor: 0, yearlyPriceMinor: 0, setupFeeMinor: 0, trialDays: 0 },
    features: { website_widget: true, api_access: true, reports_pdf: true },
    limits: {
      ai_agents: hard(1),
      bots: hard(1),
      calling_agents: hard(0),
      team_members: hard(2),
      data_sources: hard(25),
      knowledge_databases: hard(0),
      live_apis: hard(0),
      integrations: hard(1),
      storage_bytes: hard(100 * MB),
      messages_per_period: hard(500),
      call_minutes_per_period: hard(0),
      api_calls_per_period: hard(1_000),
      reports_per_period: hard(5),
      embedding_tokens_per_period: hard(2_000_000),
      pages_crawled_per_period: hard(100),
      max_file_bytes: hard(10 * MB),
      max_media_minutes: hard(10),
      api_requests_per_minute: hard(30),
    },
  },
  {
    key: 'starter',
    name: 'Starter',
    description: 'One agent, website chat widget, document training.',
    sortOrder: 1,
    pricing: { monthlyPriceMinor: rupees(14_999), yearlyPriceMinor: rupees(149_990) },
    limits: {
      ai_agents: hard(1),
      bots: hard(5),
      calling_agents: hard(0),
      team_members: hard(3),
      data_sources: hard(50),
      knowledge_databases: hard(2),
      live_apis: hard(3),
      integrations: hard(5),
      storage_bytes: hard(2 * GB),
      messages_per_period: billed(5_000, rupees(499), 1000),
      call_minutes_per_period: hard(0),
      api_calls_per_period: hard(50_000),
      reports_per_period: hard(20),
      embedding_tokens_per_period: hard(20_000_000),
      pages_crawled_per_period: hard(2_000),
      max_file_bytes: hard(50 * MB),
      max_media_minutes: hard(30),
      api_requests_per_minute: hard(60),
    },
  },
  {
    key: 'growth',
    name: 'Growth',
    description: 'Several agents, every channel, calling and live data.',
    sortOrder: 2,
    pricing: { monthlyPriceMinor: rupees(39_999), yearlyPriceMinor: rupees(399_990) },
    limits: {
      ai_agents: hard(5),
      bots: hard(25),
      calling_agents: hard(1),
      team_members: hard(10),
      data_sources: hard(500),
      knowledge_databases: hard(10),
      live_apis: hard(20),
      integrations: hard(20),
      storage_bytes: hard(10 * GB),
      messages_per_period: billed(25_000, rupees(399), 1000),
      call_minutes_per_period: billed(500, rupees(9)),
      api_calls_per_period: hard(500_000),
      reports_per_period: hard(200),
      embedding_tokens_per_period: hard(100_000_000),
      pages_crawled_per_period: hard(20_000),
      max_file_bytes: hard(200 * MB),
      max_media_minutes: hard(120),
      api_requests_per_minute: hard(300),
    },
  },
];
