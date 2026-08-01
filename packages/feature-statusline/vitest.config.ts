import { defineConfig } from 'vitest/config'
import { workspaceSourceAliases } from '../../vitest.workspace-aliases'

export default defineConfig({
  resolve: {
    // Aliases every @sidekick/* workspace package to its src/ — see
    // vitest.workspace-aliases.ts for why this can't be hand-maintained.
    // (Previously aliased only @sidekick/feature-session-summary, and to its
    // compiled dist/ rather than src/ — silently stale unless rebuilt.)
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
        // Config files - boilerplate, no logic to test
        'vitest.config.ts',
        // Barrel exports - just re-exports, no runtime logic
        'src/index.ts',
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
