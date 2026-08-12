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
  RateLimitError,
  TimeoutError,
  ProviderError,
  MalformedResponseError,
  QuotaError,
  type AccountLimitState,
} from '../errors'
import { fetchOpenRouterAccountState } from '../openrouter-account'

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
  /** Upper bound on the account-state lookup that enriches a quota failure. */
  accountLookupTimeoutMs?: number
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
  /** Held only to read the account's limit state when a quota failure needs explaining. */
  private readonly apiKey: string
  private readonly baseURL?: string
  private readonly accountLookupTimeoutMs?: number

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
      return response
    } catch (error) {
      this.logError(error as Error)
      const mapped = this.mapError(error)
      throw mapped instanceof QuotaError ? await this.explainQuotaFailure(mapped) : mapped
    }
  }

  /**
   * Log a quota failure with the account state behind it, and attach that state
   * to the error. The lookup runs on an already-failing path: whatever it does,
   * the original error is what surfaces.
   */
  private async explainQuotaFailure(error: QuotaError): Promise<QuotaError> {
    let accountState: AccountLimitState | null = null

    try {
      if (this.id === 'openrouter') {
        accountState = await fetchOpenRouterAccountState(this.apiKey, {
          baseURL: this.baseURL,
          timeoutMs: this.accountLookupTimeoutMs,
          logger: this.logger,
        })
      }
    } catch (lookupError) {
      this.logger.warn('Account state lookup threw; reporting the quota failure without it', {
        provider: this.id,
        error: lookupError instanceof Error ? lookupError.message : String(lookupError),
      })
    }

    this.logger.error('Provider quota exhausted (spend cap or account credit)', {
      provider: this.id,
      status: error.status,
      providerMessage: error.providerMessage,
      accountStateAvailable: accountState !== null,
      limit: accountState?.limit ?? null,
      limitRemaining: accountState?.limitRemaining ?? null,
      usage: accountState?.usage ?? null,
      usageDaily: accountState?.usageDaily ?? null,
      usageWeekly: accountState?.usageWeekly ?? null,
      usageMonthly: accountState?.usageMonthly ?? null,
      limitResetCadence: accountState?.limitResetCadence ?? null,
      keyExpiresAt: accountState?.expiresAt ?? null,
      isFreeTier: accountState?.isFreeTier ?? null,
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
        return new AuthError(this.id, error, providerMessage)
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
