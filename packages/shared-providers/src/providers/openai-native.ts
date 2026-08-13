/**
 * OpenAI Native Provider (supports OpenAI and OpenRouter)
 *
 * Uses the official OpenAI Node.js SDK for both OpenAI and OpenRouter.
 * OpenRouter support is achieved via custom baseURL configuration.
 * Relies on SDK's built-in retry mechanism for resilience.
 */

import OpenAI from 'openai'
import type { Logger, LLMRequest, LLMResponse } from '@sidekick/types'
import { AbstractProvider } from './base'
import {
  AuthError,
  KeyExpiredError,
  RateLimitError,
  TimeoutError,
  ProviderError,
  MalformedResponseError,
  QuotaError,
  type AccountLimitState,
} from '../errors'
import { fetchOpenRouterAccountState } from '../openrouter-account'
import { accountStateMemory } from '../account-state-memory'
import { describeKeyExpiry, DEFAULT_EXPIRY_WARNING_DAYS, EXPIRY_REMEDY } from '../key-expiry'

/**
 * Statuses that can carry an exhausted spend cap or an empty account.
 * 403 also covers insufficient permissions, guardrail blocks and moderation
 * flags, and 429 also covers ordinary rate limiting, so the body decides.
 * @see https://openrouter.ai/docs/api-reference/errors
 */
const QUOTA_CAPABLE_STATUSES = new Set([402, 403, 429])

/** Error codes/types that unambiguously denote an exhausted balance. */
const QUOTA_CODES = new Set([
  'insufficient_quota',
  'insufficient_credits',
  'quota_exceeded',
  'billing_hard_limit_reached',
])

/** Phrases that denote an exhausted balance whatever status carried them. */
const BALANCE_PHRASES = [
  /insufficient (?:credits?|quota|funds|balance)/i,
  /exceeded your current quota/i,
  /out of credits?/i,
  /add (?:more )?credits/i,
  /billing/i,
]

/**
 * Additionally accepted on 403, where a bare "limit exceeded" is a spend cap.
 * Deliberately not applied to 429, where it would swallow ordinary rate limits.
 */
const SPEND_CAP_PHRASES = [/limit exceeded/i, /quota/i, /spend(?:ing)? (?:cap|limit)/i, /credit limit/i]

/**
 * Whether a failure is an exhausted spend cap or account balance rather than an
 * authorization or rate-limit failure. Never decided on status alone, except for
 * 402, which is Payment Required by definition.
 */
function isQuotaFailure(status: number, code: unknown, type: unknown, providerMessage: string | undefined): boolean {
  if (status === 402) return true

  if (typeof code === 'string' && QUOTA_CODES.has(code)) return true
  if (typeof type === 'string' && QUOTA_CODES.has(type)) return true

  const text = providerMessage ?? ''
  if (BALANCE_PHRASES.some((phrase) => phrase.test(text))) return true
  return status === 403 && SPEND_CAP_PHRASES.some((phrase) => phrase.test(text))
}

/**
 * The fields this provider reads off an SDK APIError. Declared here because the
 * SDK's own generic parameters resolve to `any` at an `instanceof` narrowing,
 * which would silently disable type checking on everything read from it.
 */
interface ApiErrorFields {
  status?: unknown
  code?: unknown
  type?: unknown
  /** The response body's `error` object, as lifted by `APIError.generate`. */
  error?: unknown
  headers?: unknown
  message: string
}

/** The provider's own words, preferring the response body over the SDK's status-prefixed message. */
function extractProviderMessage(error: ApiErrorFields): string | undefined {
  const body = error.error as { message?: unknown } | undefined
  if (body && typeof body.message === 'string' && body.message.length > 0) {
    return body.message
  }
  return error.message || undefined
}

/**
 * Stated on every quota log so nobody reads the cadence as a date. The account
 * API reports `limit_reset` as a cadence word with no anchor day, timezone or
 * reference point, and quota responses carry no rate-limit headers, so no
 * next-reset date is derivable from it and none is reported.
 */
