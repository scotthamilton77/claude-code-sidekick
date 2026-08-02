import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { describe, expect, it } from 'vitest'

/**
 * Anti-regression guard for the src/-not-dist/ alias invariant that
 * vitest.workspace-aliases.ts establishes (see there for why it matters).
 *
 * For each package with a vitest.config.ts, this loads that config and asserts
 * resolve.alias covers the package's full *transitive* @sidekick/* dependency
 * closure, each entry pointing at that dependency's src/. Asserting the
 * closure rather than direct dependencies is the whole point: a config can
 * alias every direct dependency and still let a transitive one resolve through
 * its own dist/, which is enough to load that package twice and split its
 * module-level state.
 *
 * This is a config-shape check, not a runtime import-resolution check, so a
 * future edit that re-hardcodes a partial alias list (or points one at dist/)
 * fails here without needing a stale build to reproduce it.
 */

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')
const packagesDir = join(repoRoot, 'packages')

// Temporary carve-out: sidekick-daemon's vitest.config.ts is being brought onto
// the shared helper by a separate change. Delete this entry once it uses
// workspaceSourceAliases() like every other package.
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

/**
 * Every @sidekick/* package reachable from `pkg` — its own dependencies and
 * devDependencies, then everything reachable from those.
 *
 * devDependencies are followed at every level on purpose. It over-approximates
 * the graph a test actually loads, and that is the safe direction: a package
 * can import a workspace package from src/ while declaring it a devDependency
 * (testing-fixtures does exactly this for @sidekick/core), so following only
 * `dependencies` past the root would miss genuinely-loaded packages and let an
 * unaliased one through.
 *
 * A package can appear in its own closure via a cycle. That self-alias is real
 * and must be asserted too — without it the package loads once from src/ (via
 * the test's own relative imports) and again from dist/ (via a dependency that
 * imports it by name).
 */
function workspaceClosure(pkg: PackageJson, dirsByName: Map<string, string>): string[] {
  const closure = new Set<string>()
  const queue = workspaceDependencyNames(pkg)

  while (queue.length > 0) {
    const depName = queue.pop()!
    if (closure.has(depName)) continue
    closure.add(depName)

    const depDir = dirsByName.get(depName)
    const depPkg = depDir === undefined ? undefined : readPackageJson(depDir)
    if (depPkg) queue.push(...workspaceDependencyNames(depPkg))
  }

  return [...closure].sort()
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * resolve.alias as a lookup table, plus what was found in its place when it is
 * unusable. Reading it must never throw: a config with no resolve.alias at all
 * has to fail the per-dependency assertion below — which names the package and
 * the dependency — rather than a TypeError from indexing undefined.
 */
function readAliasMap(config: unknown): { entries: Record<string, unknown>; shape: string } {
  const resolveField = isPlainObject(config) ? config.resolve : undefined
  const alias = isPlainObject(resolveField) ? resolveField.alias : undefined

  if (isPlainObject(alias)) return { entries: alias, shape: 'object' }
  if (alias === undefined) return { entries: {}, shape: 'no resolve.alias at all' }
  if (Array.isArray(alias)) {
    return { entries: {}, shape: 'resolve.alias in array form (this check requires the object form)' }
  }
  return { entries: {}, shape: `resolve.alias of type ${typeof alias}` }
}

function describeFound(entry: unknown, shape: string): string {
  if (entry === undefined) return shape === 'object' ? 'no entry for it' : shape
  return typeof entry === 'string' ? `"${entry}"` : `an entry of type ${typeof entry}`
}

const packageDirs = allPackageDirs()
const dirsByName = buildNameToDirMap()

describe('vitest.config.ts workspace source aliases', () => {
  const checkedPackages: string[] = []

  for (const dir of packageDirs) {
    if (EXCLUDED_PACKAGE_DIRS.has(dir)) continue

    const pkg = readPackageJson(dir)
    const configPath = join(packagesDir, dir, 'vitest.config.ts')
    if (!pkg || !existsSync(configPath)) continue

    const closure = workspaceClosure(pkg, dirsByName)
    if (closure.length === 0) continue

    checkedPackages.push(dir)

    it(`${pkg.name} aliases its whole transitive @sidekick/* closure to src/, not dist/`, async () => {
      const mod = (await import(pathToFileURL(configPath).href)) as { default?: unknown }
      const { entries, shape } = readAliasMap(mod.default)

      for (const depName of closure) {
        const depDir = dirsByName.get(depName)
        expect(
          depDir,
          `unknown workspace package "${depName}" reachable from ${pkg.name}`,
        ).toBeDefined()

        const expectedSrc = resolve(packagesDir, depDir!, 'src')
        const actual = entries[depName]

        expect(
          typeof actual === 'string' ? resolve(actual) : actual,
          `${dir}/vitest.config.ts must alias its transitive workspace dependency "${depName}" ` +
            `to "${expectedSrc}", but has ${describeFound(actual, shape)}. Without that alias the ` +
            `import resolves through ${depName}'s compiled dist/, which is gitignored and may be ` +
            `missing or stale.`,
        ).toBe(expectedSrc)
      }
    })
  }

  it('checked every package that has a vitest.config.ts and a workspace dependency', () => {
    expect(checkedPackages.length).toBeGreaterThan(0)
  })

  it('resolves each closure transitively, not just direct dependencies', () => {
    // Guards the guard: if workspaceClosure() is ever weakened back to direct
    // dependencies, no package's closure will exceed its direct list and this
    // fails — otherwise the checks above would silently stop covering the
    // transitive case they exist for.
    const widened = checkedPackages.filter((dir) => {
      const pkg = readPackageJson(dir)!
      return workspaceClosure(pkg, dirsByName).length > workspaceDependencyNames(pkg).length
    })

    expect(
      widened,
      'no package resolves a workspace dependency only transitively, so these checks cannot ' +
        'distinguish a transitive closure from a direct-dependency list',
    ).not.toHaveLength(0)
  })
})
