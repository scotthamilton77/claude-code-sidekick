/**
 * Quota / Spend-Limit Classification Tests
 *
 * OpenRouter returns 403 for an exhausted key spend cap, for insufficient
 * permissions, for a guardrail block and for a moderation flag. Status alone
 * therefore cannot classify a 403, and these tests pin the split.
 *
 * Real upstream strings used below were taken verbatim from the daemon logs of
 * the 2026-08-02/09 (402) and 2026-08-11/12 (403) billing outages.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { MockLogger } from '@sidekick/testing-fixtures'
import {
  OpenAINativeProvider,
  AuthError,
  RateLimitError,
  QuotaError,
  ProviderError,
  accountStateMemory,
} from '../../index'
import OpenAI from 'openai'

const mockCreate = vi.fn()

vi.mock('openai', () => {
  const MockOpenAI = vi.fn().mockImplementation(function () {
    return {
      chat: {
        completions: {
          create: mockCreate,
        },
      },
    }
  })

  /**
   * Mirrors the real SDK: `APIError.generate` lifts `body.error` out of the
   * response and hands it in as `error`, and the message is `${status} ${body.error.message}`.
   */
  class APIError extends Error {
    status?: number
    headers?: Record<string, string>
    error?: unknown
    code?: string | number | null
    param?: string | null
    type?: string
    constructor(
      status?: number,
      error?: { message?: string; code?: string | number; type?: string },
      message?: string,
      headers?: Record<string, string>
    ) {
      const msg = error?.message ?? message
      super(status && msg ? `${status} ${msg}` : (msg ?? `${status} status code (no body)`))
      this.status = status
      this.headers = headers
      this.error = error
      this.code = error?.code
      this.type = error?.type
    }
  }

  return { default: Object.assign(MockOpenAI, { APIError }) }
})

const APIErrorCtor = (OpenAI as unknown as { APIError: new (...args: unknown[]) => Error }).APIError

/** Verbatim from the 2026-08-11 outage logs. */
const OPENROUTER_403_BODY = {
  message:
    'Key limit exceeded (monthly limit). Manage it using https://openrouter.ai/workspaces/default/keys/8706d01f98561977799fa7ac3464e4c8f349c698259a190f23be902bf1020aca',
  code: 403,
}

/** Verbatim from the 2026-08-02 outage logs. */
const OPENROUTER_402_BODY = {
  message: 'Insufficient credits. Add more using https://openrouter.ai/settings/credits',
  code: 402,
}

/** Live shape of GET /api/v1/key, captured 2026-08-12. */
const KEY_ENDPOINT_BODY = {
  data: {
    is_provisioning_key: false,
    limit: 100,
    limit_reset: 'weekly',
    limit_remaining: 54.68124079,
    include_byok_in_limit: false,
    usage: 259.892846369,
    usage_daily: 0.00389875,
    usage_weekly: 45.31875921,
    usage_monthly: 200.033194398,
    is_free_tier: false,
    expires_at: '2026-08-15T05:20:12.204Z',
  },
}

type FetchStub = (url: string, init?: { signal?: AbortSignal }) => Promise<unknown>

function jsonResponse(body: unknown, ok = true, status = 200): Promise<unknown> {
  return Promise.resolve({ ok, status, json: () => Promise.resolve(body) })
}

let logger: MockLogger
let fetchMock: ReturnType<typeof vi.fn<FetchStub>>

function makeProvider(overrides: Record<string, unknown> = {}): OpenAINativeProvider {
  return new OpenAINativeProvider(
    {
      apiKey: 'sk-or-test-key',
      baseURL: 'https://openrouter.ai/api/v1',
      model: 'openai/gpt-4',
      accountLookupTimeoutMs: 200,
      ...overrides,
    },
    logger
  )
}

async function completeAndCatch(provider: OpenAINativeProvider): Promise<unknown> {
  return provider.complete({ messages: [{ role: 'user', content: 'Hello' }] }).catch((e: unknown) => e)
}

function quotaLog(): { msg: string; meta?: Record<string, unknown> } | undefined {
  return logger.recordedLogs.find((log) => log.level === 'error' && log.msg.includes('quota'))
}

