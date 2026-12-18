import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['tests/**/*.test.ts'],
    testTimeout: 240_000,
    hookTimeout: 240_000,
    // DB and browser tests share embedded PostgreSQL ports and Chromium; run files one at a time.
    fileParallelism: false,
  },
});
