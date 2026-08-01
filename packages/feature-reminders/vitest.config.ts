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
        'vitest.config.ts',
        'src/index.ts',
        'src/events.ts',
        'src/handlers/*/index.ts',
        'src/handlers/consumption/inject-*.ts',
        'src/handlers/ipc/types.ts',
      ],
      thresholds: {
        statements: 90,
        branches: 82,
        functions: 90,
        lines: 90,
      },
    },
  },
})
