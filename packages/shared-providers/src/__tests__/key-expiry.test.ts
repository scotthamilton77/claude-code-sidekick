/**
 * Key Expiry Assessment Tests
 *
 * The one thing this must never do is put a date in front of a reader that the
 * provider did not report. Every case below is either a date the provider gave
 * verbatim, or no date at all.
 */

import { describe, it, expect } from 'vitest'
import { describeKeyExpiry, DEFAULT_EXPIRY_WARNING_DAYS, EXPIRY_REMEDY, type KeyExpiryStatus } from '../key-expiry'
import type { AccountLimitState } from '../errors'

const MS_PER_DAY = 86_400_000

/** 2026-08-12T22:00:00Z, the day the live responses in these suites were captured. */
const NOW = Date.parse('2026-08-12T22:00:00.000Z')

function stateWith(expiresAt: string | null): AccountLimitState {
  return {
    limit: 100,
    limitRemaining: 54.68,
    limitResetCadence: 'weekly',
    usage: 259.89,
    usageDaily: 0.003,
    usageWeekly: 45.31,
    usageMonthly: 200.03,
    expiresAt,
    isFreeTier: false,
  }
}

describe('describeKeyExpiry', () => {
  it('reports the live expiry verbatim and counts the days to it', () => {
    // The owner's real key, as GET /api/v1/key reported it on 2026-08-12.
    const expiry = describeKeyExpiry(stateWith('2026-08-15T05:20:12.204Z'), DEFAULT_EXPIRY_WARNING_DAYS, NOW)

    expect(expiry.status).toBe('expiring-soon')
    expect(expiry.expiresAt).toBe('2026-08-15T05:20:12.204Z')
    expect(expiry.daysRemaining).toBeCloseTo(2.31, 2)
  })

  it('calls a passed expiry expired and reports the days as negative', () => {
    const expiry = describeKeyExpiry(stateWith('2026-08-10T05:20:12.204Z'), DEFAULT_EXPIRY_WARNING_DAYS, NOW)

    expect(expiry.status).toBe('expired')
    expect(expiry.expiresAt).toBe('2026-08-10T05:20:12.204Z')
    expect(expiry.daysRemaining).toBeLessThan(0)
  })

  it('leaves an expiry beyond the warning window alone', () => {
    const expiry = describeKeyExpiry(stateWith('2027-01-01T00:00:00.000Z'), DEFAULT_EXPIRY_WARNING_DAYS, NOW)

    expect(expiry.status).toBe('active')
    expect(expiry.expiresAt).toBe('2027-01-01T00:00:00.000Z')
  })

  it('treats the instant of expiry as already expired, not as one second of grace', () => {
    const expiry = describeKeyExpiry(stateWith(new Date(NOW).toISOString()), DEFAULT_EXPIRY_WARNING_DAYS, NOW)

    expect(expiry.status).toBe('expired')
  })

  it('honours the configured window rather than a fixed one', () => {
    const in10Days = new Date(NOW + 10 * MS_PER_DAY).toISOString()

    expect(describeKeyExpiry(stateWith(in10Days), 7, NOW).status).toBe('active')
    expect(describeKeyExpiry(stateWith(in10Days), 14, NOW).status).toBe('expiring-soon')
  })

  it('distinguishes a key with no expiry from a key whose state could not be read', () => {
    // A key the provider says never expires rules expiry out as a cause; an
    // unreadable state rules nothing out. Collapsing them would be a lie.
    expect(describeKeyExpiry(stateWith(null), DEFAULT_EXPIRY_WARNING_DAYS, NOW).status).toBe('never')
    expect(describeKeyExpiry(null, DEFAULT_EXPIRY_WARNING_DAYS, NOW).status).toBe('unknown')
  })

  it('never reports a date it could not interpret, and never guesses one', () => {
    // Repeating an uninterpretable provider string into a log is how credential
    // material leaks; an unparseable value is treated as no reading at all.
    const expiry = describeKeyExpiry(stateWith('sk-or-v1-0123456789abcdef0123456789abcdef'), 7, NOW)

    expect(expiry.status).toBe('unknown')
    expect(expiry.expiresAt).toBeNull()
    expect(expiry.daysRemaining).toBeNull()
    expect(JSON.stringify(expiry)).not.toContain('0123456789abcdef')
  })

  it('rejects key-shaped text that Date.parse would happily accept as a date', () => {
    // Date.parse's fallback parser turns these into real numbers, so the shape
    // check, not the parse, is what keeps them out of a log.
    expect(Number.isNaN(Date.parse('sk-2026'))).toBe(false)

    for (const bogus of ['sk-2026', 'pk-01-01', 'api-2026-08']) {
      const expiry = describeKeyExpiry(stateWith(bogus), 7, NOW)
      expect(expiry.status).toBe('unknown')
      expect(expiry.expiresAt).toBeNull()
    }
  })

  it('rejects a well-shaped timestamp that names no real instant', () => {
    expect(describeKeyExpiry(stateWith('2026-13-45T00:00:00Z'), 7, NOW).status).toBe('unknown')
  })

  it('reports no date whenever it reports no expiry it can stand behind', () => {
    for (const state of [null, undefined, stateWith(null), stateWith('not a date')]) {
      const expiry = describeKeyExpiry(state, 7, NOW)
      expect(expiry.expiresAt).toBeNull()
      expect(expiry.daysRemaining).toBeNull()
    }
  })

  it('states a remedy for every status, so a log never needs interpreting', () => {
    const statuses: KeyExpiryStatus[] = ['expired', 'expiring-soon', 'active', 'never', 'unknown']

    for (const status of statuses) {
      expect(EXPIRY_REMEDY[status]).toBeTruthy()
    }
    expect(EXPIRY_REMEDY.expired).toContain('issue a new key')
    expect(EXPIRY_REMEDY.never).toContain('wrong or revoked')
  })
})
