import { readdirSync, statSync } from 'fs'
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
  injectedVersion: string | undefined = typeof __SIDEKICK_VERSION__ !== 'undefined' ? __SIDEKICK_VERSION__ : undefined,
  devFingerprint: () => string = computeDevFingerprint
): string {
  return injectedVersion !== undefined ? injectedVersion : DEV_PREFIX + devFingerprint()
}

/**
 * Fingerprint the development build output via tsconfig.tsbuildinfo mtimes.
 * Anchors the repo root at the same `../../..`-from-dist location the existing
 * handshake code uses. Only reached when unbundled (no injected version).
 */
export function computeDevFingerprint(): string {
  const repoRoot = path.resolve(__dirname, '../../..')
  return fingerprintBuildInfoFiles(discoverTsBuildInfoFiles(repoRoot))
}

/** List existing `tsconfig.tsbuildinfo` files under `<repoRoot>/packages`. Never throws. */
export function discoverTsBuildInfoFiles(repoRoot: string): string[] {
  const packagesDir = path.join(repoRoot, 'packages')
  let entries: string[]
  try {
    entries = readdirSync(packagesDir)
  } catch {
    return []
  }
  const files: string[] = []
  for (const entry of entries) {
    const tsBuildInfo = path.join(packagesDir, entry, 'tsconfig.tsbuildinfo')
    try {
      if (statSync(tsBuildInfo).isFile()) files.push(tsBuildInfo)
    } catch {
      // package has no tsbuildinfo — skip
    }
  }
  return files
}

/**
 * Max mtime (ms) across the given tsbuildinfo files, as a compact base-36 string.
 * Returns the 'nodist' sentinel when no files are found, and NEVER throws: a
 * thrown fingerprint would make checkVersion() treat every hook as a mismatch
 * and restart-loop the daemon.
 */
export function fingerprintBuildInfoFiles(files: string[]): string {
  let maxMtimeMs = 0
  let anyFound = false
  for (const file of files) {
    try {
      maxMtimeMs = Math.max(maxMtimeMs, statSync(file).mtimeMs)
      anyFound = true
    } catch {
      // unreadable file — ignore
    }
  }
  return !anyFound ? NO_DIST_SENTINEL : Math.floor(maxMtimeMs).toString(36)
}
