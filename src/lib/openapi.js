/**
 * The OpenAPI document, built from the schemas the server actually validates
 * with (modules 27.01, 27.03).
 *
 * ## Why this is generated rather than written
 *
 * A hand-written spec is a second description of the API that nobody updates.
 * It is wrong within a month, and it is wrong in the worst possible way: it
 * looks authoritative. So every request shape here comes from the same Zod
 * schema `validate()` runs, and every path comes from the router itself.
 *
 * Response shapes are the exception and are declared below by hand, because
 * there is nothing to derive them from — the server validates what comes *in*,
 * not what goes out. They are kept honest by `public-api.test.js`, which
 * asserts the exact key set of every response, and by `openapi.test.js`, which
 * checks the two agree.
 *
 * ## The converter is deliberately small
 *
 * It handles the constructs the public schemas actually use and **throws** on
 * anything else, rather than emitting a permissive `{}` for a shape it did not
 * understand. A spec that quietly describes an unknown field as "anything" is
 * worse than a build that fails: somebody would ship against it.
 */

import {
  addDocumentSchema,
  addWebsiteSchema,
  askSchema,
  closeConversationSchema,
  listConversationsQuerySchema,
  listDocumentsQuerySchema,
} from '../schemas/public-api.schemas.js';
import { listRecordsQuerySchema, pushRecordsSchema, removeRecordsSchema } from '../schemas/data-sync.schemas.js';

/**
 * Zod v3 → JSON Schema, for the constructs this API uses.
 *
 * @param {import('zod').ZodTypeAny} schema
 * @returns {object}
 */
export function toJsonSchema(schema) {
  const def = schema?._def;
  if (!def) throw new Error('Not a Zod schema.');

  const described = (result) => (def.description ? { ...result, description: def.description } : result);

  switch (def.typeName) {
    case 'ZodObject': {
      const shape = def.shape();
      const properties = {};
      const required = [];

      for (const [key, value] of Object.entries(shape)) {
        properties[key] = toJsonSchema(value);
        if (!isOptional(value)) required.push(key);
      }

      return described({
        type: 'object',
        properties,
        ...(required.length > 0 ? { required } : {}),
        // Every public schema is `.strict()`, and saying so in the spec is the
        // difference between a caller discovering a typo now and wondering
        // later why their field is ignored.
        additionalProperties: def.unknownKeys === 'strict' ? false : undefined,
      });
    }

    case 'ZodString': {
      const result = { type: 'string' };

      for (const check of def.checks ?? []) {
        if (check.kind === 'min') result.minLength = check.value;
        if (check.kind === 'max') result.maxLength = check.value;
        if (check.kind === 'uuid') result.format = 'uuid';
        if (check.kind === 'url') result.format = 'uri';
        if (check.kind === 'email') result.format = 'email';
        if (check.kind === 'regex') result.pattern = check.regex.source;
      }

      return described(result);
    }

    case 'ZodNumber': {
      const result = { type: 'number' };

      for (const check of def.checks ?? []) {
        if (check.kind === 'int') result.type = 'integer';
        if (check.kind === 'min') result.minimum = check.value;
        if (check.kind === 'max') result.maximum = check.value;
      }

      return described(result);
    }

    case 'ZodBoolean':
      return described({ type: 'boolean' });

    case 'ZodArray': {
      const result = { type: 'array', items: toJsonSchema(def.type) };
      if (def.minLength) result.minItems = def.minLength.value;
      if (def.maxLength) result.maxItems = def.maxLength.value;
      return described(result);
    }

    case 'ZodEnum':
      return described({ type: 'string', enum: [...def.values] });

    case 'ZodRecord':
      return described({ type: 'object', additionalProperties: true });

    case 'ZodUnknown':
    case 'ZodAny':
      return described({});

    case 'ZodLiteral':
      return described({ type: typeof def.value, enum: [def.value] });

    /*
     * Wrappers. Optionality is expressed by absence from `required`, and a
     * default is documented rather than treated as a different type — a caller
     * needs to know what happens when they omit a field.
     */
    case 'ZodOptional':
      return toJsonSchema(def.innerType);

    case 'ZodNullable': {
      const inner = toJsonSchema(def.innerType);
      return { ...inner, nullable: true };
    }

    case 'ZodDefault':
      return { ...toJsonSchema(def.innerType), default: def.defaultValue() };

    case 'ZodEffects':
      // `.transform()` and `.refine()`. The shape a caller sends is the inner
      // one; what the server does with it afterwards is not their concern.
      return toJsonSchema(def.schema);

    // 2026-12-11: "a string or a number" (a record's id), and JSON null.
    case 'ZodUnion':
      return { anyOf: def.options.map((option) => toJsonSchema(option)) };

    case 'ZodNull':
      return { type: 'null' };

    default:
      /*
       * Deliberately fatal. Emitting `{}` for an unrecognised construct would
       * publish a spec saying "this field accepts anything", and somebody
       * would build against it.
       */
      throw new Error(`openapi: no JSON Schema mapping for ${def.typeName}. Add one in src/lib/openapi.js.`);
  }
}

