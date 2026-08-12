/**
 * Process Memory of Provider-Reported Account State
 *
 * Provider objects are built per LLM call — `ProviderFactory.create()` runs once
 * per handler invocation — so anything a provider remembers on `this` dies with
 * the call. Two needs outlive it:
 *
 * 1. **Throttling.** A key's expiry is worth re-reading on a successful call,
 *    but not on every one; unthrottled it would double the request count.
 * 2. **Recall.** A lapsed key may no longer authenticate to the account
 *    endpoint either — OpenRouter returns the same 401 there as on a completion
 *    — so at the moment of failure, the last reading taken while the key still
 *    worked may be the only provider-reported expiry available. It is reported
 *    as remembered, never as live.
 *
 * A failed lookup still counts as an attempt, so an outage cannot turn every
 * subsequent call into another lookup, and it never displaces the last good
 * reading.
 *
 * Credentials are held only as a SHA-256 fingerprint: nothing stored here can
 * be read back into a key, and nothing stored here is ever logged.
 */

import { createHash } from 'node:crypto'
import type { AccountLimitState } from './errors'

/** How long a reading stands before another lookup is worth making. */
export const DEFAULT_REFRESH_INTERVAL_MS = 6 * 60 * 60 * 1000

export interface RememberedAccountState {
  state: AccountLimitState
  observedAt: number
}

function fingerprint(apiKey: string): string {
  return createHash('sha256').update(apiKey).digest('hex')
}

export class AccountStateMemory {
  /** Fingerprint to the instant a lookup was last attempted, successful or not. */
  private readonly attempts = new Map<string, number>()
  /** Fingerprint to the last reading that actually came back. */
  private readonly readings = new Map<string, RememberedAccountState>()

  constructor(private readonly refreshIntervalMs: number = DEFAULT_REFRESH_INTERVAL_MS) {}

  /** Whether enough time has passed since the last attempt to make another worthwhile. */
  isRefreshDue(apiKey: string, now: number = Date.now()): boolean {
    const lastAttemptAt = this.attempts.get(fingerprint(apiKey))
    return lastAttemptAt === undefined || now - lastAttemptAt >= this.refreshIntervalMs
  }

  /**
   * Record that a lookup was made. Call this before awaiting it, so two calls
   * landing in the same tick cannot both decide a refresh is due.
   */
  markAttempt(apiKey: string, now: number = Date.now()): void {
    this.attempts.set(fingerprint(apiKey), now)
  }

  /** Record a reading the provider actually returned. */
  record(apiKey: string, state: AccountLimitState, now: number = Date.now()): void {
    const id = fingerprint(apiKey)
    this.attempts.set(id, now)
    this.readings.set(id, { state, observedAt: now })
  }

  /** The last reading for this credential, or null if none ever came back. */
  recall(apiKey: string): RememberedAccountState | null {
    return this.readings.get(fingerprint(apiKey)) ?? null
  }

  /** Drops everything. Tests call this so one file's readings cannot leak into another's. */
  clear(): void {
    this.attempts.clear()
    this.readings.clear()
  }
}

/** Shared by every provider in the process. */
export const accountStateMemory = new AccountStateMemory()
