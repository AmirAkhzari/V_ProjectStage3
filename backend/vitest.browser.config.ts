import { defineConfig } from 'vitest/config';

// Separate from the normal backend suite: requires Chromium and the client dependencies.
export default defineConfig({
  test: {
    environment: 'node',
    include: ['tests/browser/**/*.test.ts'],
    testTimeout: 120_000,
    hookTimeout: 180_000,
  },
});