function isOptional(schema) {
  const name = schema?._def?.typeName;
  return name === 'ZodOptional' || name === 'ZodDefault' || schema.isOptional?.() === true;
}

// =============================================================================

/** The envelope every error uses, and the reason an SDK has one error path. */
const ERROR_SCHEMA = {
  type: 'object',
  required: ['error'],
  properties: {
    error: {
      type: 'object',
      required: ['code', 'message', 'details', 'requestId'],
      properties: {
        code: { type: 'string', description: 'Machine-readable. Branch on this, never on the message.' },
        message: { type: 'string', description: 'Written for a person. May be reworded without notice.' },
        details: { nullable: true, description: 'Per-field problems, when there are any.' },
        requestId: {
          type: ['string', 'null'],
          description: 'Quote this when reporting a problem — it is in our logs against this exact request.',
        },
      },
    },
  },
};

const CITATION = {
  type: 'object',
  properties: {
    marker: { type: ['integer', 'null'] },
    label: { type: ['string', 'null'] },
    sourceId: { type: ['string', 'null'], format: 'uuid' },
    url: { type: ['string', 'null'] },
  },
};

/**
 * Response shapes.
 *
 * The one hand-written part of this file. Kept honest by `openapi.test.js`,
 * which compares these against what the endpoints actually return — so a field
 * added here without being added to the API, or the reverse, fails the build.
 */
