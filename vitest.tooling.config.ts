import { defineConfig } from 'vitest/config'

// Separate from vitest.config.ts (which drives the root `vitest run
// --coverage` aggregate run over packages/*/src) and vitest.workspace.ts
// (which lists the packages that run). This config exists solely to run
// tooling-level tests that check the build/test tooling itself rather than
// any single package's src — see test/tooling/.
export default defineConfig({
  test: {
    include: ['test/tooling/**/*.test.ts'],
    environment: 'node',
  },
})
