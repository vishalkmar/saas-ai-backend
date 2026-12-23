import compression from 'compression';
import cookieParser from 'cookie-parser';
import cors from 'cors';
import express from 'express';
import helmet from 'helmet';
import pinoHttp from 'pino-http';

import { env, isTest } from './config/env.js';
import { logger } from './lib/logger.js';
import { errorHandler, notFoundHandler } from './middleware/error-handler.middleware.js';
import { metricsMiddleware } from './middleware/metrics.middleware.js';
import { globalLimiter } from './middleware/rate-limit.middleware.js';
import payRoutes from './routes/pay.routes.js';
import { requestContext } from './middleware/request-context.middleware.js';
import { requireHttps } from './middleware/transport-security.middleware.js';
import v1Routes from './routes/index.js';

/**
 * Builds the Express app. Kept separate from `index.js` (which owns the HTTP
 * server and process lifecycle) so integration tests can mount the app with
 * supertest without binding a port.
 */
export function createApp() {
  const app = express();

  // Cloudflare and the hosting platform both sit in front of us; without this
  // `req.ip` is the proxy's address and every rate limit becomes global.
  if (env.TRUST_PROXY) app.set('trust proxy', 1);
  app.disable('x-powered-by');

  app.use(requestContext);
  // Before everything that can answer, so a request refused by HTTPS
  // enforcement or the rate limiter is still counted.
  app.use(metricsMiddleware);
  app.use(requireHttps);

  app.use(
    helmet({
      /*
       * Security phase: the API serves JSON and files, never pages — so its CSP
       * says exactly that. It matters because the web app proxies `/v1` on its
       * own origin: an uploaded SVG or an HTML "attachment" opened directly
       * would otherwise run script there, and script on that origin can call
       * /v1/auth/refresh. `sandbox` makes any such document inert.
       */
      contentSecurityPolicy: {
        useDefaults: false,
        directives: {
          defaultSrc: ["'none'"],
          frameAncestors: ["'none'"],
          baseUri: ["'none'"],
          formAction: ["'none'"],
          sandbox: [],
        },
      },
      crossOriginResourcePolicy: { policy: 'cross-origin' },
      hsts: { maxAge: 31_536_000, includeSubDomains: true, preload: true },
      referrerPolicy: { policy: 'no-referrer' },
    }),
  );
  // Nothing the API answers belongs in a search index.
  app.use((_req, res, next) => {
    res.setHeader('X-Robots-Tag', 'noindex, nofollow');
    next();
  });

  app.use(
    cors({
      origin(origin, callback) {
        // No Origin header = server-to-server (SDKs, curl, webhooks). Those are
        // authenticated by API key, not by origin, so they are allowed through.
        if (!origin) return callback(null, true);
        if (env.CORS_ORIGINS.includes(origin)) return callback(null, true);
        return callback(null, false);
      },
      credentials: true,
      maxAge: 86_400,
      // Security phase: name what a browser may send rather than echoing
      // whatever a preflight asks for.
      methods: ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE'],
      allowedHeaders: [
        'authorization',
        'content-type',
        'x-api-key',
        'x-request-id',
        'idempotency-key',
        'x-bot-proof',
        'x-filename',
        'x-signer-name',
      ],
      exposedHeaders: ['x-request-id', 'retry-after'],
    }),
  );

  app.use(compression());

  app.use(
    express.json({
      limit: '1mb',
      // Cashfree and WhatsApp both sign the *raw* bytes; re-serialising the
      // parsed object would change whitespace and break verification.
      verify: (req, _res, buf) => {
        req.rawBody = buf;
      },
    }),
  );
  app.use(express.urlencoded({ extended: true, limit: '1mb' }));

  // The refresh token travels as an httpOnly cookie, so it must be parsed
  // before any route that reads it. See routes/auth.routes.js for why.
  app.use(cookieParser());

  if (!isTest) {
    app.use(
      pinoHttp({
        logger,
        genReqId: (req) => req.id,
        autoLogging: {
          ignore: (req) => req.url.startsWith('/v1/health'),
        },
        customLogLevel(_req, res, err) {
          if (err || res.statusCode >= 500) return 'error';
          if (res.statusCode >= 400) return 'warn';
          return 'info';
        },
      }),
    );
  }

  // A broad ceiling under which each route group applies its own stricter
  // limit. Mounted after the body parser so the auth limiter can key on the
  // submitted email, and after logging so a throttled request is still traced.
  // The hand-over page to Cashfree's checkout: outside /v1, with its own CSP (48.18).
  app.use('/pay', globalLimiter, payRoutes);
  app.use('/v1', globalLimiter, v1Routes);

  app.use(notFoundHandler);
  app.use(errorHandler);

  return app;
}