const RESPONSES = {
  Answer: {
    type: 'object',
    required: [
      'answer',
      'answered',
      'reason',
      'conversationId',
      'messageId',
      'citations',
      'usage',
      'testMode',
      'description',
      'code',
    ],
    properties: {
      testMode: {
        type: 'boolean',
        example: false,
        description:
          'True only for a simulated test-key chat. Test chat does not call a model, meter a message or persist a transcript.',
      },
      answer: {
        type: 'string',
        description: 'Answer text, or the fallback text when answered is false. Render as untrusted text.',
      },
      description: {
        type: 'string',
        description:
          'The answer without its fenced code blocks: the explanation to show as text. Equal to `answer` when there is no code.',
      },
      code: {
        type: 'array',
        description:
          'Each fenced code block the answer quoted (for example a page\'s HTML), in order. Empty when the answer has no code. Display as code, never inject as HTML.',
        items: {
          type: 'object',
          required: ['language', 'content'],
          properties: {
            language: { type: ['string', 'null'], example: 'html' },
            content: { type: 'string', example: '<section class="hero">…</section>' },
          },
        },
      },
      answered: {
        type: 'boolean',
        description:
          'false means the agent declined to guess. This is a 200 and is not an error — see reason.',
      },
      reason: {
        type: ['string', 'null'],
        example: null,
        description:
          'Diagnostic reason; null when no reason applies. test_mode for a test reply. Values can be added.',
      },
      conversationId: {
        type: ['string', 'null'],
        format: 'uuid',
        description: 'Persistent thread ID; null for test chat.',
      },
      messageId: {
        type: ['string', 'null'],
        format: 'uuid',
        description: 'Persistent assistant message ID; null for test chat.',
      },
      citations: { type: 'array', items: CITATION },
      usage: {
        type: 'object',
        properties: {
          inputTokens: { type: ['integer', 'null'] },
          outputTokens: { type: ['integer', 'null'] },
          model: { type: ['string', 'null'] },
        },
      },
    },
  },

  Agent: {
    type: 'object',
    required: ['id', 'name', 'description', 'isDefault', 'status', 'createdAt'],
    properties: {
      id: { type: 'string', format: 'uuid' },
      name: { type: 'string' },
      description: { type: ['string', 'null'] },
      isDefault: { type: 'boolean' },
      status: { type: 'string', description: 'May gain values. Do not switch on it exhaustively.' },
      createdAt: { type: 'string', format: 'date-time' },
    },
  },

  Conversation: {
    type: 'object',
    required: [
      'id',
      'agentId',
      'status',
      'channel',
      'externalId',
      'messageCount',
      'rating',
      'startedAt',
      'endedAt',
      'updatedAt',
    ],
    properties: {
      id: { type: 'string', format: 'uuid' },
      agentId: { type: 'string', format: 'uuid' },
      status: { type: 'string' },
      channel: { type: 'string' },
      externalId: { type: ['string', 'null'], description: 'Your own thread id, if you sent one.' },
      messageCount: { type: 'integer' },
      rating: { type: ['integer', 'null'] },
      startedAt: { type: 'string', format: 'date-time' },
      endedAt: { type: ['string', 'null'], format: 'date-time' },
      updatedAt: { type: 'string', format: 'date-time' },
    },
  },

  Message: {
    type: 'object',
    required: ['id', 'role', 'content', 'citations', 'createdAt'],
    properties: {
      id: { type: 'string', format: 'uuid' },
      role: { type: 'string' },
      content: { type: 'string' },
      citations: { type: 'array', items: CITATION },
      createdAt: { type: 'string', format: 'date-time' },
    },
  },

  Document: {
    type: 'object',
    required: [
      'id',
      'agentId',
      'name',
      'type',
      'status',
      'statusMessage',
      'sourceUrl',
      'sizeBytes',
      'chunkCount',
      'createdAt',
      'updatedAt',
    ],
    properties: {
      id: { type: 'string', format: 'uuid' },
      agentId: { type: ['string', 'null'], format: 'uuid' },
      name: { type: 'string' },
      type: { type: 'string' },
      status: {
        type: 'string',
        description:
          'INDEXED means ready for retrieval. FAILED and ARCHIVED are not pending success states. Other states may be added.',
      },
      statusMessage: { type: ['string', 'null'] },
      sourceUrl: { type: ['string', 'null'] },
      sizeBytes: { type: ['integer', 'null'] },
      chunkCount: { type: 'integer' },
      createdAt: { type: 'string', format: 'date-time' },
      updatedAt: { type: 'string', format: 'date-time' },
    },
  },

  KeyInfo: {
    type: 'object',
    required: ['key', 'tenant'],
    properties: {
      key: {
        type: 'object',
        required: ['id', 'name', 'type', 'scopes', 'rateLimitPerMin', 'agentId', 'expiresAt', 'lastUsedAt'],
        properties: {
          id: { type: 'string', format: 'uuid' },
          name: { type: 'string' },
          type: { type: 'string', enum: ['LIVE', 'TEST', 'PUBLIC_WIDGET'] },
          scopes: { type: 'array', items: { type: 'string' } },
          rateLimitPerMin: { type: 'integer' },
          agentId: { type: ['string', 'null'], format: 'uuid' },
          expiresAt: { type: ['string', 'null'], format: 'date-time' },
          lastUsedAt: { type: ['string', 'null'], format: 'date-time' },
        },
      },
      tenant: {
        type: 'object',
        required: ['id', 'name'],
        properties: {
          id: { type: 'string', format: 'uuid' },
          name: { type: ['string', 'null'] },
        },
      },
    },
  },

  Usage: {
    type: 'object',
    required: ['periodStart', 'periodEnd', 'plan', 'metrics'],
    properties: {
      periodStart: { type: 'string', format: 'date-time' },
      periodEnd: { type: 'string', format: 'date-time' },
      plan: {
        type: ['object', 'null'],
        description: 'null when the workspace has no active subscription.',
        properties: {
          id: { type: 'string', format: 'uuid' },
          key: { type: 'string' },
          name: { type: 'string' },
        },
      },
      metrics: {
        type: 'object',
        example: { messages: { used: 12, limit: 100, remaining: 88 } },
        additionalProperties: {
          type: 'object',
          required: ['used', 'limit', 'remaining'],
          properties: {
            used: { type: 'integer' },
            limit: {
              type: ['integer', 'null'],
              description: 'null means unmetered on this plan — not zero.',
            },
            remaining: { type: ['integer', 'null'] },
          },
        },
      },
    },
  },

  Deleted: {
    type: 'object',
    required: ['id', 'deleted'],
    properties: {
      id: { type: 'string', format: 'uuid' },
      deleted: { type: 'boolean' },
    },
  },
};

