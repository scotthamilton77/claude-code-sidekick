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
        // Config file - not runtime code
        'vitest.config.ts',
        // Pure type definitions - no runtime code
        'src/feature-types.ts',
        // Pure type re-exports - no runtime logic
        'src/runtime-context.ts',
        // Barrel files - only re-exports
        'src/index.ts',
        'src/state/index.ts',
        // IPC service layer - requires Unix sockets, cannot run in sandbox (EPERM); tested via INTEGRATION_TESTS=1
        'src/daemon-client.ts',
        'src/ipc-service.ts',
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
