/**
 * Standardized Error Types for LLM Providers
 *
 * Provides consistent error handling across all provider implementations.
 * All errors include provider context and retryability hints.
 *
 * Every class keeps the upstream provider's own words on the instance
 * (`providerMessage`) and appends them to a stable, human-readable prefix.
 * A class that replaces the upstream detail with a fixed string makes the
 * failure undiagnosable from logs alone.
 */

/**
 * Account spend/limit state as reported by a provider's account API.
 *
 * `limitResetCadence` is a cadence word (e.g. 'weekly'), never a timestamp:
 * providers expose no next-reset date, so none is derived.
 */
export interface AccountLimitState {
  /** Spend cap on the key, or null when the key is uncapped. */
  limit: number | null
  /** Spend remaining under the cap, or null when not reported. */
  limitRemaining: number | null
  /** Cadence the cap resets on, verbatim from the provider. Not a date. */
  limitResetCadence: string | null
  usage: number | null
  usageDaily: number | null
  usageWeekly: number | null
  usageMonthly: number | null
  /** ISO timestamp at which the key itself expires, when reported. */
  expiresAt: string | null
  isFreeTier: boolean | null
}

/**
 * Key-shaped tokens are redacted before an upstream message is kept, because
 * some providers echo the offending credential back in the error body.
 */
const SECRET_TOKEN = /\b((?:sk|pk|api)[-_][A-Za-z0-9]{2,8})[-_]?[A-Za-z0-9_-]{16,}/g

function redactSecrets(text: string | undefined): string | undefined {
  return text?.replace(SECRET_TOKEN, '$1-[REDACTED]')
}

/** Appends upstream detail to a stable prefix, keeping the prefix alone when there is none. */
function withDetail(prefix: string, detail: string | undefined): string {
  return detail ? `${prefix}: ${detail}` : prefix
}

/** Resolves the upstream detail for a subclass, preferring an explicit message over the cause. */
function upstreamDetail(providerMessage: string | undefined, cause: Error | undefined): string | undefined {
  const raw = providerMessage ?? cause?.message
  return raw ? redactSecrets(raw) : undefined
}

export class ProviderError extends Error {
  public readonly provider: string
  public readonly retryable: boolean
  public readonly cause?: Error
  /** The upstream provider's own description of the failure, when it gave one. */
  public readonly providerMessage?: string

  constructor(message: string, provider: string, retryable: boolean, cause?: Error, providerMessage?: string) {
    super(message)
    this.name = 'ProviderError'
    this.provider = provider
    this.retryable = retryable
    this.cause = cause
    this.providerMessage = upstreamDetail(providerMessage, cause)
    Object.setPrototypeOf(this, ProviderError.prototype)
  }
}

export class RateLimitError extends ProviderError {
  public readonly retryAfter?: number

  constructor(provider: string, retryAfter?: number, cause?: Error, providerMessage?: string) {
    const detail = upstreamDetail(providerMessage, cause)
    super(withDetail('Rate limit exceeded', detail), provider, true, cause, detail)
    this.name = 'RateLimitError'
    this.retryAfter = retryAfter
    Object.setPrototypeOf(this, RateLimitError.prototype)
  }
}

export class AuthError extends ProviderError {
  constructor(provider: string, cause?: Error, providerMessage?: string) {
    const detail = upstreamDetail(providerMessage, cause)
    super(withDetail('Authentication failed', detail), provider, false, cause, detail)
    this.name = 'AuthError'
    Object.setPrototypeOf(this, AuthError.prototype)
  }
}

/**
 * An exhausted spend cap or an out-of-credit account.
 *
 * Distinct from AuthError because the credentials are valid, and non-retryable
 * because no amount of retrying refills an account.
 */
export class QuotaError extends ProviderError {
  /** HTTP status that carried the failure (402, 403 or 429). */
  public readonly status?: number
  /** Account limit state, when the account API could be reached. */
  public readonly accountState?: AccountLimitState

  constructor(
    provider: string,
    providerMessage?: string,
    status?: number,
    cause?: Error,
    accountState?: AccountLimitState
  ) {
    const detail = upstreamDetail(providerMessage, cause)
    const prefix = status === undefined ? 'Account quota exceeded' : `Account quota exceeded (HTTP ${status})`
    super(withDetail(prefix, detail), provider, false, cause, detail)
    this.name = 'QuotaError'
    this.status = status
    this.accountState = accountState
    Object.setPrototypeOf(this, QuotaError.prototype)
  }

  /** Returns a copy carrying the account state, leaving the original untouched. */
  withAccountState(accountState: AccountLimitState): QuotaError {
    return new QuotaError(this.provider, this.providerMessage, this.status, this.cause, accountState)
  }
}

export class TimeoutError extends ProviderError {
  constructor(provider: string, cause?: Error, providerMessage?: string) {
    const detail = upstreamDetail(providerMessage, cause)
    super(withDetail('Request timeout', detail), provider, true, cause, detail)
    this.name = 'TimeoutError'
    Object.setPrototypeOf(this, TimeoutError.prototype)
  }
}

export class MalformedResponseError extends ProviderError {
  readonly code?: string

  constructor(provider: string, code?: string, providerMessage?: string, cause?: Error) {
    const detail = redactSecrets(providerMessage)
    super(
      `Malformed response from ${provider}: ${code ?? 'unknown'} - ${detail ?? 'no message'}`,
      provider,
      false,
      cause,
      detail
    )
    this.name = 'MalformedResponseError'
    this.code = code
    Object.setPrototypeOf(this, MalformedResponseError.prototype)
  }
}