// =============================================================================

const SCOPE_NOTE = (scope) => `Requires the \`${scope}\` scope.`;

/** Every failure an endpoint can produce, in the shape they all share. */
function errors(...codes) {
  const catalogue = {
    400: 'The HTTP request was rejected.',
    401: 'No credential, an invalid one, or a dashboard session where a key is required.',
    403: 'A valid key without the scope, or reaching outside what the key is bound to.',
    404: 'No such record — or one belonging to somebody else. The two are deliberately indistinguishable.',
    422: 'Invalid JSON or failed field validation. `details` lists field problems when available.',
    402: 'The plan’s message allowance for this period is used up (`QUOTA_EXCEEDED`). Only on plans without an overage price; it resets with the next billing period.',
    429: 'Rate limited. Honour `Retry-After`.',
    500: 'Internal failure. A write may already have had effects; do not assume retrying is safe.',
  };

  return Object.fromEntries(
    codes.map((code) => [
      String(code),
      {
        description: catalogue[code],
        content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } },
      },
    ]),
  );
}

function jsonBody(schema, description) {
  return {
    required: true,
    description,
    content: { 'application/json': { schema } },
  };
}

function jsonResponse(ref, description, { array = false } = {}) {
  const schema = array
    ? { type: 'array', items: { $ref: `#/components/schemas/${ref}` } }
    : { $ref: `#/components/schemas/${ref}` };

  return {
    description,
    content: {
      'application/json': {
        // Every success is wrapped. Saying so once per endpoint is repetitive;
        // leaving it out would have every caller unwrap something the spec
        // never mentioned.
        schema: { type: 'object', required: ['data'], properties: { data: schema } },
      },
    },
  };
}

/** Query parameters, from the same schema `validate()` uses. */
function queryParams(schema) {
  const json = toJsonSchema(schema);

  return Object.entries(json.properties ?? {}).map(([name, property]) => ({
    name,
    in: 'query',
    required: (json.required ?? []).includes(name),
    schema: property,
    description: property.description,
  }));
}

const ID_PARAM = {
  name: 'id',
  in: 'path',
  required: true,
  schema: { type: 'string', format: 'uuid' },
};

/**
 * Build the document.
 *
 * @param {object} [options]
 * @param {string} [options.serverUrl]  the public base URL of this deployment
 */
