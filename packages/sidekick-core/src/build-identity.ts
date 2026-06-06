import { readdirSync, statSync, type Dirent } from 'fs'
import path from 'path'

/**
 * Version string injected at build time by esbuild's `--define`
 * (packages/sidekick-dist/scripts/bundle.mjs). Undefined when running unbundled
 * (development and tests) — which is exactly how we distinguish prod from dev.
 */
declare const __SIDEKICK_VERSION__: string | undefined

const DEV_PREFIX = 'dev:'
const NO_DIST_SENTINEL = 'nodist'

/** List existing `dist` directories under `<repoRoot>/packages`. Never throws. */
export function discoverDistDirs(repoRoot: string): string[] {
  const packagesDir = path.join(repoRoot, 'packages')
  let entries: string[]
  try {
    entries = readdirSync(packagesDir)
  } catch {
    return []
  }
  const dirs: string[] = []
  for (const entry of entries) {
    const distDir = path.join(packagesDir, entry, 'dist')
    try {
      if (statSync(distDir).isDirectory()) dirs.push(distDir)
    } catch {
      // package has no dist — skip
    }
  }
  return dirs
}

/**
 * Max mtime (ms) across every file under the given dist directories, as a
 * compact base-36 string. Returns the `'nodist'` sentinel when no files are
 * found, and NEVER throws: a thrown fingerprint would make checkVersion() treat
 * every hook as a mismatch and restart-loop the daemon.
 */
export function fingerprintDistDirs(distDirs: string[]): string {
  let maxMtimeMs = 0
  for (const dir of distDirs) {
    maxMtimeMs = Math.max(maxMtimeMs, maxMtimeInDir(dir))
  }
  return maxMtimeMs === 0 ? NO_DIST_SENTINEL : Math.floor(maxMtimeMs).toString(36)
}

function maxMtimeInDir(dir: string): number {
  let max = 0
  let entries: Dirent[]
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch {
    return 0 // missing/unreadable dir
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name)
    try {
      if (entry.isDirectory()) {
        max = Math.max(max, maxMtimeInDir(full))
      } else if (entry.isFile()) {
        max = Math.max(max, statSync(full).mtimeMs)
      }
    } catch {
      // unreadable entry — ignore
    }
  }
  return max
}
