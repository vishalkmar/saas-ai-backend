/**
 * Type declarations for the Node SDK (module 26.02).
 *
 * Hand-written rather than generated, and deliberately so: these types are part
 * of the frozen v1 contract, and a generator pointed at the implementation
 * would happily follow a field rename into a breaking change nobody reviewed.
 *
 * Every response type below mirrors exactly what `tests/integration/public-api.test.js`
 * asserts on the server. If the two disagree, the test is right.
 */

export interface Citation {
  marker: number | null;
  label: string | null;
  sourceId: string | null;
  url: string | null;
}

export interface Answer {
  /**
   * `true` when a test key (`sk_test_…`) answered: a fixed "I am working" reply
   * with no model call and no usage. Live keys always get `false`.
   */
  testMode: boolean;
  answer: string;
  /** `false` means the agent declined to guess. Not an error. */
  answered: boolean;
  reason: string | null;
  conversationId: string | null;
  messageId: string | null;
  citations: Citation[];
  usage: {
    inputTokens: number | null;
    outputTokens: number | null;
    model: string | null;
  };
}

export interface Agent {
  id: string;
  name: string;
  description: string | null;
  isDefault: boolean;
  status: string;
  createdAt: string;
}

export interface Conversation {
  id: string;
  agentId: string;
  status: string;
  channel: string;
  externalId: string | null;
  messageCount: number;
  rating: number | null;
  startedAt: string;
  endedAt: string | null;
  updatedAt: string;
}

export interface Message {
  id: string;
  role: string;
  content: string;
  citations: Citation[];
  createdAt: string;
}

export interface ConversationDetail extends Conversation {
  messages: Message[];
}

export interface Document {
  id: string;
  agentId: string | null;
  name: string;
  type: string;
  status: string;
  statusMessage: string | null;
  sourceUrl: string | null;
  sizeBytes: number | null;
  chunkCount: number;
  createdAt: string;
  updatedAt: string;
}

export interface UsageLine {
  used: number;
  /** `null` means unmetered on this plan — not zero. */
  limit: number | null;
  remaining: number | null;
}

export interface Usage {
  periodStart: string;
  periodEnd: string;
  plan: { id: string; key: string; name: string } | null;
  metrics: Record<string, UsageLine>;
}

export interface KeyInfo {
  key: {
    id: string;
    name: string;
    type: 'LIVE' | 'TEST' | 'PUBLIC_WIDGET';
    scopes: string[];
    rateLimitPerMin: number;
    agentId: string | null;
    expiresAt: string | null;
    lastUsedAt: string | null;
  };
  tenant: { id: string; name: string | null };
}

export interface AskOptions {
  agentId?: string;
  conversationId?: string;
  externalId?: string;
  endUser?: { identifier: string; name?: string; meta?: Record<string, unknown> };
}

export type StreamEvent =
  | { type: 'conversation'; conversationId: string }
  | { type: 'token'; text: string }
  | { type: 'done'; [key: string]: unknown }
  | { type: string; [key: string]: unknown };

export class AgentError extends Error {
  code: string;
  status: number;
  details: unknown;
  requestId: string | null;
  /** True when retrying the identical request could succeed. */
  readonly retryable: boolean;
}

export interface ClientOptions {
  apiKey: string;
  baseUrl?: string;
  timeoutMs?: number;
  maxRetries?: number;
  fetch?: typeof fetch;
}

export class AgentClient {
  constructor(options: ClientOptions);

  me(): Promise<KeyInfo>;
  ask(question: string | (AskOptions & { question: string }), options?: AskOptions): Promise<Answer>;
  stream(
    question: string | (AskOptions & { question: string }),
    options?: AskOptions,
  ): AsyncGenerator<StreamEvent>;

  agents(): Promise<Agent[]>;
  conversations(query?: { agentId?: string; limit?: number }): Promise<Conversation[]>;
  conversation(id: string): Promise<ConversationDetail>;
  closeConversation(id: string): Promise<Conversation>;

  documents(query?: { agentId?: string; status?: string; limit?: number }): Promise<Document[]>;
  addDocument(input: { title: string; content: string; agentId?: string }): Promise<Document>;
  addWebsite(input: {
    url: string;
    agentId?: string;
    depth?: number;
    maxPages?: number;
    refreshInterval?: 'DAILY' | 'WEEKLY' | 'MONTHLY' | null;
  }): Promise<Document>;
  deleteDocument(id: string): Promise<{ id: string; deleted: boolean }>;

  usage(): Promise<Usage>;
}

export default AgentClient;
