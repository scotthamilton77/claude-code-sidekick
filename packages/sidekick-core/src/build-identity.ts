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

/**
 * The identity both sides of the handshake compare. In a published bundle this
 * is the real released version; in development it is a fingerprint of the
 * on-disk build output, so a rebuild is detected even though the version string
 * never changes.
 *
 * Parameters are injectable for testing; defaults read the injected constant and
 * the real fingerprint.
 */
export function computeBuildIdentity(
  injectedVersion: string | undefined = typeof __SIDEKICK_VERSION__ !== 'undefined'
    ? __SIDEKICK_VERSION__
    : undefined,
  devFingerprint: () => string = computeDevFingerprint
): string {
  return injectedVersion !== undefined ? injectedVersion : DEV_PREFIX + devFingerprint()
}

/**
 * Fingerprint the development build output. Anchors the repo root at the same
 * `../../..`-from-dist location the existing handshake code uses, then walks
 * every package's `dist` under `packages`. Only reached when unbundled
 * (no injected version). NOTE: avoid writing the glob with a slash-star-slash
 * sequence in this block comment — it would close the comment early.
 */
export function computeDevFingerprint(): string {
  const repoRoot = path.resolve(__dirname, '../../..')
  return fingerprintDistDirs(discoverDistDirs(repoRoot))
}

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
