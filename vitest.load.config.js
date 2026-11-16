import { defineConfig } from 'vitest/config';

import base from './vitest.config.js';

/**
 * Load tests (Phase 32, module 32.02): `npm run test:load`.
 *
 * Separate from `npm test` because they are slower and because what they
 * assert is capacity, not correctness alone — a busy CI runner should not fail
 * a pull request on a p95. Same database, same setup file, same forks.
 *
 * Spread rather than `mergeConfig`, which concatenates arrays: `include` would
 * become the whole unit and integration suite plus these.
 */
export default defineConfig({
  test: {
    ...base.test,
    include: ['tests/load/**/*.load.js'],
    setupFiles: ['tests/setup.js', 'tests/load/setup.js'],
    testTimeout: 180_000,
    hookTimeout: 180_000,
  },
});
