import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    include: ['tests/**/*.test.ts'],
    globals: false,
    pool: 'forks',
    poolOptions: {
      forks: {
        singleFork: false
      }
    },
    coverage: {
      provider: 'v8',
      include: ['src/**/*.ts'],
      reporter: ['text'],
      // Just below current coverage. Raise these as tests are added.
      thresholds: { statements: 90, branches: 85, functions: 89, lines: 90 },
    },
  }
});
