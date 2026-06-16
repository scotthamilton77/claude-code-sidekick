import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, mkdirSync, writeFileSync, utimesSync, rmSync } from 'fs'
import os from 'os'
import path from 'path'
import {
  fingerprintBuildInfoFiles,
  discoverTsBuildInfoFiles,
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

describe('fingerprintBuildInfoFiles', () => {
  it('returns the nodist sentinel when given an empty list', () => {
    expect(fingerprintBuildInfoFiles([])).toBe('nodist')
  })

  it('returns the nodist sentinel when the file does not exist', () => {
    expect(
      fingerprintBuildInfoFiles([path.join(tmp, 'missing', 'tsconfig.tsbuildinfo')])
    ).toBe('nodist')
  })

  it('returns a non-sentinel fingerprint when a file exists', () => {
    const file = writeFileAt(tmp, 'tsconfig.tsbuildinfo', 1_000_000)
    expect(fingerprintBuildInfoFiles([file])).not.toBe('nodist')
  })

  it('changes when a file mtime advances (rebuild detected)', () => {
    const file = writeFileAt(tmp, 'tsconfig.tsbuildinfo', 1_000_000)
    const before = fingerprintBuildInfoFiles([file])
    utimesSync(file, 2_000_000, 2_000_000)
    expect(fingerprintBuildInfoFiles([file])).not.toBe(before)
  })

  it('is stable across repeated reads of unchanged files', () => {
    const file = writeFileAt(tmp, 'tsconfig.tsbuildinfo', 1_000_000)
    expect(fingerprintBuildInfoFiles([file])).toBe(fingerprintBuildInfoFiles([file]))
  })

  it('reflects the maximum mtime across multiple files', () => {
    const fileA = writeFileAt(path.join(tmp, 'a'), 'tsconfig.tsbuildinfo', 1_000_000)
    const fileB = writeFileAt(path.join(tmp, 'b'), 'tsconfig.tsbuildinfo', 1_000_000)
    const before = fingerprintBuildInfoFiles([fileA, fileB])
    utimesSync(fileB, 3_000_000, 3_000_000)
    expect(fingerprintBuildInfoFiles([fileA, fileB])).not.toBe(before)
  })

  it('never throws on an unreadable path', () => {
    expect(() =>
      fingerprintBuildInfoFiles([path.join(tmp, 'nope', 'tsconfig.tsbuildinfo')])
    ).not.toThrow()
  })
})

describe('discoverTsBuildInfoFiles', () => {
  it('returns each packages/*/tsconfig.tsbuildinfo that exists', () => {
    writeFileAt(path.join(tmp, 'packages', 'core'), 'tsconfig.tsbuildinfo', 1_000_000)
    mkdirSync(path.join(tmp, 'packages', 'no-ts'), { recursive: true })
    const files = discoverTsBuildInfoFiles(tmp)
    expect(files).toContain(path.join(tmp, 'packages', 'core', 'tsconfig.tsbuildinfo'))
    expect(files).not.toContain(
      path.join(tmp, 'packages', 'no-ts', 'tsconfig.tsbuildinfo')
    )
  })

  it('returns an empty array when there is no packages directory', () => {
    expect(discoverTsBuildInfoFiles(path.join(tmp, 'does-not-exist'))).toEqual([])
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
  // Exercises the real __dirname anchor -> discoverTsBuildInfoFiles -> fingerprintBuildInfoFiles
  // wiring against the live repo. Asserts the contract (a stable, non-empty string)
  // rather than a specific value.
  it('returns a stable, non-empty string across consecutive calls', () => {
    const first = computeDevFingerprint()
    const second = computeDevFingerprint()
    expect(typeof first).toBe('string')
    expect(first.length).toBeGreaterThan(0)
    expect(second).toBe(first)
  })
})
