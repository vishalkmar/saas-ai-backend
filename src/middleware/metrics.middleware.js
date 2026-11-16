import express from 'express';

import { incCounter, observeHistogram } from '../lib/metrics.js';

/**
 * Counts every request and times it, labelled by route pattern (Phase 32).
 *
 * ## Where the pattern comes from
 *
 * `req.baseUrl + req.route.path` gives `/v1/tickets/:id` — but only while the
 * route is running. When a handler fails, Express unwinds the routers on the
 * way to the app-level error handler and restores `req.baseUrl` as it goes, so
 * by `finish` a 401 from `/v1/me` reads as `/me`. The pattern is therefore
 * stamped at the moment a route is dispatched, when both halves are right.
 * Patched once on Express's Route, which every router shares.
 */
const PATCHED = Symbol.for('saas.metrics.routePattern');
if (!express.Route.prototype[PATCHED]) {
  const dispatch = express.Route.prototype.dispatch;
  express.Route.prototype.dispatch = function dispatchWithPattern(req, res, done) {
    req.routePattern = `${req.baseUrl}${this.path}`;
    return dispatch.call(this, req, res, done);
  };
  express.Route.prototype[PATCHED] = true;
}

export function metricsMiddleware(req, res, next) {
  const started = process.hrtime.bigint();

  res.on('finish', () => {
    // Never the raw URL: one series per ticket id would exhaust the scraper.
    const route = req.routePattern ?? 'unmatched';
    const labels = { method: req.method, route, status: `${Math.floor(res.statusCode / 100)}xx` };
    const seconds = Number(process.hrtime.bigint() - started) / 1e9;

    incCounter('http_requests_total', 'HTTP requests handled, by route pattern and status class.', labels);
    observeHistogram(
      'http_request_duration_seconds',
      'Time from request received to response finished.',
      { method: req.method, route },
      seconds,
    );
  });

  next();
}
