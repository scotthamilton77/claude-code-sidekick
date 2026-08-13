/**
 * Account State Memory Tests
 *
 * Providers are built per LLM call, so this is the only thing that survives one.
 * It has to throttle honestly, hold on to the last good reading through an
 * outage, and never retain anything that could be read back into a credential.
 */

import { describe, it, expect, beforeEach } from 'vitest'
import { AccountStateMemory, DEFAULT_REFRESH_INTERVAL_MS } from '../account-state-memory'
import type { AccountLimitState } from '../errors'

const KEY = 'sk-or-v1-supersecretvalue0123456789abcdef'
const OTHER_KEY = 'sk-or-v1-adifferentkey9876543210fedcba'
const T0 = Date.parse('2026-08-12T00:00:00.000Z')

const STATE: AccountLimitState = {
  limit: 100,
  limitRemaining: 54.68,
  limitResetCadence: 'weekly',
  usage: 259.89,
  usageDaily: 0.003,
  usageWeekly: 45.31,
  usageMonthly: 200.03,
  expiresAt: '2026-08-15T05:20:12.204Z',
  isFreeTier: false,
}

let memory: AccountStateMemory

beforeEach(() => {
  memory = new AccountStateMemory(DEFAULT_REFRESH_INTERVAL_MS)
})

describe('refresh throttling', () => {
  it('is due for a credential it has never seen', () => {
    expect(memory.isRefreshDue(KEY, T0)).toBe(true)
  })

  it('is not due again until the interval has elapsed', () => {
    memory.record(KEY, STATE, T0)

    expect(memory.isRefreshDue(KEY, T0 + DEFAULT_REFRESH_INTERVAL_MS - 1)).toBe(false)
    expect(memory.isRefreshDue(KEY, T0 + DEFAULT_REFRESH_INTERVAL_MS)).toBe(true)
  })

  it('counts a failed lookup as an attempt, so an outage cannot retry on every call', () => {
    memory.markAttempt(KEY, T0)

    expect(memory.isRefreshDue(KEY, T0 + 1000)).toBe(false)
  })

  it('throttles each credential independently', () => {
    memory.record(KEY, STATE, T0)

    expect(memory.isRefreshDue(KEY, T0)).toBe(false)
    expect(memory.isRefreshDue(OTHER_KEY, T0)).toBe(true)
  })
})

describe('recall', () => {
  it('has nothing to recall before a reading comes back', () => {
    expect(memory.recall(KEY)).toBeNull()
  })

  it('returns the last reading with the instant it was taken', () => {
    memory.record(KEY, STATE, T0)

    expect(memory.recall(KEY)).toEqual({ state: STATE, observedAt: T0 })
  })

  it('keeps the last good reading when a later lookup fails', () => {
    // This is the whole point: a lapsed key stops authenticating to the account
    // endpoint too, and the reading taken while it still worked is then the only
    // provider-reported expiry left.
    memory.record(KEY, STATE, T0)
    memory.markAttempt(KEY, T0 + DEFAULT_REFRESH_INTERVAL_MS)

    expect(memory.recall(KEY)?.state).toEqual(STATE)
  })

  it("never returns one credential's reading for another", () => {
    memory.record(KEY, STATE, T0)

    expect(memory.recall(OTHER_KEY)).toBeNull()
  })

  it('forgets everything on clear', () => {
    memory.record(KEY, STATE, T0)
    memory.clear()

    expect(memory.recall(KEY)).toBeNull()
    expect(memory.isRefreshDue(KEY, T0)).toBe(true)
  })
})

describe('credential retention', () => {
  it('retains no form of the key that could be read back', () => {
    memory.record(KEY, STATE, T0)

    // Serialising the whole store must not surface the credential, in whole or
    // in any prefix long enough to be recognisable.
    const dumped = JSON.stringify(memory, (_k, v: unknown) =>
      v instanceof Map ? Object.fromEntries(v as Map<string, unknown>) : v
    )
    expect(dumped).not.toContain('supersecretvalue')
    expect(dumped).not.toContain(KEY)
  })
})