beforeEach(() => {
  mockCreate.mockClear()
  // Account readings are held process-wide, so one test's must not reach another's.
  accountStateMemory.clear()
  logger = new MockLogger()
  fetchMock = vi.fn<FetchStub>(() => jsonResponse(KEY_ENDPOINT_BODY))
  vi.stubGlobal('fetch', fetchMock)
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('status to error class mapping', () => {
  it('maps 402 insufficient credits to QuotaError, not a generic ProviderError', async () => {
    mockCreate.mockRejectedValue(new APIErrorCtor(402, OPENROUTER_402_BODY))

    const error = await completeAndCatch(makeProvider())

    expect(error).toBeInstanceOf(QuotaError)
    expect((error as QuotaError).status).toBe(402)
    expect((error as QuotaError).providerMessage).toBe(OPENROUTER_402_BODY.message)
    expect((error as QuotaError).retryable).toBe(false)
    expect((error as Error).message).toContain('Insufficient credits')
  })

  it('maps a spend-limit 403 to QuotaError rather than AuthError', async () => {
    mockCreate.mockRejectedValue(new APIErrorCtor(403, OPENROUTER_403_BODY))

    const error = await completeAndCatch(makeProvider())

    expect(error).toBeInstanceOf(QuotaError)
    expect(error).not.toBeInstanceOf(AuthError)
    expect((error as QuotaError).status).toBe(403)
    expect((error as Error).message).toContain('Key limit exceeded (monthly limit)')
    expect((error as Error).message).not.toContain('Authentication failed')
  })

  it('maps an authorization 403 to AuthError', async () => {
    mockCreate.mockRejectedValue(new APIErrorCtor(403, { message: 'Insufficient permissions for this endpoint' }))

    const error = await completeAndCatch(makeProvider())

    expect(error).toBeInstanceOf(AuthError)
    expect(error).not.toBeInstanceOf(QuotaError)
    expect((error as Error).message).toContain('Insufficient permissions for this endpoint')
  })

  it('maps a moderation 403 to AuthError rather than QuotaError', async () => {
    mockCreate.mockRejectedValue(
      new APIErrorCtor(403, { message: 'Your input was flagged by the moderation model', code: 403 })
    )

    const error = await completeAndCatch(makeProvider())

    expect(error).toBeInstanceOf(AuthError)
    expect(error).not.toBeInstanceOf(QuotaError)
  })

  it('maps 401 to AuthError', async () => {
    // The shared fixture carries a fixed expires_at, and a 401 is now assessed
    // against it — so this case pins a key the provider says never expires,
    // keeping the assertion about classification rather than about today's date.
    fetchMock.mockImplementation(() => jsonResponse({ data: { ...KEY_ENDPOINT_BODY.data, expires_at: null } }))
    mockCreate.mockRejectedValue(new APIErrorCtor(401, { message: 'No auth credentials found' }))

    const error = await completeAndCatch(makeProvider())

    expect(error).toBeInstanceOf(AuthError)
    expect(error).not.toBeInstanceOf(QuotaError)
    expect((error as Error).message).toContain('No auth credentials found')
  })

  it('maps an ordinary 429 to RateLimitError', async () => {
    mockCreate.mockRejectedValue(new APIErrorCtor(429, { message: 'Rate limit exceeded: free-models-per-day' }))

    const error = await completeAndCatch(makeProvider())

    expect(error).toBeInstanceOf(RateLimitError)
    expect(error).not.toBeInstanceOf(QuotaError)
    expect((error as ProviderError).retryable).toBe(true)
  })

  it('maps a 429 carrying insufficient_quota to a non-retryable QuotaError', async () => {
    mockCreate.mockRejectedValue(
      new APIErrorCtor(429, {
        message: 'You exceeded your current quota, please check your plan and billing details.',
        code: 'insufficient_quota',
        type: 'insufficient_quota',
      })
    )

    const error = await completeAndCatch(makeProvider())

    expect(error).toBeInstanceOf(QuotaError)
    expect((error as ProviderError).retryable).toBe(false)
  })

  it('leaves 5xx as a retryable ProviderError', async () => {
    mockCreate.mockRejectedValue(new APIErrorCtor(500, { message: 'Internal Server Error' }))

    const error = await completeAndCatch(makeProvider())

    expect(error).toBeInstanceOf(ProviderError)
    expect(error).not.toBeInstanceOf(QuotaError)
    expect((error as ProviderError).retryable).toBe(true)
  })
})

describe('quota failure logging', () => {
  it('logs the account limit state at error level, with the reset cadence verbatim', async () => {
    mockCreate.mockRejectedValue(new APIErrorCtor(403, OPENROUTER_403_BODY))

    const error = (await completeAndCatch(makeProvider())) as QuotaError
    const log = quotaLog()

    expect(log).toBeDefined()
    expect(log?.meta).toMatchObject({
      provider: 'openrouter',
      status: 403,
      limit: 100,
      limitRemaining: 54.68124079,
      usage: 259.892846369,
      usageDaily: 0.00389875,
      usageWeekly: 45.31875921,
      usageMonthly: 200.033194398,
      limitResetCadence: 'weekly',
      keyExpiresAt: '2026-08-15T05:20:12.204Z',
      isFreeTier: false,
    })
    expect(log?.meta).not.toHaveProperty('accountStateAvailable')
    expect(log?.meta?.providerMessage).toContain('Key limit exceeded')
    expect(error.accountState?.limitResetCadence).toBe('weekly')
  })

  it('reports no next-reset date, because the cadence does not determine one', async () => {
    mockCreate.mockRejectedValue(new APIErrorCtor(403, OPENROUTER_403_BODY))

    await completeAndCatch(makeProvider())
    const meta = quotaLog()?.meta ?? {}

    // keyExpiresAt is an upstream timestamp, not a derived reset date.
    const dateBearingKeys = Object.entries(meta)
      .filter(([, value]) => typeof value === 'string' && /\d{4}-\d{2}-\d{2}/.test(value))
      .map(([key]) => key)
    expect(dateBearingKeys).toEqual(['keyExpiresAt'])
    expect(String(meta.resetNote)).toContain('cadence')
  })

  it('reports an uncapped key as uncapped, never as a missing reading', async () => {
    mockCreate.mockRejectedValue(new APIErrorCtor(402, OPENROUTER_402_BODY))
    fetchMock.mockImplementation(() =>
      jsonResponse({ data: { ...KEY_ENDPOINT_BODY.data, limit: null, limit_remaining: null } })
    )

    await completeAndCatch(makeProvider())
    const meta = quotaLog()?.meta ?? {}

    expect(meta.limit).toBe('uncapped')
    expect(meta.isFreeTier).toBe(false)
    // Read, and the provider reported no figure: null, which is not what an
    // unread account says.
    expect(meta.limitRemaining).toBeNull()
  })

  it('reports every account field as unknown when no account state could be read', async () => {
    mockCreate.mockRejectedValue(new APIErrorCtor(402, OPENROUTER_402_BODY))
    fetchMock.mockImplementation(() => jsonResponse({}, false, 401))

    await completeAndCatch(makeProvider())
    const meta = quotaLog()?.meta ?? {}

    expect(meta.limit).toBe('unknown')
    expect(meta.isFreeTier).toBe('unknown')
    expect(meta.limitRemaining).toBe('unknown')
    expect(meta.usage).toBe('unknown')
    expect(meta.usageDaily).toBe('unknown')
    expect(meta.usageWeekly).toBe('unknown')
    expect(meta.usageMonthly).toBe('unknown')
    expect(meta.limitResetCadence).toBe('unknown')
    expect(meta.keyExpiresAt).toBe('unknown')
    // Each field says on its own whether it means anything, so no companion
    // flag is left to cross-reference.
    expect(meta).not.toHaveProperty('accountStateAvailable')
  })

  it('keeps a figure the provider did not report distinct from one it could not read', async () => {
    mockCreate.mockRejectedValue(new APIErrorCtor(402, OPENROUTER_402_BODY))
    fetchMock.mockImplementation(() => jsonResponse({ data: { limit: 100, usage: 12.5 } }))

    await completeAndCatch(makeProvider())
    const meta = quotaLog()?.meta ?? {}

    expect(meta.limit).toBe(100)
    expect(meta.usage).toBe(12.5)
    expect(meta.isFreeTier).toBeNull()
    expect(meta.usageDaily).toBeNull()
    expect(meta.limitResetCadence).toBeNull()
  })

  it('queries the account endpoint derived from the configured baseURL', async () => {
    mockCreate.mockRejectedValue(new APIErrorCtor(402, OPENROUTER_402_BODY))

    await completeAndCatch(makeProvider())

    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(fetchMock.mock.calls[0]?.[0]).toBe('https://openrouter.ai/api/v1/key')
  })

  it('does not query the account endpoint for a non-OpenRouter provider', async () => {
    mockCreate.mockRejectedValue(new APIErrorCtor(429, { message: 'Insufficient quota', code: 'insufficient_quota' }))

    const error = await completeAndCatch(makeProvider({ baseURL: undefined, apiKey: 'sk-test' }))

    expect(error).toBeInstanceOf(QuotaError)
    expect(fetchMock).not.toHaveBeenCalled()
    expect(quotaLog()?.meta?.limit).toBe('unknown')
    expect(quotaLog()?.meta?.isFreeTier).toBe('unknown')
  })
})

describe('account lookup must never become a new failure mode', () => {
  it('degrades to the unenriched QuotaError when the lookup rejects', async () => {
    mockCreate.mockRejectedValue(new APIErrorCtor(403, OPENROUTER_403_BODY))
    fetchMock.mockImplementation(() => Promise.reject(new Error('getaddrinfo ENOTFOUND openrouter.ai')))

    const error = (await completeAndCatch(makeProvider())) as QuotaError

    expect(error).toBeInstanceOf(QuotaError)
    expect(error.accountState).toBeUndefined()
    expect(error.message).toContain('Key limit exceeded (monthly limit)')
    expect(quotaLog()?.meta?.limit).toBe('unknown')
    expect(quotaLog()?.meta?.isFreeTier).toBe('unknown')
  })

  it('degrades to the unenriched QuotaError when the lookup returns a non-2xx', async () => {
    mockCreate.mockRejectedValue(new APIErrorCtor(403, OPENROUTER_403_BODY))
    fetchMock.mockImplementation(() => jsonResponse({}, false, 401))

    const error = (await completeAndCatch(makeProvider())) as QuotaError

    expect(error).toBeInstanceOf(QuotaError)
    expect(error.accountState).toBeUndefined()
    expect(error.message).toContain('Key limit exceeded (monthly limit)')
  })

  it('degrades to the unenriched QuotaError when the lookup body is unusable', async () => {
    mockCreate.mockRejectedValue(new APIErrorCtor(403, OPENROUTER_403_BODY))
    fetchMock.mockImplementation(() =>
      Promise.resolve({
        ok: true,
        status: 200,
        json: () => Promise.reject(new SyntaxError('Unexpected token < in JSON')),
      })
    )

    const error = (await completeAndCatch(makeProvider())) as QuotaError

    expect(error).toBeInstanceOf(QuotaError)
    expect(error.accountState).toBeUndefined()
    expect(error.message).toContain('Key limit exceeded (monthly limit)')
  })

  it('does not delay the original failure past the bounded timeout when the lookup hangs', async () => {
    mockCreate.mockRejectedValue(new APIErrorCtor(403, OPENROUTER_403_BODY))
    fetchMock.mockImplementation(
      (_url, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            reject(new Error('aborted'))
          })
        })
    )

    const startedAt = Date.now()
    const error = (await completeAndCatch(makeProvider({ accountLookupTimeoutMs: 100 }))) as QuotaError
    const elapsed = Date.now() - startedAt

    expect(error).toBeInstanceOf(QuotaError)
    expect(error.message).toContain('Key limit exceeded (monthly limit)')
    expect(error.accountState).toBeUndefined()
    expect(elapsed).toBeLessThan(2000)
  })
})
