/**
 * OpenRouter Account State Lookup
 *
 * Reads the key's spend cap and usage from `GET /api/v1/key` so a quota failure
 * can be logged with the account state that caused it.
 *
 * This runs on a path that is already failing, so it never throws and never
 * blocks indefinitely: any error, non-2xx or unusable payload yields `null`.
 * It does cost the caller wall-clock time — up to `timeoutMs` (2s by default)
 * before the abort fires — so the failure it is explaining is delayed by that
 * much at most. The caller reports the unenriched failure.
 *
 * `limit_reset` is a cadence word ('weekly', 'monthly', ...) or null — the API
 * exposes no next-reset timestamp, and quota responses carry no `X-RateLimit-*`
 * headers, so no reset date is derivable and none is invented.
 * Verified against the live API and the published docs on 2026-08-12.
 *
 * @see https://openrouter.ai/docs/api-reference/limits
 */

import type { Logger } from '@sidekick/types'
import type { AccountLimitState } from './errors'

const DEFAULT_ENDPOINT = 'https://openrouter.ai/api/v1/key'
const DEFAULT_TIMEOUT_MS = 2000

export interface AccountStateLookupOptions {
  /** Provider baseURL, e.g. 'https://openrouter.ai/api/v1'. The endpoint is derived from it. */
  baseURL?: string
  /** Upper bound on the lookup. Defaults to 2000ms. */
  timeoutMs?: number
  logger?: Logger
}

function asNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

function asString(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null
}

function asBoolean(value: unknown): boolean | null {
  return typeof value === 'boolean' ? value : null
}

function endpointFor(baseURL: string | undefined): string {
  if (!baseURL) return DEFAULT_ENDPOINT
  return `${baseURL.replace(/\/+$/, '')}/key`
}

/**
 * Fetch the key's limit and usage state. Returns null if it cannot be
 * determined for any reason — never throws, never hangs.
 */
export async function fetchOpenRouterAccountState(
  apiKey: string,
  options: AccountStateLookupOptions = {}
): Promise<AccountLimitState | null> {
  const { baseURL, timeoutMs = DEFAULT_TIMEOUT_MS, logger } = options
  const endpoint = endpointFor(baseURL)

  try {
    const response = await fetch(endpoint, {
      headers: { Authorization: `Bearer ${apiKey}` },
      signal: AbortSignal.timeout(timeoutMs),
    })

    if (!response.ok) {
      logger?.warn('Account state lookup returned a non-success status', { endpoint, status: response.status })
      return null
    }

    const payload: unknown = await response.json()
    const data = (payload as { data?: unknown } | null)?.data
    if (!data || typeof data !== 'object') {
      logger?.warn('Account state lookup returned an unrecognized payload', { endpoint })
      return null
    }

    const fields = data as Record<string, unknown>
    return {
      limit: asNumber(fields.limit),
      limitRemaining: asNumber(fields.limit_remaining),
      limitResetCadence: asString(fields.limit_reset),
      usage: asNumber(fields.usage),
      usageDaily: asNumber(fields.usage_daily),
      usageWeekly: asNumber(fields.usage_weekly),
      usageMonthly: asNumber(fields.usage_monthly),
      expiresAt: asString(fields.expires_at),
      isFreeTier: asBoolean(fields.is_free_tier),
    }
  } catch (err) {
    const timedOut = err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError')
    logger?.warn('Account state lookup failed', {
      endpoint,
      timedOut,
      timeoutMs,
      error: err instanceof Error ? err.message : String(err),
    })
    return null
  }
}
