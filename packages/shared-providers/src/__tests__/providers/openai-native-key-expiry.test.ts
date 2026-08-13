/**
 * Key Expiry Classification and Warning Tests
 *
 * OpenRouter answers a wrong key and a lapsed key identically. Verified against
 * the live API on 2026-08-12: a well-formed but unknown key gets HTTP 401 with
 * `{"error":{"message":"User not found.","code":401}}` from both
 * `POST /chat/completions` and `GET /key`, the docs list "OAuth session expired,
 * disabled/invalid API key" under one 401 row, and no response header carries an
 * expiry. So the only separator is the provider's reported `expires_at`, and
 * these tests pin both halves: reporting it before it bites, and naming it after.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { MockLogger, type LogRecord } from '@sidekick/testing-fixtures'
import {
  OpenAINativeProvider,
  FallbackProvider,
  AuthError,
  KeyExpiredError,
  QuotaError,
  accountStateMemory,
  type AccountLimitState,
} from '../../index'
import OpenAI from 'openai'

const mockCreate = vi.fn()

vi.mock('openai', () => {
  const MockOpenAI = vi.fn().mockImplementation(function () {
    return { chat: { completions: { create: mockCreate } } }
  })

  /** Mirrors the real SDK: `APIError.generate` lifts `body.error` in as `error`. */
  class APIError extends Error {
    status?: number
    error?: unknown
    code?: string | number | null
    type?: string
    constructor(status?: number, error?: { message?: string; code?: string | number; type?: string }) {
      super(`${status} ${error?.message ?? ''}`.trim())
      this.status = status
      this.error = error
      this.code = error?.code
      this.type = error?.type
    }
  }

  return { default: Object.assign(MockOpenAI, { APIError }) }
})

const APIErrorCtor = (OpenAI as unknown as { APIError: new (...args: unknown[]) => Error }).APIError

const API_KEY = 'sk-or-v1-testkeyvalue0123456789abcdefzz'

/** Verbatim from the live 401 body on 2026-08-12, for both a bogus key and an absent user. */
const UNKNOWN_KEY_401 = { message: 'User not found.', code: 401 }

/** Verbatim from the 2026-08-11 outage logs. */
const SPEND_CAP_403 = { message: 'Key limit exceeded (monthly limit).', code: 403 }

function keyPayload(expiresAt: string | null): unknown {
  return {
    data: {
      limit: 100,
      limit_reset: 'weekly',
      limit_remaining: 54.68124079,
      usage: 259.892846369,
      usage_daily: 0.00389875,
      usage_weekly: 45.31875921,
      usage_monthly: 200.033194398,
      is_free_tier: false,
      expires_at: expiresAt,
    },
  }
}

function stateExpiring(expiresAt: string | null): AccountLimitState {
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

/** Far enough back that nothing in these suites can read it as still current. */
const LAPSED = '2026-08-10T05:20:12.204Z'

function inDays(days: number): string {
  return new Date(Date.now() + days * 86_400_000).toISOString()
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
      apiKey: API_KEY,
      baseURL: 'https://openrouter.ai/api/v1',
      model: 'openai/gpt-4',
      accountLookupTimeoutMs: 200,
      ...overrides,
    },
    logger
  )
}

async function completeAndCatch(provider: { complete: (r: never) => Promise<unknown> }): Promise<unknown> {
  return provider
    .complete({ messages: [{ role: 'user', content: 'Hello' }] } as never)
    .then((r) => r)
    .catch((e: unknown) => e)
}

function okCompletion(): unknown {
  return {
    choices: [{ message: { content: 'hi' }, finish_reason: 'stop' }],
    model: 'openai/gpt-4',
    usage: { prompt_tokens: 1, completion_tokens: 1 },
  }
}

function findLog(predicate: (log: LogRecord) => boolean): LogRecord | undefined {
  return logger.recordedLogs.find(predicate)
}

function credentialLog(): LogRecord | undefined {
  return findLog((log) => log.level === 'error' && log.msg === 'Provider rejected the credential')
}

function expiryWarning(): LogRecord | undefined {
  return findLog((log) => log.level === 'warn' && log.msg.includes('reported expiry'))
}

