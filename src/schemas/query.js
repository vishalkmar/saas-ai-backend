import { z } from 'zod';

/**
 * Shared pieces for query strings.
 *
 * ## Why `z.coerce.boolean()` must never be used on a query parameter
 *
 * It is `Boolean(value)`, and `Boolean('false')` is **true** — as is
 * `Boolean('0')` and `Boolean('no')`. So `?immediate=false` reads as `true`,
 * and a client that carefully asked *not* to do something gets it done.
 *
 * That was live in three places before this was written: `immediate` on
 * cancelling a subscription (end-of-period became immediate), `dryRun` on a
 * billing preview, and `unreadOnly` on notifications. None of them fails
 * loudly; they simply do the opposite of what was asked.
 *
 * A query string carries text, so the parse has to be explicit about which text
 * means false.
 */

/**
 * A boolean that arrived as text.
 *
 * Accepts the spellings a client actually sends, in either case, and rejects
 * anything else rather than guessing — a typo should be a 422, not a silent
 * `true`.
 *
 * @param {boolean} [defaultValue]
 */
export function queryBoolean(defaultValue = false) {
  return z
    .union([z.boolean(), z.enum(['true', 'false', '1', '0', 'yes', 'no', 'TRUE', 'FALSE'])])
    .default(defaultValue)
    .transform((value) =>
      typeof value === 'boolean' ? value : ['true', '1', 'yes'].includes(value.toLowerCase()),
    );
}
