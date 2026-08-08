import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    globals: false,
    include: ['tests/**/*.test.js', 'src/**/*.test.js'],
    setupFiles: ['tests/setup.js'],
    // Integration tests share one Postgres database; running files in parallel
    // would have them truncating each other's fixtures mid-assertion.
    fileParallelism: false,

    /**
     * Forks, not worker threads.
     *
     * These suites hold a Prisma connection pool and do a lot of native work
     * (argon2, pdfkit). Worker threads share the parent's heap limit and were
     * exiting under that pressure — "Worker exited unexpectedly", with no
     * failing assertion to point at. A forked process gets its own heap and its
     * own limit, which is what a database-backed integration suite actually
     * needs.
     *
     * `singleFork` is deliberately **off**, and was measured rather than
     * assumed: sharing one process across files also shares module state, and
     * doing so breaks 19 tests consistently. One fork per file, run
     * sequentially, is the combination that is both isolated and safe against a
     * shared database.
     */
    pool: 'forks',

    /*
     * Test files deliberately do **not** call `prisma.$disconnect()` in their
     * teardown. Vitest disposes the fork anyway, and disconnecting by hand
     * raced the Prisma engine's own shutdown — the fork exited mid-teardown and
     * surfaced as "Worker exited unexpectedly" with no failing assertion to
     * point at. Letting the process exit do it made the suite stable.
     */

    testTimeout: 20_000,

    /**
     * Vitest's default 10s teardown budget is not always enough for a fork that
     * is shutting down a Prisma query engine, and a fork killed mid-teardown is
     * reported as "Worker exited unexpectedly" — indistinguishable from a real
     * crash. Giving it room removes that source of noise.
     */
    teardownTimeout: 30_000,
    coverage: {
      provider: 'v8',
      reporter: ['text', 'lcov'],
      include: ['src/**/*.js'],
      exclude: ['src/index.js', 'src/**/*.test.js'],
    },
  },
});
