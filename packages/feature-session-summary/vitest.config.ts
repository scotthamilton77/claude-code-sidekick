import { defineConfig } from 'vitest/config'
import { workspaceSourceAliases } from '../../vitest.workspace-aliases'

export default defineConfig({
  resolve: {
    // Aliases every @sidekick/* workspace package to its src/ — see
    // vitest.workspace-aliases.ts for why this can't be hand-maintained.
    alias: workspaceSourceAliases(),
  },
  test: {
    globals: true,
    environment: 'node',
    exclude: ['dist/**', 'node_modules/**'],
    coverage: {
      provider: 'v8',
      reporter: ['text', 'json', 'html'],
      exclude: [
        '**/*.test.ts',
        '**/__tests__/**',
        '**/dist/**',
        // Low-ROI exclusions: config, barrel files, registration wiring
        'vitest.config.ts',
        'src/index.ts',
        'src/handlers/index.ts',
        // Pure data factories with v8 ignore pragmas in source
        'src/events.ts',
        // Pure type re-exports
        'src/types.ts',
      ],
      thresholds: {
        statements: 90,
        branches: 85,
        functions: 90,
        lines: 90,
      },
    },
  },
})