const RESET_NOTE = 'limitResetCadence is a cadence, not a date; the provider exposes no next-reset timestamp'

/**
 * Written when no account state could be read, and for nothing else, so a field
 * carrying it says the reading is missing rather than that the provider reported
 * nothing. `null` is the opposite: the account was read and said nothing about
 * that field. Letting the two share a value leaves a field unreadable without a
 * companion flag beside it to interpret, which is how a log line comes to need a
 * second field before its first one means anything.
 */
const UNREAD = 'unknown'

/**
 * Written when the account reports no spend cap, because null is a real answer
 * for `limit` — the provider returns it for an uncapped key — and it must not
 * land on the value that means nothing was read. The same split `keyExpiryStatus`
 * keeps between 'never' and 'unknown'.
 */
const UNCAPPED = 'uncapped'

/** A figure the provider may not have reported, from an account that may not have been read. */
type Reported<T> = T | null | typeof UNREAD

interface AccountStateLogFields {
  limit: number | typeof UNCAPPED | typeof UNREAD
  limitRemaining: Reported<number>
  usage: Reported<number>
  usageDaily: Reported<number>
  usageWeekly: Reported<number>
  usageMonthly: Reported<number>
  limitResetCadence: Reported<string>
  keyExpiresAt: Reported<string>
  isFreeTier: Reported<boolean>
}

/** Renders account state for a log, keeping an unread account off every reported value. */
function describeAccountStateForLog(state: AccountLimitState | null): AccountStateLogFields {
  if (!state) {
    return {
      limit: UNREAD,
      limitRemaining: UNREAD,
      usage: UNREAD,
      usageDaily: UNREAD,
      usageWeekly: UNREAD,
      usageMonthly: UNREAD,
      limitResetCadence: UNREAD,
      keyExpiresAt: UNREAD,
      isFreeTier: UNREAD,
    }
  }

  return {
    limit: state.limit ?? UNCAPPED,
    limitRemaining: state.limitRemaining,
    usage: state.usage,
    usageDaily: state.usageDaily,
    usageWeekly: state.usageWeekly,
    usageMonthly: state.usageMonthly,
    limitResetCadence: state.limitResetCadence,
    keyExpiresAt: state.expiresAt,
    isFreeTier: state.isFreeTier,
  }
}

export interface OpenAINativeConfig {
  profileName?: string
  apiKey: string
  baseURL?: string
  model: string
  maxRetries?: number
  timeout?: number
  temperature?: number
  maxTokens?: number
  // OpenRouter-specific provider routing
  providerAllowlist?: string[]
  providerBlocklist?: string[]
  // OpenRouter-specific: toggle the model's reasoning mode (maps to reasoning.enabled).
  reasoning?: boolean
  /** Upper bound on the account-state lookup that enriches a quota or auth failure. */
  accountLookupTimeoutMs?: number
  /** How many days ahead of a reported key expiry to start warning. Defaults to 7. */
  keyExpiryWarningDays?: number
}

export class OpenAINativeProvider extends AbstractProvider {
  readonly id: string
  private readonly client: OpenAI
  private readonly defaultModel: string
  private readonly temperature?: number
  private readonly maxTokens?: number
  private readonly providerAllowlist?: string[]
  private readonly providerBlocklist?: string[]
  private readonly reasoning?: boolean
  /** Held only to read the account's limit state, and to key that reading in process memory. */
  private readonly apiKey: string
  private readonly baseURL?: string
  private readonly accountLookupTimeoutMs?: number
  private readonly keyExpiryWarningDays: number

