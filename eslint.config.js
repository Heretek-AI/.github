'use strict';

// Minimal zero-dependency ESLint flat config for scripts/triage (CommonJS).
//
// Equivalent of `globals: { node: true }` without the `globals` npm package:
// Node runtime globals are inlined below so this repo keeps zero dependencies.
// Test files are ignored (node:test suites account for the bulk of the
// no-undef noise under flat config without an extra env package).

const NODE_GLOBALS = {
  __dirname: 'readonly',
  __filename: 'readonly',
  exports: 'writable',
  module: 'readonly',
  require: 'readonly',
  process: 'readonly',
  console: 'readonly',
  Buffer: 'readonly',
  setImmediate: 'readonly',
  clearImmediate: 'readonly',
  setTimeout: 'readonly',
  clearTimeout: 'readonly',
  setInterval: 'readonly',
  clearInterval: 'readonly',
  queueMicrotask: 'readonly',
  structuredClone: 'readonly',
  performance: 'readonly',
  fetch: 'readonly',
  URL: 'readonly',
  URLSearchParams: 'readonly',
  AbortController: 'readonly',
  AbortSignal: 'readonly',
  TextEncoder: 'readonly',
  TextDecoder: 'readonly',
  Blob: 'readonly',
  FormData: 'readonly',
  Headers: 'readonly',
  Request: 'readonly',
  Response: 'readonly',
};

module.exports = [
  {
    ignores: ['scripts/triage/test/**'],
  },
  {
    files: ['scripts/triage/**/*.js'],
    languageOptions: {
      ecmaVersion: 2023,
      sourceType: 'commonjs',
      globals: NODE_GLOBALS,
    },
  },
];
