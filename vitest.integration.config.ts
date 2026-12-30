import { defineConfig } from 'vitest/config';

process.env.NODE_ENV = 'test';

export default defineConfig({
  test: {
    include: ['./integration-tests/*.test.ts'],
    globalSetup: './integration-tests/_helpers/setup.ts',
    // Each fixture installs a separate dependency tree against the same registries.
    maxWorkers: 2,
    hookTimeout: 300_000,
  },
});