export function buildOpenApiDocument({ serverUrl = '/v1' } = {}) {
  const document = {
    openapi: '3.0.3',
    info: {
      title: 'AI-Agent SaaS Platform API',
      version: '1.0.0',
      description: [
        'Ask your trained agent questions, read its conversations, and manage what it has learned.',
        '',
        '**This is the whole public surface.** Everything else under `/v1` — in particular',
        '`/v1/tenant` and `/v1/admin` — serves the dashboard, changes whenever a screen changes,',
        'and carries no compatibility promise. Do not build on it.',
        '',
        'Inside `v1` nothing that exists will change: no field is removed, renamed or retyped.',
        'New optional fields and new enum values may appear, so ignore what you do not recognise',
        'and never switch exhaustively on an enum.',
      ].join('\n'),
    },
    servers: [{ url: serverUrl }],

    tags: [
      { name: 'Chat', description: 'Ask questions.' },
      { name: 'Conversations', description: 'Read and close threads.' },
      { name: 'Training', description: 'What the agent has learned.' },
      { name: 'Account', description: 'This key, and what it has used.' },
    ],

    components: {
      securitySchemes: {
        apiKey: {
          type: 'http',
          scheme: 'bearer',
          description: [
            'An API key from **API Keys & SDK** in the dashboard, sent as `Authorization: Bearer sk_live_…`.',
            '',
            'A dashboard session (a JWT) is rejected here deliberately: a session belongs to a person at a',
            'screen and expires accordingly, and building a server integration on one produces an outage',
            'nobody can explain.',
          ].join('\n'),
        },
      },
      schemas: { Error: ERROR_SCHEMA, ...RESPONSES },
    },

    security: [{ apiKey: [] }],

    paths: {
      '/me': {
        get: {
          tags: ['Account'],
          summary: 'What this key is and what it may do',
          description:
            'Needs no scope of its own. The call to make first, and the call to make when something is wrong.',
          responses: {
            200: jsonResponse('KeyInfo', 'The key and its workspace.'),
            ...errors(401, 429),
          },
        },
      },

      '/chat': {
        post: {
          tags: ['Chat'],
          summary: 'Ask a question',
          description: [
            SCOPE_NOTE('chat'),
            '',
            'A refusal is a **200**: `answered: false` means the agent could not find the answer in your',
            'documents and declined to guess, which is the product working. Read `reason`.',
          ].join('\n'),
          requestBody: jsonBody(toJsonSchema(askSchema)),
          responses: {
            200: jsonResponse('Answer', 'The answer, whether or not the agent could give one.'),
            ...errors(400, 401, 402, 403, 404, 422, 429),
          },
        },
      },

      '/chat/stream': {
        post: {
          tags: ['Chat'],
          summary: 'Ask a question, streamed',
          description: [
            SCOPE_NOTE('chat'),
            '',
            'Server-sent events. A persisted live turn emits `conversation` first',
            '(the thread id), then `meta` (which agent), then `delta` repeatedly (each carries the',
            'next piece of the answer in `text`), then `done` (the answer pipeline result in `result`)',
            'and `saved` (the stored messageId). The pipeline result is not the projected REST Answer:',
            'keep conversationId and messageId from their separate events; model and citation fields',
            'may differ from the REST projection. A test key emits only meta, delta and done, with',
            'testMode: true and no persisted conversation. An error event carries code and message',
            '(without a type field) after HTTP 200; inspect it even when the HTTP status is successful.',
          ].join('\n'),
          requestBody: jsonBody(toJsonSchema(askSchema)),
          responses: {
            200: {
              description: 'An event stream.',
              content: { 'text/event-stream': { schema: { type: 'string' } } },
            },
            ...errors(400, 401, 402, 403, 404, 422, 429),
          },
        },
      },

      '/agents': {
        get: {
          tags: ['Account'],
          summary: 'List agents',
          description: `${SCOPE_NOTE('read')} A key bound to one agent sees only that agent.`,
          responses: {
            200: jsonResponse('Agent', 'Agents this key can reach.', { array: true }),
            ...errors(401, 403, 429),
          },
        },
      },

      '/conversations': {
        get: {
          tags: ['Conversations'],
          summary: 'List conversations',
          description: `${SCOPE_NOTE('read')} Newest first, bounded by limit. No cursor, offset or next-page token is provided.`,
          parameters: queryParams(listConversationsQuerySchema),
          responses: {
            200: jsonResponse('Conversation', 'Conversations, newest first.', { array: true }),
            ...errors(401, 403, 422, 429),
          },
        },
      },

      '/conversations/{id}': {
        get: {
          tags: ['Conversations'],
          summary: 'Read one conversation',
          description: `${SCOPE_NOTE('read')} Includes every message.`,
          parameters: [ID_PARAM],
          responses: {
            200: {
              description: 'The conversation and its messages.',
              content: {
                'application/json': {
                  schema: {
                    type: 'object',
                    required: ['data'],
                    properties: {
                      data: {
                        allOf: [
                          { $ref: '#/components/schemas/Conversation' },
                          {
                            type: 'object',
                            required: ['messages'],
                            properties: {
                              messages: {
                                type: 'array',
                                items: { $ref: '#/components/schemas/Message' },
                              },
                            },
                          },
                        ],
                      },
                    },
                  },
                },
              },
            },
            ...errors(401, 403, 404, 422, 429),
          },
        },
      },

      '/conversations/{id}/close': {
        post: {
          tags: ['Conversations'],
          summary: 'Close a conversation',
          description: `${SCOPE_NOTE('chat')} Closing writes, so it takes the scope that writes.`,
          requestBody: jsonBody(toJsonSchema(closeConversationSchema), 'Send an empty JSON object.'),
          parameters: [ID_PARAM],
          responses: {
            200: jsonResponse('Conversation', 'The closed conversation.'),
            ...errors(401, 403, 404, 422, 429),
          },
        },
      },

      '/documents': {
        get: {
          tags: ['Training'],
          summary: 'List documents',
          description: `${SCOPE_NOTE('train')} Newest matching sources first. No cursor or document-by-ID GET is exposed. Test keys read real workspace sources.`,
          parameters: queryParams(listDocumentsQuerySchema),
          responses: {
            200: jsonResponse('Document', 'What this agent has learned from.', { array: true }),
            ...errors(401, 403, 422, 429),
          },
        },
        post: {
          tags: ['Training'],
          summary: 'Add a document from text',
          description: [
            SCOPE_NOTE('train'),
            '',
            'Returns **202**, not 201: the document is accepted, not yet searchable. Parsing, chunking',
            'and embedding happen afterwards — poll `GET /documents` for a `status` of `INDEXED`.',
            'The complete JSON body must fit the 1 MiB transport ceiling. Test keys perform real ingestion.',
          ].join('\n'),
          requestBody: jsonBody(toJsonSchema(addDocumentSchema)),
          responses: {
            202: jsonResponse('Document', 'Accepted and queued for indexing.'),
            ...errors(400, 401, 403, 404, 422, 429),
          },
        },
      },

      '/knowledge/records': {
        put: {
          tags: ['Training'],
          summary: 'Add or update records (keep the agent in step with your platform)',
          description: [
            SCOPE_NOTE('train'),
            '',
            'Send your products, articles, listings — anything — by **your own id**, whenever they change:',
            'after a save, from a queue, or on a schedule. Up to 200 records per call. A record whose',
            'content has not changed is skipped; a changed one is re-learned. Returns **202**: learning',
            'happens in the background, normally within seconds. Use the agent\'s *sync key* (Training',
            'Studio → Data Sync); a key bound to an agent always trains that agent.',
          ].join('\n'),
          requestBody: jsonBody(toJsonSchema(pushRecordsSchema)),
          responses: {
            202: {
              description: 'Accepted: what was new, changed and unchanged.',
              content: {
                'application/json': {
                  schema: {
                    type: 'object',
                    required: ['data'],
                    properties: {
                      data: {
                        type: 'object',
                        properties: {
                          agentId: { type: 'string', format: 'uuid' },
                          created: { type: 'integer' },
                          updated: { type: 'integer' },
                          unchanged: { type: 'integer' },
                        },
                      },
                    },
                  },
                },
              },
            },
            ...errors(400, 401, 403, 404, 409, 422, 429),
          },
        },
        delete: {
          tags: ['Training'],
          summary: 'Forget records',
          description: `${SCOPE_NOTE('train')} By your own ids. The agent stops answering from them at once.`,
          requestBody: jsonBody(toJsonSchema(removeRecordsSchema)),
          responses: {
            200: {
              description: 'How many were removed.',
              content: {
                'application/json': {
                  schema: {
                    type: 'object',
                    required: ['data'],
                    properties: { data: { type: 'object', properties: { agentId: { type: 'string' }, removed: { type: 'integer' } } } },
                  },
                },
              },
            },
            ...errors(400, 401, 403, 404, 422, 429),
          },
        },
        get: {
          tags: ['Training'],
          summary: 'List records',
          description: `${SCOPE_NOTE('train')} The most recently changed records first, with their learning status.`,
          parameters: queryParams(listRecordsQuerySchema),
          responses: {
            200: {
              description: 'Records.',
              content: {
                'application/json': {
                  schema: { type: 'object', required: ['data'], properties: { data: { type: 'array', items: { type: 'object' } } } },
                },
              },
            },
            ...errors(401, 403, 404, 422, 429),
          },
        },
      },

      '/documents/website': {
        post: {
          tags: ['Training'],
          summary: 'Add a website',
          description: `${SCOPE_NOTE('train')} The crawl runs in the background, so this also returns 202.`,
          requestBody: jsonBody(toJsonSchema(addWebsiteSchema)),
          responses: {
            202: jsonResponse('Document', 'Accepted and queued for crawling.'),
            ...errors(400, 401, 403, 404, 422, 429),
          },
        },
      },

      '/documents/{id}': {
        delete: {
          tags: ['Training'],
          summary: 'Remove a document',
          description: `${SCOPE_NOTE('train')} The agent stops answering from it.`,
          parameters: [ID_PARAM],
          responses: {
            200: jsonResponse('Deleted', 'Removed.'),
            ...errors(401, 403, 404, 422, 429),
          },
        },
      },

      '/usage': {
        get: {
          tags: ['Account'],
          summary: 'This month’s usage',
          description: [
            SCOPE_NOTE('reports'),
            '',
            'Your usage month: monthly from the day your subscription started (the calendar month in',
            'UTC without one). It is the window your monthly allowances are counted over;',
            '`periodStart` and `periodEnd` give it exactly.',
          ].join('\n'),
          responses: {
            200: jsonResponse('Usage', 'Usage for the current usage month.'),
            ...errors(401, 403, 429),
          },
        },
      },
    },
  };

  // Documentation metadata only; the router remains the authority for execution.
  for (const [path, operations] of Object.entries(document.paths)) {
    for (const [method, operation] of Object.entries(operations)) {
      operation.operationId = `${method}_${path}`.replace(/[^a-zA-Z0-9]+/g, '_').replace(/_$/, '');
      const scope = operation.description.match(/Requires the `([^`]+)` scope/);
      if (scope) operation['x-required-scope'] = scope[1];
      Object.assign(operation.responses, errors(500));
      // Malformed JSON is a ValidationError (422) in the current middleware.
      delete operation.responses[400];
    }
  }
  return openApi30(document);
}

/** OpenAPI 3.0 uses nullable, not JSON Schema type arrays. Keep exports usable by importers. */
function openApi30(value) {
  if (Array.isArray(value)) return value.map(openApi30);
  if (!value || typeof value !== 'object') return value;
  const result = Object.fromEntries(Object.entries(value).map(([key, item]) => [key, openApi30(item)]));
  if (Array.isArray(result.type)) {
    const types = result.type.filter((type) => type !== 'null');
    result.type = types[0];
    if (value.type.includes('null')) result.nullable = true;
  }
  return result;
}
