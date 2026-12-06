import { defineConfig } from 'vitest/config'

// Separate from vitest.config.ts (which drives the root `vitest run
// --coverage` aggregate run over packages/*/src) and from each package's
// own vitest.config.ts (run via `pnpm -r test`). This config exists solely to run
// tooling-level tests that check the build/test tooling itself rather than
// any single package's src — see test/tooling/.
export default defineConfig({
  test: {
    include: ['test/tooling/**/*.test.ts'],
    environment: 'node',
  },
})
