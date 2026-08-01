import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vitest/config'
import { workspaceSourceAliases } from '../../vitest.workspace-aliases'

const rootDir = dirname(fileURLToPath(import.meta.url))

export default defineConfig({
  resolve: {
    alias: {
      // Aliases every @sidekick/* workspace package to its src/ — see
      // vitest.workspace-aliases.ts for why this can't be hand-maintained.
      // (Previously aliased only @sidekick/types, though server/ also
      // imports @sidekick/core directly.)
      ...workspaceSourceAliases(),
      '@': resolve(rootDir, 'src'),
    },
  },
  test: {
    environment: 'node',
    include: ['src/**/__tests__/**/*.test.{ts,tsx}', 'server/**/__tests__/**/*.test.ts'],
    setupFiles: ['src/test-setup.ts'],
    coverage: {
      enabled: true,
      provider: 'v8',
      reporter: ['text', 'html', 'lcov'],
      reportsDirectory: resolve(rootDir, 'coverage'),
      exclude: [
        // Build artifacts and coverage reports
        'dist/**',
        'coverage/**',

        // Config files
        '*.config.{js,ts}',
        'vitest.config.ts',
        'vite.config.ts',
        'postcss.config.js',
        'tailwind.config.js',
        'eslint.config.js',

        // React UI components (require DOM/React testing infrastructure)
        'src/**/*.tsx',
        'src/components/**',

        // React hooks (primarily manage React state, require React testing)
        'src/hooks/**',

        // Mock/fixture data for UI development
        'src/data/mockData.ts',

        // Barrel files (re-export only)
        'src/components/common/index.ts',
        'src/components/events/index.ts',
        'src/components/views/index.ts',

        // Entry point (just wiring)
        'src/main.tsx',

        // Server API plugin (Vite dev server middleware)
        'server/api-plugin.ts',

        // Type guards in types/index.ts have runtime code but minimal ROI
        // (simple discriminated union checks)
        'src/types/index.ts',

        // Filter parser - untested utility (defer until needed)
        'src/lib/filter-parser.ts',
      ],
    },
  },
})
