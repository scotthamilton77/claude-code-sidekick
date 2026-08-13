/**
 * API Key Expiry Assessment
 *
 * A key that has lapsed and a key that was never right both fail with HTTP 401
 * and, on OpenRouter, with the same body — verified against the live API on
 * 2026-08-12, where a well-formed but unknown key yields
 * `{"error":{"message":"User not found.","code":401}}` from both
 * `POST /chat/completions` and `GET /key`. The remedies differ: one means
 * correct the configured value, the other means issue a new key. Only the
 * provider's reported `expires_at` separates them, so that is the sole input.
 *
 * No date is ever derived here. `expiresAt` is the provider's own string passed
 * through unchanged, and it is surfaced only once it has matched the ISO-8601
 * shape and resolved to a real instant — a provider string we cannot interpret
 * is not a date, and echoing uninterpreted provider text into a log is how
 * credential material leaks. `daysRemaining` is arithmetic on that reported
 * instant, never a substitute for it.
 */

import type { AccountLimitState } from './errors'

/**
 * What the provider's reported expiry says about the key.
 *
 * `never` and `unknown` are deliberately distinct: a key the provider says has
 * no expiry rules expiry out as the cause of a rejection, while an unreadable
 * account state rules nothing out.
 */
export type KeyExpiryStatus =
  /** The reported expiry is in the past: the key has lapsed. Issue a new key. */
  | 'expired'
  /** The reported expiry falls inside the warning window. Renew before it bites. */
  | 'expiring-soon'
  /** The reported expiry is beyond the warning window. */
  | 'active'
  /** Account state was read and reported no expiry: this key does not expire. */
  | 'never'
  /** No usable account state, so nothing can be said either way. */
  | 'unknown'

export interface KeyExpiry {
  status: KeyExpiryStatus
  /** The provider's own `expires_at`, verbatim. Null unless one was reported and parsed. */
  expiresAt: string | null
  /**
   * Days from `now` to `expiresAt`, negative once past, to two decimals.
   * Derived from the reported instant; never reported in place of the date.
   */
  daysRemaining: number | null
}

/** How far ahead of a reported expiry to start warning. */
export const DEFAULT_EXPIRY_WARNING_DAYS = 7

const MS_PER_DAY = 86_400_000

/**
 * The provider reports an ISO-8601 instant, and only that shape is accepted.
 * `Date.parse` alone would not do: its fallback parser also accepts plenty that
 * is not a date, key-shaped strings among them (`Date.parse('sk-2026')` yields a
 * number), and this gate is what keeps uninterpreted provider text out of a log.
 */
const ISO_INSTANT = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?$/

// Frozen because they are returned by reference: a caller that mutated one
// would rewrite the answer every later call gets.
const NOTHING_KNOWN: KeyExpiry = Object.freeze({ status: 'unknown', expiresAt: null, daysRemaining: null })
const NO_EXPIRY: KeyExpiry = Object.freeze({ status: 'never', expiresAt: null, daysRemaining: null })

/** What a reader should do about each status, stated so the log does not have to be interpreted. */
export const EXPIRY_REMEDY: Record<KeyExpiryStatus, string> = {
  expired: 'the key lapsed at the reported expiry; issue a new key rather than correcting the configured value',
  'expiring-soon': 'the key is still valid but lapses at the reported expiry; issue a new key before then',
  active: 'the key has not lapsed, so a rejection points at a wrong, revoked or under-permissioned value',
  never: 'the provider reports no expiry for this key, so a rejection points at a wrong or revoked value',
  unknown: 'account state was unreadable, so a lapsed key and a wrong key cannot be told apart here',
}

/**
 * Classify a key's expiry from provider-reported account state.
 *
 * @param state Account state as the provider reported it, or null when it could not be read.
 * @param warnWithinDays Width of the `expiring-soon` window, in days.
 * @param now Instant to measure against, injectable so the boundaries are testable.
 */
export function describeKeyExpiry(
  state: AccountLimitState | null | undefined,
  warnWithinDays: number = DEFAULT_EXPIRY_WARNING_DAYS,
  now: number = Date.now()
): KeyExpiry {
  if (!state) return NOTHING_KNOWN

  const reported = state.expiresAt
  if (reported === null || reported === undefined) return NO_EXPIRY

  // An `expires_at` that is not a timestamp tells us nothing and must not be
  // repeated into a log; the account state was read, but its expiry is unusable.
  if (!ISO_INSTANT.test(reported)) return NOTHING_KNOWN
  const expiresAtMs = Date.parse(reported)
  // Shape alone does not make it real: '2026-13-45T00:00:00Z' passes the regex.
  if (Number.isNaN(expiresAtMs)) return NOTHING_KNOWN

  const msRemaining = expiresAtMs - now
  const daysRemaining = Math.round((msRemaining / MS_PER_DAY) * 100) / 100

  if (msRemaining <= 0) return { status: 'expired', expiresAt: reported, daysRemaining }
  if (msRemaining <= warnWithinDays * MS_PER_DAY) {
    return { status: 'expiring-soon', expiresAt: reported, daysRemaining }
  }
  return { status: 'active', expiresAt: reported, daysRemaining }
}
