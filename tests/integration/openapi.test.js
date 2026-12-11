import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';

import { createApp } from '../../src/app.js';
import { buildOpenApiDocument, toJsonSchema } from '../../src/lib/openapi.js';
import publicApiRoutes from '../../src/routes/public-api.routes.js';
import * as schemas from '../../src/schemas/public-api.schemas.js';

/**
 * The OpenAPI document (modules 27.01, 27.03).
 *
 * ## What this file is for
 *
 * A generated spec is only worth having if something proves it still matches
 * the API. Otherwise it is a hand-written spec with extra steps: it looks
 * authoritative, it is wrong within a month, and somebody builds against it.
 *
 * So this asserts the two things that would actually go wrong:
 *
 * 1. **Every route the public router serves is in the spec**, read off the
 *    router itself rather than from a list somebody maintains. Add an endpoint
 *    and forget to document it, and this fails.
 * 2. **Every documented path exists**, so a removed endpoint cannot linger in
 *    the docs as an invitation to call something that 404s.
 *
 * The response *shapes* are proven in `public-api.test.js`, which asserts the
 * exact key set of every response. The check here is that the spec's `required`
 * lists say the same thing — the two files are the freeze, and they have to
 * agree.
 */

const app = createApp();

/** The paths the router actually serves, read from Express's own stack. */
function routerPaths() {
  const found = new Set();

  for (const layer of publicApiRoutes.stack) {
    if (!layer.route) continue;

    for (const [method, enabled] of Object.entries(layer.route.methods)) {
      if (enabled) found.add(`${method.toUpperCase()} ${layer.route.path}`);
    }
  }

  return found;
}

/** `/conversations/:id` in Express is `/conversations/{id}` in OpenAPI. */
const toExpress = (path) => path.replace(/\{(\w+)\}/g, ':$1');

function specPaths(document) {
  const found = new Set();

  for (const [path, operations] of Object.entries(document.paths)) {
    for (const method of Object.keys(operations)) {
      found.add(`${method.toUpperCase()} ${toExpress(path)}`);
    }
  }

  return found;
}

/*
 * Served without a key, so it is not in the spec's own path list — a developer
 * reads the documentation before they have a key.
 */
const UNDOCUMENTED_BY_DESIGN = new Set(['GET /openapi.json']);

// =============================================================================

describe('the document itself', () => {
  const document = buildOpenApiDocument();

  it('is a valid-looking OpenAPI 3 document', () => {
    expect(document.openapi).toMatch(/^3\./);
    expect(document.info.title).toBeTruthy();
    expect(document.info.version).toBeTruthy();
    expect(Object.keys(document.paths).length).toBeGreaterThan(0);
  });

  it('says the API is authenticated by a key, everywhere', () => {
    expect(document.security).toEqual([{ apiKey: [] }]);
    expect(document.components.securitySchemes.apiKey.scheme).toBe('bearer');
  });

  it('warns that the dashboard API is not part of the contract', () => {
    // The most expensive mistake somebody can make with this platform is
    // building on /v1/tenant, so it is said in the description, not a footnote.
    expect(document.info.description).toMatch(/\/v1\/tenant/);
    expect(document.info.description).toMatch(/no compatibility promise/i);
  });

  it('describes every response as wrapped in `data`', () => {
    for (const [path, operations] of Object.entries(document.paths)) {
      for (const [method, operation] of Object.entries(operations)) {
        for (const [status, response] of Object.entries(operation.responses)) {
          const schema = response.content?.['application/json']?.schema;
          if (!schema || Number(status) >= 400) continue;

          expect(schema.properties?.data, `${method} ${path} ${status}`).toBeDefined();
        }
      }
    }
  });

  it('describes every failure with the shared error envelope', () => {
    for (const [path, operations] of Object.entries(document.paths)) {
      for (const [method, operation] of Object.entries(operations)) {
        for (const [status, response] of Object.entries(operation.responses)) {
          if (Number(status) < 400) continue;

          expect(response.content['application/json'].schema.$ref, `${method} ${path} ${status}`).toBe(
            '#/components/schemas/Error',
          );
        }
      }
    }
  });

  it('documents 401 and 429 on every endpoint', () => {
    /*
     * Both can happen to any call — one because a key can be revoked at any
     * moment, the other because every endpoint is rate limited. An SDK author
     * reading the spec should not have to guess which endpoints can do that.
     */
    for (const [path, operations] of Object.entries(document.paths)) {
      for (const [method, operation] of Object.entries(operations)) {
        expect(Object.keys(operation.responses), `${method} ${path}`).toEqual(
          expect.arrayContaining(['401', '429']),
        );
      }
    }
  });

  it('exports OpenAPI 3.0 nullable schemas and valid local references', () => {
    const inspect = (value) => {
      if (!value || typeof value !== 'object') return;
      expect(Array.isArray(value.type), 'OpenAPI 3.0 does not accept type arrays').toBe(false);
      if (value.$ref) expect(document.components.schemas[value.$ref.split('/').pop()]).toBeDefined();
      Object.values(value).forEach(inspect);
    };
    inspect(document);
    expect(document.components.schemas.Answer.properties.conversationId).toMatchObject({
      type: 'string',
      nullable: true,
    });
  });

  it('documents the real test-mode and close-thread contracts', () => {
    expect(document.components.schemas.Answer.properties.testMode.type).toBe('boolean');
    expect(document.paths['/chat/stream'].post.description).toMatch(
      /test key emits only meta, delta and done/i,
    );
    expect(
      document.paths['/conversations/{id}/close'].post.requestBody.content['application/json'].schema,
    ).toEqual(toJsonSchema(schemas.closeConversationSchema));
    expect(document.paths['/documents'].get.description).toMatch(/No cursor/);
    expect(document.paths['/documents'].post.description).toMatch(/1 MiB/);
    expect(document.paths['/chat'].post.responses[500].description).toMatch(/effects/);
  });
});

