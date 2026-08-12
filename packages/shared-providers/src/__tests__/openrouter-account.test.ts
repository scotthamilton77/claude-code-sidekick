/**
 * OpenRouter Account State Lookup Tests
 *
 * This runs on an already-failing path, so it must never throw, never hang and
 * never invent values the API did not supply.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { MockLogger } from '@sidekick/testing-fixtures'
import { fetchOpenRouterAccountState } from '../openrouter-account'

type FetchStub = (url: string, init?: { signal?: AbortSignal }) => Promise<unknown>

let logger: MockLogger

beforeEach(() => {
  logger = new MockLogger()
})

afterEach(() => {
  vi.unstubAllGlobals()
})

function stubFetch(impl: FetchStub): ReturnType<typeof vi.fn<FetchStub>> {
  const mock = vi.fn<FetchStub>(impl)
  vi.stubGlobal('fetch', mock)
  return mock
}

function jsonResponse(body: unknown, ok = true, status = 200): Promise<unknown> {
  return Promise.resolve({ ok, status, json: () => Promise.resolve(body) })
}

/** Live shape of GET /api/v1/key, captured 2026-08-12. */
const LIVE_KEY_PAYLOAD = {
  data: {
    limit: 100,
    limit_reset: 'weekly',
    limit_remaining: 54.68124079,
    usage: 259.892846369,
    usage_daily: 0.00389875,
    usage_weekly: 45.31875921,
    usage_monthly: 200.033194398,
    is_free_tier: false,
    expires_at: '2026-08-15T05:20:12.204Z',
  },
}

describe('fetchOpenRouterAccountState', () => {
  it('maps the live response shape, keeping the reset cadence verbatim', async () => {
    stubFetch(() => jsonResponse(LIVE_KEY_PAYLOAD))

    const state = await fetchOpenRouterAccountState('sk-or-test', { logger })

    expect(state).toEqual({
      limit: 100,
      limitRemaining: 54.68124079,
      limitResetCadence: 'weekly',
      usage: 259.892846369,
      usageDaily: 0.00389875,
      usageWeekly: 45.31875921,
      usageMonthly: 200.033194398,
      expiresAt: '2026-08-15T05:20:12.204Z',
      isFreeTier: false,
    })
  })

  it('reports null for fields the API omits rather than inventing them', async () => {
    stubFetch(() => jsonResponse({ data: { limit: null, limit_reset: null, usage: 12 } }))

    const state = await fetchOpenRouterAccountState('sk-or-test', { logger })

    expect(state).toEqual({
      limit: null,
      limitRemaining: null,
      limitResetCadence: null,
      usage: 12,
      usageDaily: null,
      usageWeekly: null,
      usageMonthly: null,
      expiresAt: null,
      isFreeTier: null,
    })
  })

  it('derives the endpoint from the provider baseURL', async () => {
    const mock = stubFetch(() => jsonResponse({ data: {} }))

    await fetchOpenRouterAccountState('sk-or-test', { baseURL: 'https://openrouter.ai/api/v1/', logger })

    expect(mock.mock.calls[0]?.[0]).toBe('https://openrouter.ai/api/v1/key')
  })

  it('never sends the key anywhere but the Authorization header, and never logs it', async () => {
    const mock = stubFetch(() => jsonResponse({ data: {} }))

    await fetchOpenRouterAccountState('sk-or-supersecret-value', { logger })

    expect(mock.mock.calls[0]?.[0]).not.toContain('supersecret')
    expect(JSON.stringify(logger.recordedLogs)).not.toContain('supersecret')
  })

  it('returns null on a non-2xx response', async () => {
    stubFetch(() => jsonResponse({}, false, 401))

    expect(await fetchOpenRouterAccountState('sk-or-test', { logger })).toBeNull()
  })

  it('returns null when the payload has no data object', async () => {
    stubFetch(() => jsonResponse({ nope: true }))

    expect(await fetchOpenRouterAccountState('sk-or-test', { logger })).toBeNull()
  })

  it('returns null when the body cannot be parsed', async () => {
    stubFetch(() =>
      Promise.resolve({
        ok: true,
        status: 200,
        json: () => Promise.reject(new SyntaxError('Unexpected token < in JSON')),
      })
    )

    expect(await fetchOpenRouterAccountState('sk-or-test', { logger })).toBeNull()
  })

  it('returns null instead of throwing when the request fails', async () => {
    stubFetch(() => Promise.reject(new Error('getaddrinfo ENOTFOUND openrouter.ai')))

    expect(await fetchOpenRouterAccountState('sk-or-test', { logger })).toBeNull()
    expect(logger.recordedLogs.some((log) => log.level === 'warn')).toBe(true)
  })

  it('returns null within the bounded timeout when the request hangs', async () => {
    stubFetch(
      (_url, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            reject(new Error('aborted'))
          })
        })
    )

    const startedAt = Date.now()
    expect(await fetchOpenRouterAccountState('sk-or-test', { timeoutMs: 100, logger })).toBeNull()
    expect(Date.now() - startedAt).toBeLessThan(2000)
  })
})