  constructor(config: OpenAINativeConfig, logger: Logger) {
    super(logger)
    this.id = config.baseURL?.includes('openrouter') ? 'openrouter' : 'openai'
    this.defaultModel = config.model
    this.temperature = config.temperature
    this.maxTokens = config.maxTokens
    this.providerAllowlist = config.providerAllowlist
    this.providerBlocklist = config.providerBlocklist
    this.reasoning = config.reasoning
    this.apiKey = config.apiKey
    this.baseURL = config.baseURL
    this.accountLookupTimeoutMs = config.accountLookupTimeoutMs
    this.keyExpiryWarningDays = config.keyExpiryWarningDays ?? DEFAULT_EXPIRY_WARNING_DAYS

    this.client = new OpenAI({
      apiKey: config.apiKey,
      baseURL: config.baseURL,
      maxRetries: config.maxRetries ?? 3,
      timeout: config.timeout ?? 60000,
    })

    this.logger.debug('OpenAI provider initialized', {
      profile: config.profileName,
      provider: this.id,
      model: this.defaultModel,
      baseURL: config.baseURL,
      temperature: this.temperature,
      maxTokens: this.maxTokens,
      providerAllowlist: this.providerAllowlist,
      providerBlocklist: this.providerBlocklist,
      reasoning: this.reasoning,
      apiKey: this.redactApiKey(config.apiKey),
    })
  }

  async complete(request: LLMRequest): Promise<LLMResponse> {
    const startTime = Date.now()
    this.logRequest(request)

    try {
      const messages = request.system
        ? [{ role: 'system' as const, content: request.system }, ...request.messages]
        : request.messages

      // Build response_format if jsonSchema is provided
      const responseFormat = request.jsonSchema
        ? {
            type: 'json_schema' as const,
            json_schema: {
              name: request.jsonSchema.name,
              schema: request.jsonSchema.schema,
              strict: request.jsonSchema.strict ?? true,
            },
          }
        : undefined

      // Build OpenRouter provider routing if configured (only applies to OpenRouter)
      const providerRouting = this.buildProviderRouting()

      // Build OpenRouter reasoning toggle if configured (only applies to OpenRouter)
      const reasoningParam = this.buildReasoningParam()

      const completion = await this.client.chat.completions.create({
        model: request.model ?? this.defaultModel,
        messages,
        temperature: this.temperature,
        max_tokens: this.maxTokens,
        response_format: responseFormat,
        ...providerRouting,
        ...reasoningParam,
        ...request.additionalParams,
      })

      if (!completion.choices || completion.choices.length === 0) {
        // Some upstreams (notably OpenRouter) return 200 with a top-level `error`
        // envelope instead of `choices`; lift it into MalformedResponseError so
        // callers see structured details rather than an empty content string.
        const errorPayload = (completion as { error?: { code?: string; message?: string } }).error
        throw new MalformedResponseError(this.id, errorPayload?.code, errorPayload?.message)
      }

      const response: LLMResponse = {
        content: completion.choices[0]?.message?.content ?? '',
        model: completion.model,
        usage: completion.usage
          ? {
              inputTokens: completion.usage.prompt_tokens,
              outputTokens: completion.usage.completion_tokens,
            }
          : undefined,
        finishReason: completion.choices[0]?.finish_reason ?? undefined,
        rawResponse: {
          status: 200,
          body: JSON.stringify(completion),
        },
      }

      this.logResponse(response, Date.now() - startTime)
      this.watchKeyExpiry()
      return response
    } catch (error) {
      this.logError(error as Error)
      const mapped = this.mapError(error)
      if (mapped instanceof QuotaError) throw await this.explainQuotaFailure(mapped)
      // Only 401. HTTP 403 from OpenRouter carries moderation flags and missing
      // endpoint permissions, which no amount of account state explains, and
      // the provider's own error table lists a lapsed or disabled key under 401.
      if (mapped instanceof AuthError && mapped.status === 401) throw await this.explainAuthFailure(mapped)
      throw mapped
    }
  }

  /**
   * Report a nearing key expiry while there is still time to issue a new one.
   *
   * Deliberately not awaited: the completion has already succeeded, and a
   * diagnostic must not delay or fail it. Throttled process-wide per credential
   * because providers are constructed per call, so an unthrottled check here
   * would add a request to every completion.
   */
  private watchKeyExpiry(): void {
    if (this.id !== 'openrouter') return
    if (!accountStateMemory.isRefreshDue(this.apiKey)) return
    // Claimed synchronously, so two completions in the same tick cannot both
    // decide a refresh is due.
    accountStateMemory.markAttempt(this.apiKey)
    // Nothing is awaiting this promise, so a rejection would surface as an
    // unhandled one and could take the process down. There is nowhere left to
    // report a diagnostic that failed while diagnosing, so it is dropped.
    void this.reportKeyExpiry().catch(() => undefined)
  }

