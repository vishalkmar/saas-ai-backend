import { describe, expect, it } from 'vitest';
import { z } from 'zod';

import { queryBoolean } from '../../src/schemas/query.js';
import { adminCancelSubscriptionSchema } from '../../src/schemas/subscription.schemas.js';

/**
 * Booleans that arrived as text.
 *
 * ## Why this file exists
 *
 * `z.coerce.boolean()` is `Boolean(value)`, and `Boolean('false')` is **true**.
 * A query string carries text, so every `?flag=false` in this codebase was
 * being read as `true` — silently, and in the opposite direction from what the
 * client asked for.
 *
 * It was live in three places when this was found: `immediate` on cancelling a
 * subscription (an end-of-period cancellation became immediate), `dryRun` on a
 * billing preview, and `unreadOnly` on notifications. The first of those ends
 * somebody's service early.
 */

const parse = (value, fallback = false) => z.object({ flag: queryBoolean(fallback) }).parse(
  value === undefined ? {} : { flag: value },
).flag;

describe('a boolean in a query string', () => {
  it('reads the spellings that mean false', () => {
    // The whole point: `Boolean('false')` is true, so this must not be that.
    expect(parse('false')).toBe(false);
    expect(parse('0')).toBe(false);
    expect(parse('no')).toBe(false);
    expect(parse('FALSE')).toBe(false);
  });

  it('reads the spellings that mean true', () => {
    expect(parse('true')).toBe(true);
    expect(parse('1')).toBe(true);
    expect(parse('yes')).toBe(true);
    expect(parse('TRUE')).toBe(true);
  });

  it('accepts a real boolean, for a JSON body using the same schema', () => {
    expect(parse(true)).toBe(true);
    expect(parse(false)).toBe(false);
  });

  it('falls back when the parameter is absent', () => {
    expect(parse(undefined, true)).toBe(true);
    expect(parse(undefined, false)).toBe(false);
  });

  it('refuses a spelling it does not know rather than guessing', () => {
    /*
     * A typo should be a 422, not a silent `true`. `?immediate=ture` reading as
     * "yes, cancel now" is exactly the failure this whole file is about.
     */
    expect(() => parse('ture')).toThrow();
    expect(() => parse('')).toThrow();
    expect(() => parse('on')).toThrow();
  });
});

describe('an admin cancelling a subscription', () => {
  it('honours "not immediately"', () => {
    // This one ends somebody's service early when it is read backwards.
    expect(adminCancelSubscriptionSchema.parse({ immediate: 'false' }).immediate).toBe(false);
    expect(adminCancelSubscriptionSchema.parse({ immediate: 'true' }).immediate).toBe(true);
  });

  it('defaults to the end of the period', () => {
    expect(adminCancelSubscriptionSchema.parse({}).immediate).toBe(false);
  });
});
