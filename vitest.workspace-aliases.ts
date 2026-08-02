import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const repoRoot = dirname(fileURLToPath(import.meta.url))
const packagesDir = resolve(repoRoot, 'packages')

/**
 * Vite/Vitest `resolve.alias` entries pointing every `@sidekick/*` workspace
 * package at its `src` directory instead of the compiled `dist` that
 * `package.json#main` resolves to.
 *
 * `dist` is gitignored and only produced by `pnpm build`, so resolving
 * workspace imports through it makes test results a function of build state:
 * missing (fresh clone or worktree — "Failed to resolve entry"), or stale (an
 * older checkout's output — silently wrong, with no signal the results are
 * meaningless). Vitest transpiles `src` on the fly, so aliasing there makes
 * tests run against what is on disk right now, unconditionally.
 *
 * Coverage must be the full *transitive* `@sidekick/*` closure, not a
 * package's direct dependencies: one unaliased package anywhere in the graph
 * re-resolves through its own `dist`, loading a second copy of it with its own
 * module-level state. That is why the map is derived by scanning `packages/*`
 * rather than hand-listed per consumer — new packages and new edges are
 * covered without anyone having to re-derive the closure by hand.
 * `test/tooling/vitest-workspace-aliases.test.ts` enforces that coverage.
 */
export function workspaceSourceAliases(): Record<string, string> {
  const aliases: Record<string, string> = {}

  if (!existsSync(packagesDir)) return aliases

  for (const entry of readdirSync(packagesDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue

    const pkgDir = join(packagesDir, entry.name)
    const pkgJsonPath = join(pkgDir, 'package.json')
    const srcDir = join(pkgDir, 'src')

    if (!existsSync(pkgJsonPath) || !existsSync(srcDir)) continue

    const pkgJson = JSON.parse(readFileSync(pkgJsonPath, 'utf8')) as { name?: string }
    if (pkgJson.name) {
      aliases[pkgJson.name] = srcDir
    }
  }

  return aliases
}
