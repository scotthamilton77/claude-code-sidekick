import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vitest/config'

const rootDir = dirname(fileURLToPath(import.meta.url))
const packagesDir = resolve(rootDir, '..')

export default defineConfig({
  resolve: {
    alias: {
      // Every workspace dependency resolves to src so that a source change in a
      // dependency can fail a daemon test without an intervening `pnpm build`.
      // These must stay exhaustive: an unaliased package resolves through its
      // package.json `main` to dist, which both hides source changes and can load
      // a second copy of a package already loaded from src.
      // Guarded by src/__tests__/workspace-alias-resolution.test.ts.
      '@sidekick/types': resolve(packagesDir, 'types/src'),
      '@sidekick/core': resolve(packagesDir, 'sidekick-core/src'),
      '@sidekick/shared-providers': resolve(packagesDir, 'shared-providers/src'),
      '@sidekick/feature-reminders': resolve(packagesDir, 'feature-reminders/src'),
      '@sidekick/feature-session-summary': resolve(packagesDir, 'feature-session-summary/src'),
      '@sidekick/testing-fixtures': resolve(packagesDir, 'testing-fixtures/src'),
    },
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
        'vitest.config.ts', // Config file
        'src/daemon.ts', // Orchestration layer, tested via E2E
        'src/index.ts', // Process entrypoint only
        'src/handlers/index.ts', // Barrel file - just re-exports
        'src/context-metrics/index.ts', // Barrel file - just re-exports
        'src/context-metrics/types.ts', // Re-exports Zod schemas and runtime defaults from @sidekick/types, plus internal interfaces
      ],
      thresholds: {
        statements: 90,
        branches: 85,
        functions: 88, // Chokidar error/ready callbacks are internal and untestable in unit tests
        lines: 90,
      },
    },
  },
})
