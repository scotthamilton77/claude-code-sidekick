import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, mkdirSync, writeFileSync, utimesSync, rmSync } from 'fs'
import os from 'os'
import path from 'path'
import {
  fingerprintDistDirs,
  discoverDistDirs,
  computeBuildIdentity,
  computeDevFingerprint,
} from '../build-identity.js'

let tmp: string
beforeEach(() => {
  tmp = mkdtempSync(path.join(os.tmpdir(), 'build-identity-'))
})
afterEach(() => {
  rmSync(tmp, { recursive: true, force: true })
})

/** Create a file with a deterministic mtime (seconds since epoch). */
function writeFileAt(dir: string, name: string, mtimeSec: number): string {
  mkdirSync(dir, { recursive: true })
  const file = path.join(dir, name)
  writeFileSync(file, '// generated\n')
  utimesSync(file, mtimeSec, mtimeSec)
  return file
}

describe('fingerprintDistDirs', () => {
  it('returns the nodist sentinel when no files exist', () => {
    expect(fingerprintDistDirs([path.join(tmp, 'missing')])).toBe('nodist')
  })

  it('returns a non-sentinel fingerprint when dist files exist', () => {
    const dist = path.join(tmp, 'pkg', 'dist')
    writeFileAt(dist, 'index.js', 1_000_000)
    expect(fingerprintDistDirs([dist])).not.toBe('nodist')
  })

  it('changes when a file mtime advances (rebuild detected)', () => {
    const dist = path.join(tmp, 'pkg', 'dist')
    const file = writeFileAt(dist, 'index.js', 1_000_000)
    const before = fingerprintDistDirs([dist])
    utimesSync(file, 2_000_000, 2_000_000)
    expect(fingerprintDistDirs([dist])).not.toBe(before)
  })

  it('is stable across repeated reads of unchanged files (no restart thrash)', () => {
    const dist = path.join(tmp, 'pkg', 'dist')
    writeFileAt(dist, 'index.js', 1_000_000)
    expect(fingerprintDistDirs([dist])).toBe(fingerprintDistDirs([dist]))
  })

  it('reflects a change in any one of several dist directories', () => {
    const distA = path.join(tmp, 'a', 'dist')
    const distB = path.join(tmp, 'b', 'dist')
    writeFileAt(distA, 'index.js', 1_000_000)
    const fileB = writeFileAt(distB, 'index.js', 1_000_000)
    const before = fingerprintDistDirs([distA, distB])
    utimesSync(fileB, 3_000_000, 3_000_000)
    expect(fingerprintDistDirs([distA, distB])).not.toBe(before)
  })

  it('never throws on an unreadable directory', () => {
    expect(() => fingerprintDistDirs([path.join(tmp, 'nope')])).not.toThrow()
  })

  it('detects a change in a nested subdirectory', () => {
    const dist = path.join(tmp, 'pkg', 'dist')
    const nested = writeFileAt(path.join(dist, 'sub'), 'helper.js', 1_000_000)
    const before = fingerprintDistDirs([dist])
    utimesSync(nested, 4_000_000, 4_000_000)
    expect(fingerprintDistDirs([dist])).not.toBe(before)
  })
})

describe('discoverDistDirs', () => {
  it('returns each packages/*/dist that exists and skips packages without dist', () => {
    mkdirSync(path.join(tmp, 'packages', 'core', 'dist'), { recursive: true })
    mkdirSync(path.join(tmp, 'packages', 'no-build'), { recursive: true })
    const dirs = discoverDistDirs(tmp)
    expect(dirs).toContain(path.join(tmp, 'packages', 'core', 'dist'))
    expect(dirs).not.toContain(path.join(tmp, 'packages', 'no-build', 'dist'))
  })

  it('returns an empty array when there is no packages directory', () => {
    expect(discoverDistDirs(path.join(tmp, 'does-not-exist'))).toEqual([])
  })
})

describe('computeBuildIdentity', () => {
  it('returns the injected version verbatim (prod path, no dev prefix)', () => {
    expect(computeBuildIdentity('0.1.25', () => 'IGNORED')).toBe('0.1.25')
  })

  it('falls back to dev: + fingerprint when no version is injected', () => {
    expect(computeBuildIdentity(undefined, () => 'abc123')).toBe('dev:abc123')
  })
})

describe('computeDevFingerprint', () => {
  // Exercises the real __dirname anchor -> discoverDistDirs -> fingerprintDistDirs
  // wiring against the live repo. Asserts the contract (a stable, non-empty
  // string) rather than a specific value, so it is robust whether dist exists
  // (a base36 mtime) or not (the 'nodist' sentinel).
  it('returns a stable, non-empty string across consecutive calls', () => {
    const first = computeDevFingerprint()
    const second = computeDevFingerprint()
    expect(typeof first).toBe('string')
    expect(first.length).toBeGreaterThan(0)
    expect(second).toBe(first)
  })
})