describe('the spec and the router agree', () => {
  const document = buildOpenApiDocument();

  it('documents every route the router serves', () => {
    const undocumented = [...routerPaths()].filter(
      (route) => !specPaths(document).has(route) && !UNDOCUMENTED_BY_DESIGN.has(route),
    );

    expect(undocumented, 'add these to buildOpenApiDocument in src/lib/openapi.js').toEqual([]);
  });

  it('does not document a route that no longer exists', () => {
    const phantom = [...specPaths(document)].filter((route) => !routerPaths().has(route));

    expect(phantom, 'these are in the spec but not in the router').toEqual([]);
  });
});

describe('request shapes come from the schemas the server validates with', () => {
  it('converts every public schema without falling back to "anything"', () => {
    /*
     * The converter throws on a construct it does not recognise rather than
     * emitting `{}`. This is what turns that into a build failure the moment
     * somebody adds one, instead of a spec that quietly says a field accepts
     * anything.
     */
    for (const [name, schema] of Object.entries(schemas)) {
      expect(() => toJsonSchema(schema), name).not.toThrow();
    }
  });

  it('carries the real bounds, not invented ones', () => {
    const ask = toJsonSchema(schemas.askSchema);

    expect(ask.properties.question).toMatchObject({ type: 'string', maxLength: 4000, minLength: 1 });
    expect(ask.properties.agentId).toMatchObject({ type: 'string', format: 'uuid' });
    expect(ask.required).toEqual(['question']);
  });

  it('says that unknown fields are refused', () => {
    // Every public schema is `.strict()`. A caller who typed `agent_id` should
    // be able to read that from the spec rather than discover it from a 422.
    expect(toJsonSchema(schemas.askSchema).additionalProperties).toBe(false);
  });

  it('documents a default rather than hiding it', () => {
    const query = toJsonSchema(schemas.listConversationsQuerySchema);

    expect(query.properties.limit.default).toBe(50);
    expect(query.required).toBeUndefined();
  });

  it('refuses to describe a construct it does not understand', () => {
    expect(() => toJsonSchema(z.map(z.string(), z.string()))).toThrow(/no JSON Schema mapping/);
  });
});

describe('the spec matches what the endpoints actually return', () => {
  /*
   * The response shapes in the spec are the one hand-written part. These keep
   * them tied to `public-api.test.js`, which asserts the exact key set of every
   * response against a live server — if the two lists disagree, one of them is
   * lying to somebody.
   */
  const document = buildOpenApiDocument();
  const required = (name) => document.components.schemas[name].required.slice().sort();

  it('Answer', () => {
    expect(required('Answer')).toEqual([
      'answer',
      'answered',
      'citations',
      'code',
      'conversationId',
      'description',
      'messageId',
      'reason',
      'testMode',
      'usage',
    ]);
  });

  it('Conversation', () => {
    expect(required('Conversation')).toEqual([
      'agentId',
      'channel',
      'endedAt',
      'externalId',
      'id',
      'messageCount',
      'rating',
      'startedAt',
      'status',
      'updatedAt',
    ]);
  });

  it('Document', () => {
    expect(required('Document')).toEqual([
      'agentId',
      'chunkCount',
      'createdAt',
      'id',
      'name',
      'sizeBytes',
      'sourceUrl',
      'status',
      'statusMessage',
      'type',
      'updatedAt',
    ]);
  });

  it('Agent', () => {
    expect(required('Agent')).toEqual(['createdAt', 'description', 'id', 'isDefault', 'name', 'status']);
  });

  it('Message', () => {
    expect(required('Message')).toEqual(['citations', 'content', 'createdAt', 'id', 'role']);
  });
});

describe('GET /v1/openapi.json', () => {
  it('is served without a key', async () => {
    /*
     * A developer reads the documentation before they have a key. A spec behind
     * authentication is a spec nobody can use to decide whether to sign up.
     */
    const res = await request(app).get('/v1/openapi.json');

    expect(res.status).toBe(200);
    expect(res.body.openapi).toMatch(/^3\./);
  });

  it('points at this deployment, not at a hard-coded host', async () => {
    const res = await request(app).get('/v1/openapi.json');

    expect(res.body.servers[0].url).toMatch(/\/v1$/);
    expect(res.body.servers[0].url).not.toContain('example.com');
  });

  it('is cacheable, because it only changes when the code does', async () => {
    const res = await request(app).get('/v1/openapi.json');

    expect(res.headers['cache-control']).toMatch(/max-age/);
  });
});
