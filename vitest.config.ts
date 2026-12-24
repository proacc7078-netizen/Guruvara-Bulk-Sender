import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['tests/**/*.test.ts', 'apps/server/src/**/*.test.ts'],
    exclude: ['dist/**', 'node_modules/**'],
    isolate: true,
    fileParallelism: false,
    hookTimeout: 60000,
    testTimeout: 60000,
  },
});