/** The check's terminal log when it does not warn. Waited on so quiet is proven, not assumed. */
function expiryCheckedLog(): LogRecord | undefined {
  return findLog((log) => log.msg === 'Provider API key expiry checked')
}

beforeEach(() => {
  mockCreate.mockClear()
  accountStateMemory.clear()
  logger = new MockLogger()
  fetchMock = vi.fn<FetchStub>(() => jsonResponse(keyPayload(null)))
  vi.stubGlobal('fetch', fetchMock)
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('warning before the key stops working', () => {
  it('warns on a successful call when the reported expiry is inside the window, quoting the date verbatim', async () => {
    const expiresAt = inDays(2)
    fetchMock.mockImplementation(() => jsonResponse(keyPayload(expiresAt)))
    mockCreate.mockResolvedValue(okCompletion())

    await completeAndCatch(makeProvider())
    await vi.waitFor(() => expect(expiryWarning()).toBeDefined())

    expect(expiryWarning()?.meta).toMatchObject({
      provider: 'openrouter',
      keyExpiryStatus: 'expiring-soon',
      keyExpiresAt: expiresAt,
    })
    expect(String(expiryWarning()?.meta?.remedy)).toContain('issue a new key')
  })

  it('stays quiet when the reported expiry is beyond the window', async () => {
    fetchMock.mockImplementation(() => jsonResponse(keyPayload(inDays(60))))
    mockCreate.mockResolvedValue(okCompletion())

    await completeAndCatch(makeProvider())
    // Waits for the check to finish, not merely to start: `expect(...).toBeUndefined()`
    // on a check still in flight would pass without proving anything.
    await vi.waitFor(() => expect(expiryCheckedLog()).toBeDefined())

    expect(expiryWarning()).toBeUndefined()
    expect(expiryCheckedLog()?.meta).toMatchObject({ keyExpiryStatus: 'active' })
  })

  it('honours a widened warning window', async () => {
    fetchMock.mockImplementation(() => jsonResponse(keyPayload(inDays(20))))
    mockCreate.mockResolvedValue(okCompletion())

    await completeAndCatch(makeProvider({ keyExpiryWarningDays: 30 }))
    await vi.waitFor(() => expect(expiryWarning()).toBeDefined())

    expect(expiryWarning()?.meta?.keyExpiryStatus).toBe('expiring-soon')
  })

  it('checks once per refresh interval, not once per provider, because providers are built per call', async () => {
    fetchMock.mockImplementation(() => jsonResponse(keyPayload(inDays(2))))
    mockCreate.mockResolvedValue(okCompletion())

    for (let i = 0; i < 3; i++) {
      await completeAndCatch(makeProvider())
    }
    await vi.waitFor(() => expect(expiryWarning()).toBeDefined())

    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('never checks for a provider with no account endpoint', async () => {
    mockCreate.mockResolvedValue(okCompletion())

    await completeAndCatch(makeProvider({ baseURL: undefined, apiKey: 'sk-test' }))

    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('returns the completion unchanged and undelayed when the lookup hangs', async () => {
    fetchMock.mockImplementation(
      (_url, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            reject(new Error('aborted'))
          })
        })
    )
    mockCreate.mockResolvedValue(okCompletion())

    const startedAt = Date.now()
    const result = await completeAndCatch(makeProvider({ accountLookupTimeoutMs: 300 }))

    // The check is not awaited, so the lookup's own timeout cannot show up here.
    expect(Date.now() - startedAt).toBeLessThan(150)
    expect(result).toMatchObject({ content: 'hi' })

    // Settle the abort before leaving: it marks an attempt on the process-wide
    // memory, and a stray one landing inside a later test would unthrottle it.
    await vi.waitFor(() => expect(expiryCheckedLog()).toBeDefined(), { timeout: 2000 })
  })

  it('drops a rejection from the unawaited check rather than leaving it unhandled', async () => {
    // Nothing awaits the check, so a rejection escaping it would surface as an
    // unhandled rejection and could take the daemon down.
    fetchMock.mockImplementation(() => jsonResponse(keyPayload(inDays(2))))
    mockCreate.mockResolvedValue(okCompletion())
    const unhandled = vi.fn()
    process.on('unhandledRejection', unhandled)
    const throwingLogger = makeProvider()
    vi.spyOn(logger, 'warn').mockImplementation(() => {
      throw new Error('log destination is full')
    })

    const result = await completeAndCatch(throwingLogger)
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalled())
    await new Promise((resolve) => setTimeout(resolve, 10))
    process.off('unhandledRejection', unhandled)

    expect(result).toMatchObject({ content: 'hi' })
    expect(unhandled).not.toHaveBeenCalled()
  })

  it('returns the completion unchanged when the lookup rejects', async () => {
    fetchMock.mockImplementation(() => Promise.reject(new Error('getaddrinfo ENOTFOUND openrouter.ai')))
    mockCreate.mockResolvedValue(okCompletion())

    const result = await completeAndCatch(makeProvider())
    await vi.waitFor(() => expect(expiryCheckedLog()).toBeDefined())

    expect(result).toMatchObject({ content: 'hi' })
    expect(expiryWarning()).toBeUndefined()
    expect(expiryCheckedLog()?.meta?.keyExpiryStatus).toBe('unknown')
  })

  it('remembers the reading, so a later failure has a provider-reported expiry to name', async () => {
    const expiresAt = inDays(2)
    fetchMock.mockImplementation(() => jsonResponse(keyPayload(expiresAt)))
    mockCreate.mockResolvedValue(okCompletion())

    await completeAndCatch(makeProvider())
    await vi.waitFor(() => expect(accountStateMemory.recall(API_KEY)).not.toBeNull())

    expect(accountStateMemory.recall(API_KEY)?.state.expiresAt).toBe(expiresAt)
  })
})

describe('telling a lapsed key from a wrong one', () => {
  it('names the lapsed key and its reported expiry when the account endpoint still answers', async () => {
    fetchMock.mockImplementation(() => jsonResponse(keyPayload(LAPSED)))
    mockCreate.mockRejectedValue(new APIErrorCtor(401, UNKNOWN_KEY_401))

    const error = await completeAndCatch(makeProvider())

    expect(error).toBeInstanceOf(KeyExpiredError)
    expect((error as KeyExpiredError).expiresAt).toBe(LAPSED)
    expect((error as Error).message).toBe(`API key expired at ${LAPSED}: User not found.`)
    expect(credentialLog()?.meta).toMatchObject({
      keyExpiryStatus: 'expired',
      keyExpiresAt: LAPSED,
      accountStateSource: 'live',
      // Zero because the reading was just taken — a real measurement, and one the
      // 'unavailable' case must not be able to produce.
      accountStateAgeMs: 0,
    })
  })

  it('falls back to the reading taken while the key still worked when it can no longer read its own state', async () => {
    // The live case: a lapsed key gets the same 401 from GET /key as from a
    // completion, so the only expiry left is the one read earlier.
    accountStateMemory.record(API_KEY, stateExpiring(LAPSED), Date.now() - 60_000)
    fetchMock.mockImplementation(() => jsonResponse({ error: UNKNOWN_KEY_401 }, false, 401))
    mockCreate.mockRejectedValue(new APIErrorCtor(401, UNKNOWN_KEY_401))

    const error = await completeAndCatch(makeProvider())

    expect(error).toBeInstanceOf(KeyExpiredError)
    expect((error as KeyExpiredError).expiresAt).toBe(LAPSED)
    expect(credentialLog()?.meta).toMatchObject({ accountStateSource: 'remembered', keyExpiryStatus: 'expired' })
    expect(Number(credentialLog()?.meta?.accountStateAgeMs)).toBeGreaterThan(0)
  })

  it('rules expiry out, rather than staying silent, when the provider reports the key never expires', async () => {
    fetchMock.mockImplementation(() => jsonResponse(keyPayload(null)))
    mockCreate.mockRejectedValue(new APIErrorCtor(401, UNKNOWN_KEY_401))

    const error = await completeAndCatch(makeProvider())

    expect(error).toBeInstanceOf(AuthError)
    expect(error).not.toBeInstanceOf(KeyExpiredError)
    expect(credentialLog()?.meta).toMatchObject({ keyExpiryStatus: 'never', keyExpiresAt: null })
    expect(String(credentialLog()?.meta?.remedy)).toContain('wrong or revoked')
  })

  it('says it cannot tell, and offers no date, when nothing about the account is knowable', async () => {
    fetchMock.mockImplementation(() => jsonResponse({ error: UNKNOWN_KEY_401 }, false, 401))
    mockCreate.mockRejectedValue(new APIErrorCtor(401, UNKNOWN_KEY_401))

    const error = await completeAndCatch(makeProvider())

    expect(error).toBeInstanceOf(AuthError)
    expect(error).not.toBeInstanceOf(KeyExpiredError)
    expect((error as Error).message).toBe('Authentication failed: User not found.')
    expect(credentialLog()?.meta).toMatchObject({
      keyExpiryStatus: 'unknown',
      keyExpiresAt: null,
      daysUntilKeyExpiry: null,
      accountStateSource: 'unavailable',
      // Null, not zero: no reading was taken, and an absence must not read as a
      // fresh measurement without consulting accountStateSource to tell them apart.
      accountStateAgeMs: null,
    })
    expect(String(credentialLog()?.meta?.remedy)).toContain('cannot be told apart')
  })

  it('reports no date it did not receive from the provider', async () => {
    fetchMock.mockImplementation(() => jsonResponse(keyPayload(LAPSED)))
    mockCreate.mockRejectedValue(new APIErrorCtor(401, UNKNOWN_KEY_401))

    await completeAndCatch(makeProvider())
    const meta = credentialLog()?.meta ?? {}

    const dateBearingKeys = Object.entries(meta)
      .filter(([, value]) => typeof value === 'string' && /\d{4}-\d{2}-\d{2}/.test(value))
      .map(([key]) => key)
    expect(dateBearingKeys).toEqual(['keyExpiresAt'])
    expect(meta.keyExpiresAt).toBe(LAPSED)
  })

  it('carries the account state on a live but unexpired auth failure', async () => {
    fetchMock.mockImplementation(() => jsonResponse(keyPayload(inDays(90))))
    mockCreate.mockRejectedValue(new APIErrorCtor(401, UNKNOWN_KEY_401))

    const error = await completeAndCatch(makeProvider())

    expect(error).toBeInstanceOf(AuthError)
    expect((error as AuthError).accountState?.limit).toBe(100)
    expect(credentialLog()?.meta?.keyExpiryStatus).toBe('active')
  })
})

describe('classification that must not regress', () => {
  it('leaves a moderation 403 alone: no account lookup, no credential verdict', async () => {
    mockCreate.mockRejectedValue(
      new APIErrorCtor(403, { message: 'Your input was flagged by the moderation model', code: 403 })
    )

    const error = await completeAndCatch(makeProvider())

    expect(error).toBeInstanceOf(AuthError)
    expect(error).not.toBeInstanceOf(KeyExpiredError)
    expect(fetchMock).not.toHaveBeenCalled()
    expect(credentialLog()).toBeUndefined()
  })

  it('still classifies a spend-cap 403 as a quota failure, not an expiry one', async () => {
    fetchMock.mockImplementation(() => jsonResponse(keyPayload(LAPSED)))
    mockCreate.mockRejectedValue(new APIErrorCtor(403, SPEND_CAP_403))

    const error = await completeAndCatch(makeProvider())

    expect(error).toBeInstanceOf(QuotaError)
    expect(error).not.toBeInstanceOf(AuthError)
    expect(credentialLog()).toBeUndefined()
  })

  it('still classifies a genuinely unknown credential as an auth failure', async () => {
    fetchMock.mockImplementation(() => jsonResponse({ error: UNKNOWN_KEY_401 }, false, 401))
    mockCreate.mockRejectedValue(new APIErrorCtor(401, UNKNOWN_KEY_401))

    const error = await completeAndCatch(makeProvider())

    expect(error).toBeInstanceOf(AuthError)
    expect((error as AuthError).retryable).toBe(false)
    expect((error as AuthError).status).toBe(401)
  })

  it('leaves a non-OpenRouter auth failure exactly as it was', async () => {
    mockCreate.mockRejectedValue(new APIErrorCtor(401, { message: 'Incorrect API key provided' }))

    const error = await completeAndCatch(makeProvider({ baseURL: undefined, apiKey: 'sk-test' }))

    expect(error).toBeInstanceOf(AuthError)
    expect((error as Error).message).toBe('Authentication failed: Incorrect API key provided')
    expect(fetchMock).not.toHaveBeenCalled()
    expect(credentialLog()).toBeUndefined()
  })
})

describe('the auth path must never become a new failure mode', () => {
  it('surfaces the original auth failure when the lookup rejects', async () => {
    fetchMock.mockImplementation(() => Promise.reject(new Error('getaddrinfo ENOTFOUND openrouter.ai')))
    mockCreate.mockRejectedValue(new APIErrorCtor(401, UNKNOWN_KEY_401))

    const error = await completeAndCatch(makeProvider())

    expect(error).toBeInstanceOf(AuthError)
    expect((error as Error).message).toBe('Authentication failed: User not found.')
  })

  it('surfaces the original auth failure when the lookup body is unusable', async () => {
    fetchMock.mockImplementation(() =>
      Promise.resolve({ ok: true, status: 200, json: () => Promise.reject(new SyntaxError('Unexpected token <')) })
    )
    mockCreate.mockRejectedValue(new APIErrorCtor(401, UNKNOWN_KEY_401))

    const error = await completeAndCatch(makeProvider())

    expect(error).toBeInstanceOf(AuthError)
    expect((error as Error).message).toBe('Authentication failed: User not found.')
  })

  it('surfaces the original auth failure when fetch itself throws synchronously', async () => {
    vi.stubGlobal('fetch', () => {
      throw new TypeError('fetch is not a function')
    })
    mockCreate.mockRejectedValue(new APIErrorCtor(401, UNKNOWN_KEY_401))

    const error = await completeAndCatch(makeProvider())

    expect(error).toBeInstanceOf(AuthError)
    expect((error as Error).message).toBe('Authentication failed: User not found.')
  })

  it('does not delay the auth failure past the bounded timeout when the lookup hangs', async () => {
    fetchMock.mockImplementation(
      (_url, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            reject(new Error('aborted'))
          })
        })
    )
    mockCreate.mockRejectedValue(new APIErrorCtor(401, UNKNOWN_KEY_401))

    const startedAt = Date.now()
    const error = await completeAndCatch(makeProvider({ accountLookupTimeoutMs: 100 }))

    expect(error).toBeInstanceOf(AuthError)
    expect((error as Error).message).toBe('Authentication failed: User not found.')
    expect(Date.now() - startedAt).toBeLessThan(2000)
  })

  it('puts no credential material into any log, on either path', async () => {
    fetchMock.mockImplementation(() => jsonResponse(keyPayload(LAPSED)))
    mockCreate.mockRejectedValue(new APIErrorCtor(401, { message: `Incorrect API key provided: ${API_KEY}` }))

    const error = await completeAndCatch(makeProvider())

    const everythingLogged = JSON.stringify(logger.recordedLogs)
    expect(everythingLogged).not.toContain('testkeyvalue0123456789abcdefzz')
    expect(everythingLogged).toContain('[REDACTED]')
    expect((error as Error).message).not.toContain('testkeyvalue0123456789abcdefzz')
  })
})

describe('the verdict survives the fallback chain', () => {
  it('reads as an expired key at every link, not as a bare authentication failure', async () => {
    fetchMock.mockImplementation(() => jsonResponse(keyPayload(LAPSED)))
    mockCreate.mockRejectedValue(new APIErrorCtor(401, UNKNOWN_KEY_401))

    const chain = new FallbackProvider(makeProvider(), [makeProvider({ model: 'openai/gpt-4-mini' })], logger)
    const error = await completeAndCatch(chain)

    expect(error).toBeInstanceOf(KeyExpiredError)

    const chainMessages = logger.recordedLogs
      .filter((log) => log.msg === 'Primary provider failed, attempting fallback' || log.msg === 'All providers failed')
      .map((log) => String(log.meta?.error))
    expect(chainMessages).toHaveLength(2)
    for (const message of chainMessages) {
      expect(message).toContain(`API key expired at ${LAPSED}`)
      expect(message).not.toBe('Authentication failed')
    }
    expect(logger.recordedLogs.some((log) => log.meta?.errorName === 'KeyExpiredError')).toBe(true)
  })
})