  private async reportKeyExpiry(): Promise<void> {
    const state = await this.lookupAccountState()
    const expiry = describeKeyExpiry(state, this.keyExpiryWarningDays)
    const meta = {
      provider: this.id,
      keyExpiryStatus: expiry.status,
      keyExpiresAt: expiry.expiresAt,
      daysUntilKeyExpiry: expiry.daysRemaining,
    }

    if (expiry.status === 'expired' || expiry.status === 'expiring-soon') {
      this.logger.warn('Provider API key is at or near its reported expiry', {
        ...meta,
        remedy: EXPIRY_REMEDY[expiry.status],
      })
      return
    }
    this.logger.debug('Provider API key expiry checked', meta)
  }

  /**
   * Log an auth failure against what the provider itself reported about the
   * key's expiry, and name it a lapsed key when that expiry has passed.
   *
   * A lapsed key and a wrong one both arrive as HTTP 401 carrying the same body,
   * and their remedies differ — replace the key, or correct the configured
   * value. The live lookup is tried first; a rejected key often cannot read its
   * own account state either, so the last reading taken while it still worked
   * stands in, labelled as remembered rather than live.
   *
   * Like the quota path, this runs on a path that is already failing: it cannot
   * throw, is bounded by the lookup's own timeout, and returns the original
   * error whenever it learns nothing.
   */
  private async explainAuthFailure(error: AuthError): Promise<AuthError> {
    // Only OpenRouter exposes an account endpoint here, and without one there is
    // nothing to add beyond what logError already recorded.
    if (this.id !== 'openrouter') return error

    const live = await this.lookupAccountState()
    const remembered = live ? null : accountStateMemory.recall(this.apiKey)
    const state = live ?? remembered?.state ?? null
    const expiry = describeKeyExpiry(state, this.keyExpiryWarningDays)

    this.logger.error('Provider rejected the credential', {
      provider: this.id,
      status: error.status,
      providerMessage: error.providerMessage,
      keyExpiryStatus: expiry.status,
      keyExpiresAt: expiry.expiresAt,
      daysUntilKeyExpiry: expiry.daysRemaining,
      accountStateSource: live ? 'live' : remembered ? 'remembered' : 'unavailable',
      // Null, not zero, when there is nothing to age: an absence must not be
      // readable as a fresh measurement, the way 'unknown' is kept off 'never'
      // and a missing date is kept off day zero.
      accountStateAgeMs: live ? 0 : remembered ? Date.now() - remembered.observedAt : null,
      remedy: EXPIRY_REMEDY[expiry.status],
    })

    if (expiry.status === 'expired' && expiry.expiresAt !== null) {
      return new KeyExpiredError(
        this.id,
        expiry.expiresAt,
        error.providerMessage,
        error.cause,
        error.status,
        state ?? undefined
      )
    }
    return state ? error.withAccountState(state) : error
  }

  /**
   * Read the account's limit state, remembering whatever comes back.
   *
   * Never throws and never hangs: every caller is either on a failing path or
   * off the response path entirely, and neither may acquire a new failure mode.
   */
  private async lookupAccountState(): Promise<AccountLimitState | null> {
    if (this.id !== 'openrouter') return null

    try {
      const state = await fetchOpenRouterAccountState(this.apiKey, {
        baseURL: this.baseURL,
        timeoutMs: this.accountLookupTimeoutMs,
        logger: this.logger,
      })
      if (state) accountStateMemory.record(this.apiKey, state)
      else accountStateMemory.markAttempt(this.apiKey)
      return state
    } catch (lookupError) {
      this.logger.warn('Account state lookup threw; continuing without it', {
        provider: this.id,
        error: lookupError instanceof Error ? lookupError.message : String(lookupError),
      })
      accountStateMemory.markAttempt(this.apiKey)
      return null
    }
  }

