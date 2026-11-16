import { env, isProduction } from '../config/env.js';
import { ForbiddenError } from '../lib/errors.js';
import { createLogger } from '../lib/logger.js';

const log = createLogger('transport-security');

/**
 * HTTPS only, in production (module 30.02).
 *
 * TLS terminates at Cloudflare (or the host's load balancer), so this process
 * sees plain HTTP either way and has to read the scheme the proxy saw from
 * `X-Forwarded-Proto` — which is only trustworthy with `TRUST_PROXY` on.
 *
 * Plain HTTP is **refused, not redirected**. A redirect would still have sent
 * the bearer token or the request body in the clear on the first request; a
 * client that gets a 403 is fixed once, by whoever configured it. HSTS (set by
 * helmet in `app.js`) stops browsers ever trying.
 *
 * Health checks are exempt: load balancers probe them over the private network.
 */
export function requireHttps(req, _res, next) {
  if (!isProduction || !env.TRUST_PROXY) return next();
  if (req.path === '/v1/health' || req.path === '/v1/health/ready') return next();
  if (req.secure || req.get('x-forwarded-proto') === 'https') return next();

  log.warn({ path: req.path }, 'Refused a plain-HTTP request');
  return next(new ForbiddenError('HTTPS is required.'));
}

/**
 * CSRF protection for the routes a cookie authenticates (module 30.09).
 *
 * Only two routes read a cookie — `/v1/auth/refresh` and `/v1/auth/logout` —
 * and the cookie is `SameSite=Lax`, `HttpOnly` and scoped to `/v1/auth`, which
 * already stops a cross-site form from sending it. This is the second layer:
 * when a cookie is present, the request must come from one of our own origins.
 *
 * A browser always sends `Origin` on a cross-origin POST, so a forged request
 * from another site carries that site's origin and is refused here even if a
 * browser bug or a same-site subdomain gets the cookie attached. A request with
 * no `Origin` and no `Referer` is a non-browser client, which cannot have been
 * tricked into anything.
 */
export function requireTrustedOrigin(cookieName) {
  return (req, _res, next) => {
    if (!req.cookies?.[cookieName]) return next();

    const origin = req.get('origin') ?? originOf(req.get('referer'));
    if (!origin || env.CORS_ORIGINS.includes(origin)) return next();

    log.warn({ origin, path: req.path }, 'Refused a cookie-authenticated request from an untrusted origin');
    return next(new ForbiddenError('This request did not come from a trusted origin.'));
  };
}

function originOf(url) {
  if (!url) return null;
  try {
    return new URL(url).origin;
  } catch {
    return 'invalid';
  }
}
