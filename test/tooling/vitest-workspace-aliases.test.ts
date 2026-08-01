import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { describe, expect, it } from 'vitest'

/**
 * Guards against packages/*.vitest.config.ts silently resolving a
 * @sidekick/* workspace import to a package's compiled dist/ instead of its
 * src/. See vitest.workspace-aliases.ts for the full defect writeup: dist/
 * is gitignored and only produced by `pnpm build`, so any package whose
 * test config doesn't alias a workspace dependency to src/ produces test
 * results that depend on whether — and when — someone last ran a build.
 *
 * For every package with at least one `workspace:*` dependency, this
 * dynamically loads that package's vitest.config.ts and asserts its
 * resolve.alias has an entry for each such dependency, pointing at that
 * dependency's src/ directory. This is a config-shape check, not a runtime
 * import-resolution check — but it independently verifies the exact
 * invariant vitest.workspace-aliases.ts is meant to establish, so a future
 * edit that re-hardcodes a partial alias list (or points one at dist/
 * again) fails here without needing to reproduce a stale build to notice.
 */

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')
const packagesDir = join(repoRoot, 'packages')

// sidekick-daemon's vitest.config.ts is maintained by a separate,
// concurrent change (see vitest.workspace-aliases.ts's own history) and is
// intentionally out of scope for this check.
const EXCLUDED_PACKAGE_DIRS = new Set(['sidekick-daemon'])

interface PackageJson {
  name?: string
  dependencies?: Record<string, string>
  devDependencies?: Record<string, string>
}

function readPackageJson(dir: string): PackageJson | undefined {
  const path = join(packagesDir, dir, 'package.json')
  if (!existsSync(path)) return undefined
  return JSON.parse(readFileSync(path, 'utf8')) as PackageJson
}

function allPackageDirs(): string[] {
  return readdirSync(packagesDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
}

function buildNameToDirMap(): Map<string, string> {
  const map = new Map<string, string>()
  for (const dir of allPackageDirs()) {
    const pkg = readPackageJson(dir)
    if (pkg?.name) map.set(pkg.name, dir)
  }
  return map
}

function workspaceDependencyNames(pkg: PackageJson): string[] {
  return Object.entries({ ...pkg.dependencies, ...pkg.devDependencies })
    .filter(([, version]) => typeof version === 'string' && version.startsWith('workspace:'))
    .map(([depName]) => depName)
}

const packageDirs = allPackageDirs()
const dirsByName = buildNameToDirMap()

describe('vitest.config.ts workspace source aliases', () => {
  const checkedAtLeastOnePackage: string[] = []

  for (const dir of packageDirs) {
    if (EXCLUDED_PACKAGE_DIRS.has(dir)) continue

    const pkg = readPackageJson(dir)
    const configPath = join(packagesDir, dir, 'vitest.config.ts')
    if (!pkg || !existsSync(configPath)) continue

    const workspaceDeps = workspaceDependencyNames(pkg)
    if (workspaceDeps.length === 0) continue

    checkedAtLeastOnePackage.push(dir)

    it(`${pkg.name} aliases every @sidekick/* workspace dependency to its src/, not dist/`, async () => {
      const mod = (await import(pathToFileURL(configPath).href)) as {
        default: { resolve?: { alias?: unknown } }
      }
      const alias = mod.default.resolve?.alias

      expect(
        Boolean(alias) && typeof alias === 'object' && !Array.isArray(alias),
        `${dir}/vitest.config.ts must define resolve.alias as a plain object`,
      ).toBe(true)

      const aliasMap = alias as Record<string, string>

      for (const depName of workspaceDeps) {
        const depDir = dirsByName.get(depName)
        expect(depDir, `unknown workspace package "${depName}" (a dependency of ${pkg.name})`).toBeDefined()

        const expectedSrc = resolve(packagesDir, depDir!, 'src')
        const actual = aliasMap[depName]

        expect(
          actual,
          `${dir}/vitest.config.ts has no resolve.alias entry for its workspace dependency ` +
            `"${depName}" — without one, tests silently fall back to that package's compiled ` +
            `dist/, which may be missing or stale.`,
        ).toBeDefined()

        expect(
          resolve(actual),
          `${dir}/vitest.config.ts aliases "${depName}" to "${actual}", not its src/ ` +
            `(expected "${expectedSrc}") — this can silently resolve to a stale build.`,
        ).toBe(expectedSrc)
      }
    })
  }

  it('checked at least one package with a workspace dependency', () => {
    expect(checkedAtLeastOnePackage.length).toBeGreaterThan(0)
  })
})
