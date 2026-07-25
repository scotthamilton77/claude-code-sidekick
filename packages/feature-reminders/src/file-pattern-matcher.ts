/**
 * Glob matching for file paths, with `!` exclusion support.
 *
 * Used for every file-path glob list in this feature (`source_code_patterns`
 * and each verification tool's `clearing_patterns`).
 *
 * Why this exists: `picomatch.isMatch(path, patterns[])` is pure OR — it has no
 * notion of exclusion. A `!`-prefixed entry in that array does not subtract; it
 * adds an *inverted* branch that matches nearly every other path, so a list of
 * "all YAML, but not under assets" would also match `src/app.ts`. That makes
 * the natural way to write an exclusion silently wrong.
 *
 * This helper gives the list the semantics users expect from .gitignore /
 * micromatch / eslint ignore lists: a path is a match when at least one
 * positive pattern matches it AND no exclusion pattern matches it. Order is
 * irrelevant — exclusions always win.
 */

import picomatch from 'picomatch'

/** A glob list split into its positive patterns and its `!` exclusions. */
interface SplitPatterns {
  include: string[]
  exclude: string[]
}

function splitPatterns(patterns: readonly string[]): SplitPatterns {
  const include: string[] = []
  const exclude: string[] = []

  for (const pattern of patterns) {
    if (pattern.startsWith('!')) {
      const body = pattern.slice(1)
      // A bare '!' carries no glob — ignore it rather than excluding everything
      if (body) exclude.push(body)
    } else {
      include.push(pattern)
    }
  }

  return { include, exclude }
}

/**
 * Test a file path against a glob list that may contain `!` exclusions.
 *
 * Works with both absolute and repo-relative paths: the default patterns are
 * `**`-prefixed, which matches either form.
 *
 * @param filePath - Path to test (absolute or relative)
 * @param patterns - Glob list; entries prefixed with `!` exclude
 * @returns true when a positive pattern matches and no exclusion does
 */
export function matchesFilePatterns(filePath: string, patterns: readonly string[]): boolean {
  if (!filePath || patterns.length === 0) return false

  const { include, exclude } = splitPatterns(patterns)

  // Exclusion-only lists match nothing — there is no baseline to subtract from
  if (include.length === 0) return false
  if (!picomatch.isMatch(filePath, include)) return false

  return exclude.length === 0 || !picomatch.isMatch(filePath, exclude)
}
