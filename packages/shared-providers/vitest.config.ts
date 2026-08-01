import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vitest/config'
import { workspaceSourceAliases } from '../../vitest.workspace-aliases'

const rootDir = dirname(fileURLToPath(import.meta.url))

export default defineConfig({
  resolve: {
    // Aliases every @sidekick/* workspace package to its src/ — see
    // vitest.workspace-aliases.ts for why this can't be hand-maintained.
    alias: workspaceSourceAliases(),
  },
  test: {
    environment: 'node',
    exclude: ['dist/**', 'node_modules/**'],
    coverage: {
      enabled: true,
      provider: 'v8',
      reporter: ['text', 'html', 'lcov'],
      reportsDirectory: resolve(rootDir, 'coverage'),
      exclude: [
        'dist/**',
        'coverage/**',
        'vitest.config.ts', // Config file - no runtime code
        'src/index.ts', // Barrel file - only re-exports
        'src/providers/emulators/index.ts', // Barrel file - only re-exports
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
