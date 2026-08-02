import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

// Bare-specifier imports: resolved by the `resolve.alias` map in vitest.config.ts.
import * as coreViaPackage from '@sidekick/core'
import * as remindersViaPackage from '@sidekick/feature-reminders'
import * as sessionSummaryViaPackage from '@sidekick/feature-session-summary'
import * as providersViaPackage from '@sidekick/shared-providers'
import * as fixturesViaPackage from '@sidekick/testing-fixtures'
import * as typesViaPackage from '@sidekick/types'

// Path imports: unambiguously the TypeScript source of each dependency.
import * as coreViaSrc from '../../../sidekick-core/src/index'
import * as remindersViaSrc from '../../../feature-reminders/src/index'
import * as sessionSummaryViaSrc from '../../../feature-session-summary/src/index'
import * as providersViaSrc from '../../../shared-providers/src/index'
import * as fixturesViaSrc from '../../../testing-fixtures/src/index'
import * as typesViaSrc from '../../../types/src/index'

/**
 * Every manifest field npm and pnpm install dependencies from. `dependencies` and
 * `devDependencies` are not the whole set: pnpm honours `workspace:` ranges in
 * `peerDependencies` and `optionalDependencies` too, so a workspace package
 * introduced under either would resolve through `dist` with this guard still
 * green — precisely the blindness the guard exists to prevent.
 */
const DEPENDENCY_FIELDS = ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies'] as const

type Manifest = Partial<Record<(typeof DEPENDENCY_FIELDS)[number], Record<string, string>>>

function readManifest(): Manifest {
  return JSON.parse(readFileSync(resolve(__dirname, '../../package.json'), 'utf8')) as Manifest
}

/**
 * The daemon suite must exercise its workspace dependencies' *source*, not their
 * compiled `dist/` output.
 *
 * Without a `src` alias, a bare specifier resolves through the workspace symlink to
 * the package's `main` (`dist/index.js`). The suite then tests a build artifact: a
 * change under `packages/sidekick-core/src` cannot fail a daemon test until someone
 * runs `pnpm build`, and a stale `dist` reports green regardless. That was the state
 * of this package until `@sidekick/types` was the only alias, and it pointed at
 * `types/dist/index.js`.
 *
 * Each case below imports a dependency twice — once by package name, once by relative
 * path into its `src` — and asserts both specifiers land on the same module instance.
 * Vite returns one module namespace object per resolved id, so identity holds only if
 * the alias resolves the package name to that same source file. If an alias is dropped
 * or repointed at `dist`, the two imports become distinct modules and the test fails.
 *
 * Identity also guards against a subtler fault: a partial alias map can load one
 * package twice (once from `src` via the daemon, once from `dist` via an unaliased
 * dependency's own resolution), splitting module-level state across two copies.
 */
describe('workspace dependency resolution', () => {
  const casesByPackage = {
    '@sidekick/types': [typesViaPackage, typesViaSrc],
    '@sidekick/core': [coreViaPackage, coreViaSrc],
    '@sidekick/shared-providers': [providersViaPackage, providersViaSrc],
    '@sidekick/feature-reminders': [remindersViaPackage, remindersViaSrc],
    '@sidekick/feature-session-summary': [sessionSummaryViaPackage, sessionSummaryViaSrc],
    '@sidekick/testing-fixtures': [fixturesViaPackage, fixturesViaSrc],
  } as const

  for (const [packageName, [viaPackage, viaSrc]] of Object.entries(casesByPackage)) {
    it(`resolves ${packageName} to src, not dist`, () => {
      expect(viaPackage).toBe(viaSrc)
    })
  }

  it('covers every workspace dependency, in every dependency field', () => {
    const declared = [
      ...new Set(
        DEPENDENCY_FIELDS.flatMap((field) => Object.entries(readManifest()[field] ?? {}))
          // `workspace:` is what makes a dependency a workspace dependency, whatever its
          // name — not every package in this workspace is `@sidekick/`-scoped. Filtering
          // entry-by-entry rather than merging the fields first also means a package
          // declared `workspace:*` in one field and a registry range in another still
          // counts; a merge would let field order decide.
          .filter(([, range]) => range.startsWith('workspace:'))
          .map(([name]) => name)
      ),
    ].sort()

    // A new workspace dependency added without a `src` alias would silently
    // reintroduce dist-backed testing, so require it to be covered above.
    expect(Object.keys(casesByPackage).sort()).toEqual(declared)
  })

  // The check above is only as wide as DEPENDENCY_FIELDS. Should npm or pnpm grow
  // another dependency field — or should someone add `bundleDependencies` here —
  // failing loudly beats silently not looking at it, which is how this guard came
  // to read `dependencies` and `devDependencies` alone in the first place.
  it('knows about every dependency field the manifest declares', () => {
    const unrecognised = Object.keys(readManifest())
      .filter((field) => field.toLowerCase().endsWith('dependencies'))
      .filter((field) => !(DEPENDENCY_FIELDS as readonly string[]).includes(field))

    expect(unrecognised).toEqual([])
  })
})