  /**
   * Log a quota failure with the account state behind it, and attach that state
   * to the error. The lookup runs on an already-failing path: whatever it does,
   * the original error is what surfaces.
   */
  private async explainQuotaFailure(error: QuotaError): Promise<QuotaError> {
    const accountState = await this.lookupAccountState()

    this.logger.error('Provider quota exhausted (spend cap or account credit)', {
      provider: this.id,
      status: error.status,
      providerMessage: error.providerMessage,
      ...describeAccountStateForLog(accountState),
      resetNote: RESET_NOTE,
    })

    return accountState ? error.withAccountState(accountState) : error
  }

  /**
   * Build OpenRouter provider routing object.
   * Returns empty object if no routing configured or not using OpenRouter.
   * @see https://openrouter.ai/docs/guides/routing/provider-selection
   */
  private buildProviderRouting(): Record<string, unknown> {
    // Only apply to OpenRouter
    if (this.id !== 'openrouter') {
      return {}
    }

    const hasAllowlist = this.providerAllowlist && this.providerAllowlist.length > 0
    const hasBlocklist = this.providerBlocklist && this.providerBlocklist.length > 0

    if (!hasAllowlist && !hasBlocklist) {
      return {}
    }

    const providerObj: Record<string, string[]> = {}
    if (hasAllowlist) {
      providerObj.only = this.providerAllowlist!
    }
    if (hasBlocklist) {
      providerObj.ignore = this.providerBlocklist!
    }

    return { provider: providerObj }
  }

  /**
   * Build OpenRouter reasoning param object.
   * Returns empty object if reasoning is unset or provider is not OpenRouter.
   * Maps `reasoning?: boolean` to OpenRouter's `reasoning: { enabled: <bool> }`.
   * @see https://openrouter.ai/docs/use-cases/reasoning-tokens
   */
  private buildReasoningParam(): Record<string, unknown> {
    // Only apply to OpenRouter
    if (this.id !== 'openrouter') {
      return {}
    }

    if (this.reasoning === undefined) {
      return {}
    }

    return { reasoning: { enabled: this.reasoning } }
  }

  private mapError(error: unknown): ProviderError {
    // Errors thrown above (e.g. MalformedResponseError) are already shaped — passing
    // them through the SDK-error branches below would discard their subclass identity.
    if (error instanceof ProviderError) {
      return error
    }

    if (error instanceof OpenAI.APIError) {
      const apiError = error as ApiErrorFields
      const status = typeof apiError.status === 'number' ? apiError.status : undefined
      const providerMessage = extractProviderMessage(apiError)

      // Quota is checked first: it is the one cause that shares its statuses
      // with both authorization (403) and rate limiting (429).
      if (status !== undefined && QUOTA_CAPABLE_STATUSES.has(status)) {
        if (isQuotaFailure(status, apiError.code, apiError.type, providerMessage)) {
          return new QuotaError(this.id, providerMessage, status, error)
        }
      }

      if (status === 401 || status === 403) {
        return new AuthError(this.id, error, providerMessage, status)
      }
      if (status === 429) {
        const headers = apiError.headers as Record<string, string | null | undefined> | undefined
        const retryHeader = headers?.['retry-after']
        const retryAfter = typeof retryHeader === 'string' ? parseInt(retryHeader, 10) : undefined
        return new RateLimitError(this.id, retryAfter, error, providerMessage)
      }
      if (status !== undefined && status >= 500) {
        return new ProviderError(`Server error: ${apiError.message}`, this.id, true, error, providerMessage)
      }
      return new ProviderError(`API error: ${apiError.message}`, this.id, false, error, providerMessage)
    }

    if (error instanceof Error) {
      if (error.name === 'AbortError' || error.message.includes('timeout')) {
        return new TimeoutError(this.id, error)
      }
      return new ProviderError(error.message, this.id, false, error)
    }

    return new ProviderError(String(error), this.id, false)
  }
}
