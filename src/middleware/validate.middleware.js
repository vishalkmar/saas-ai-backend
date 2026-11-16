import { z } from 'zod';
import { ValidationError } from '../lib/errors.js';

/**
 * Server-side schema validation for a route (Definition of Done, every phase).
 *
 * Validated values *replace* the raw ones, so downstream handlers only ever see
 * parsed, coerced, stripped data — an unlisted field in the body cannot reach a
 * Prisma `data` object and quietly write a column the caller shouldn't control.
 *
 * @param {{body?: import('zod').ZodTypeAny, query?: import('zod').ZodTypeAny, params?: import('zod').ZodTypeAny}} schemas
 */
/**
 * The body of an action endpoint that takes none — `publish`, `close`, `retry`.
 *
 * An empty object, strictly. Not "anything": an action that silently ignores
 * the fields a client sent is one where a client believes it passed an option
 * that nothing read (module 30.04).
 */
export const noBody = z.object({}).strict();

export function validate(schemas) {
  const middleware = (req, _res, next) => {
    const issues = [];

    for (const source of /** @type {const} */ (['params', 'query', 'body'])) {
      const schema = schemas[source];
      if (!schema) continue;

      const result = schema.safeParse(req[source]);
      if (result.success) {
        // req.query is a getter on Express 5; assign defensively.
        try {
          req[source] = result.data;
        } catch {
          Object.defineProperty(req, source, { value: result.data, writable: true, configurable: true });
        }
      } else {
        issues.push(
          ...result.error.issues.map((i) => ({
            source,
            path: i.path.join('.'),
            message: i.message,
            code: i.code,
          })),
        );
      }
    }

    if (issues.length > 0) return next(new ValidationError(issues));
    return next();
  };

  /*
   * Marked, so `tests/integration/validation-coverage.test.js` can walk the
   * router and find every route that takes input without validating it
   * (module 30.04). Which sources are covered travels with the mark.
   */
  middleware.validates = Object.keys(schemas).filter((key) => schemas[key]);
  return middleware;
}
