import { resolve } from 'node:path'
import { defineConfig } from 'vitest/config'

// `__dirname`, not `import.meta.url`: the alias guard imports this file, which pulls it
// into the CommonJS program of tsconfig.lint.json, where `import.meta` is a TS1343
// error. Vite injects `__dirname` into bundled config files regardless of module format.
const rootDir = __dirname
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
      // The aliases above make every dependency's source a module of this run, so the
      // report needs a bound or it would measure the whole workspace and these
      // thresholds would stop meaning anything about the daemon. This is that bound:
      // it drops files outside the package root before `exclude` is consulted, which
      // is why `exclude` carries no `../` entries. Vitest already defaults it to
      // false; it is stated because the aliases are what make it load-bearing.
      allowExternal: false,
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
