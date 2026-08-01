import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const repoRoot = dirname(fileURLToPath(import.meta.url))
const packagesDir = resolve(repoRoot, 'packages')

/**
 * Vite/Vitest `resolve.alias` entries that point every `@sidekick/*` workspace
 * package at its `src` directory instead of the compiled `dist` that
 * `package.json#main` resolves to.
 *
 * Without this, a workspace import inside a test (e.g. `import { x } from
 * '@sidekick/core'`) resolves through the normal node_modules symlink to
 * `packages/sidekick-core/dist/index.js`. `dist` is gitignored and only
 * produced by `pnpm build`, so an ordinary `git pull` followed by
 * `pnpm test` — with no build in between — runs against whatever `dist`
 * happens to be sitting on disk: missing entirely (fresh clone/worktree,
 * "Failed to resolve entry" errors), or stale (an older checkout's build,
 * silently wrong results with no signal that they're meaningless).
 *
 * Vite/Vitest transpiles `src` on the fly, so aliasing to `src` makes tests
 * run against current source unconditionally — no build step required, and
 * no way for the result to reflect anything other than what's on disk right
 * now.
 *
 * The map is computed by scanning `packages/*` for a `package.json` with a
 * `src` directory, keyed by each package's declared `name`. A newly added
 * workspace package — or a newly added dependency on an existing one — is
 * covered automatically the next time this runs; nothing needs to be
 * hand-added here or in any package's `vitest.config.ts`. This also means
 * the map naturally includes the *transitive* closure of `@sidekick/*`
 * packages (e.g. a package that only directly depends on
 * `@sidekick/testing-fixtures`, which itself imports `@sidekick/core`,
 * still needs `@sidekick/core` aliased for that nested import to resolve to
 * source) without every consumer having to work that out by hand.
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
