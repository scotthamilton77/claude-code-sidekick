import { describe, it, expect } from 'vitest'
import { shouldRunStartupCleanup } from '../daemon-helpers.js'

describe('shouldRunStartupCleanup', () => {
  const intervalMs = 4 * 60 * 60 * 1000
  const now = 1_000_000_000

  it('runs when lastCleanupAt is undefined', () => {
    expect(shouldRunStartupCleanup(undefined, intervalMs, now)).toBe(true)
  })

  it('skips when last cleanup is within the interval', () => {
    expect(shouldRunStartupCleanup(now - intervalMs / 2, intervalMs, now)).toBe(false)
  })

  it('runs when last cleanup is older than the interval', () => {
    expect(shouldRunStartupCleanup(now - intervalMs * 2, intervalMs, now)).toBe(true)
  })
})
