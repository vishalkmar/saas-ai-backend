/**
 * Load-suite setup, after tests/setup.js.
 *
 * Rate limits are skipped in the ordinary suite. Here they are on: a load test
 * that bypasses the limiter measures a system that does not exist in
 * production, and proving a budget holds under contention is part of the job.
 */
process.env.RATE_LIMITS_IN_TESTS = 'true';
