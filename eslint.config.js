import js from '@eslint/js';
import globals from 'globals';

/**
 * Lint rules for the API.
 *
 * These rules are **duplicated** in the frontend repo rather than shared from a
 * common package. That is deliberate: the two repos deploy independently, so a
 * config that reaches outside its own directory cannot be installed, cloned or
 * built on its own. Keeping the list here costs a copy and buys a repo that
 * works the moment it is cloned.
 */

/** Rules every JavaScript file in this repo is held to. */
const baseRules = {
  // --- correctness -----------------------------------------------------------
  eqeqeq: ['error', 'always', { null: 'ignore' }],
  'no-var': 'error',
  'prefer-const': ['error', { destructuring: 'all' }],
  'no-implicit-coercion': ['warn', { boolean: false }],
  'no-return-await': 'error',
  'require-atomic-updates': 'error',
  'no-promise-executor-return': 'error',
  'no-unmodified-loop-condition': 'error',
  'no-constant-binary-expression': 'error',

  // --- unused code -----------------------------------------------------------
  'no-unused-vars': [
    'error',
    {
      argsIgnorePattern: '^_',
      varsIgnorePattern: '^_',
      caughtErrorsIgnorePattern: '^_',
      ignoreRestSiblings: true,
    },
  ],

  // --- security / footguns ---------------------------------------------------
  'no-eval': 'error',
  'no-implied-eval': 'error',
  'no-new-func': 'error',
  'no-proto': 'error',
  'no-extend-native': 'error',

  // --- style that isn't Prettier's job ---------------------------------------
  'object-shorthand': ['error', 'always'],
  'prefer-template': 'error',
  'no-nested-ternary': 'warn',
  curly: ['error', 'multi-line'],
};

export default [
  {
    ignores: [
      '**/node_modules/**',
      '**/dist/**',
      '**/build/**',
      '**/coverage/**',
      'prisma/migrations/**',
      'storage/**',
    ],
  },
  js.configs.recommended,
  {
    files: ['**/*.js', '**/*.mjs'],
    languageOptions: {
      ecmaVersion: 2023,
      sourceType: 'module',
      globals: { ...globals.node },
    },
    rules: {
      ...baseRules,
      // The API must never write to stdout directly — everything goes through
      // the pino logger so it is structured, redacted and aggregatable.
      'no-console': 'error',
    },
  },
  {
    // Bootstrap files run before the logger exists, and scripts are operator
    // tools whose output is meant for a human terminal.
    files: ['src/config/env.js', 'prisma/seed.js', 'scripts/**/*.js', 'scripts/**/*.mjs'],
    rules: { 'no-console': 'off' },
  },
  {
    /*
     * The embed script runs on somebody else's website, not in this process.
     *
     * Browser globals rather than Node's, and `var` and `function` are allowed
     * on purpose: a customer's own build step may pass this file through a
     * minifier or a legacy transpiler, and a syntax error there takes down
     * their page. `no-console` is off because the console is the only place a
     * misconfigured widget may report itself — putting an error on somebody's
     * website in front of their customers is not an option.
     */
    files: ['src/widget/**/*.js'],
    languageOptions: {
      ecmaVersion: 5,
      sourceType: 'script',
      globals: { ...globals.browser },
    },
    rules: {
      ...baseRules,
      'no-console': 'off',
      'no-var': 'off',
      'prefer-arrow-callback': 'off',
      'object-shorthand': 'off',
      'prefer-template': 'off',
      'func-names': 'off',
      'prefer-destructuring': 'off',
      'no-plusplus': 'off',
    },
  },
  {
    files: ['tests/**/*.js', '**/*.test.js'],
    languageOptions: { globals: { ...globals.node } },
    rules: { 'no-console': 'off' },
  },
];
