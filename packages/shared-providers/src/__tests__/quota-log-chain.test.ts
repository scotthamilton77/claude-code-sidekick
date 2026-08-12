/**
 * Quota Log Chain Test
 *
 * End-to-end proof that a spend-cap failure survives the fallback wrapper as
 * what it is. Before this fix the whole chain read 'Authentication failed':
 *
 *   {"error":"Authentication failed","msg":"Primary provider failed, attempting fallback"}
 *   {"error":"AuthError: Authentication failed","msg":"LLM call failed"}
 *
 * (verbatim from sidekickd.158.log during the 2026-08-11 outage).
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { MockLogger } from '@sidekick/testing-fixtures'
import { FallbackProvider, OpenAINativeProvider, QuotaError } from '../index'
import OpenAI from 'openai'

const mockCreate = vi.fn()

vi.mock('openai', () => {
  const MockOpenAI = vi.fn().mockImplementation(function () {
    return { chat: { completions: { create: mockCreate } } }
  })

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

const SPEND_CAP_MESSAGE =
  'Key limit exceeded (monthly limit). Manage it using https://openrouter.ai/workspaces/default/keys/8706d01f98561977799fa7ac3464e4c8f349c698259a190f23be902bf1020aca'

let logger: MockLogger

beforeEach(() => {
  mockCreate.mockClear()
  logger = new MockLogger()
  const accountPayload = {
    data: {
      limit: 100,
      limit_reset: 'weekly',
      limit_remaining: 0,
      usage: 259.89,
      usage_daily: 0.003,
      usage_weekly: 100,
      usage_monthly: 200.03,
      is_free_tier: false,
      expires_at: '2026-08-15T05:20:12.204Z',
    },
  }
  vi.stubGlobal('fetch', () => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(accountPayload) }))
})

// Vitest's per-file isolation contains a stubbed global today, but that is an
// unconfigured default: turn isolation off for speed and the stub outlives the file.
afterEach(() => {
  vi.unstubAllGlobals()
})

describe('quota failure log chain', () => {
  it('never says "Authentication failed" anywhere in the chain, and names the real cause', async () => {
    mockCreate.mockRejectedValue(new APIErrorCtor(403, { message: SPEND_CAP_MESSAGE, code: 403 }))

    const primary = new OpenAINativeProvider(
      { apiKey: 'sk-or-test', baseURL: 'https://openrouter.ai/api/v1', model: 'openai/gpt-4' },
      logger
    )
    const secondary = new OpenAINativeProvider(
      { apiKey: 'sk-or-test', baseURL: 'https://openrouter.ai/api/v1', model: 'openai/gpt-4-mini' },
      logger
    )

    const error = await new FallbackProvider(primary, [secondary], logger)
      .complete({ messages: [{ role: 'user', content: 'hi' }] })
      .catch((e: unknown) => e)

    expect(error).toBeInstanceOf(QuotaError)

    const chain = JSON.stringify(logger.recordedLogs)
    expect(chain).not.toContain('Authentication failed')
    expect(chain).toContain('Key limit exceeded (monthly limit)')
    expect(chain).toContain('QuotaError')

    // The rendering used by the session-summary handler must not read as an auth failure either.
    expect(String(error)).not.toContain('Authentication failed')
    expect(String(error)).toContain('QuotaError')
    expect(String(error)).toContain('Key limit exceeded (monthly limit)')
  })

  it('records the cause on every fallback log site, including the final all-failed log', async () => {
    mockCreate.mockRejectedValue(new APIErrorCtor(403, { message: SPEND_CAP_MESSAGE, code: 403 }))

    const primary = new OpenAINativeProvider(
      { apiKey: 'sk-or-test', baseURL: 'https://openrouter.ai/api/v1', model: 'openai/gpt-4' },
      logger
    )
    const secondary = new OpenAINativeProvider(
      { apiKey: 'sk-or-test', baseURL: 'https://openrouter.ai/api/v1', model: 'openai/gpt-4-mini' },
      logger
    )

    await new FallbackProvider(primary, [secondary], logger)
      .complete({ messages: [{ role: 'user', content: 'hi' }] })
      .catch(() => undefined)

    const byMsg = (msg: string): Record<string, unknown> | undefined =>
      logger.recordedLogs.find((log) => log.msg === msg)?.meta

    expect(byMsg('Primary provider failed, attempting fallback')).toMatchObject({
      errorName: 'QuotaError',
      retryable: false,
    })
    expect(String(byMsg('Primary provider failed, attempting fallback')?.error)).toContain('Key limit exceeded')

    expect(byMsg('Fallback provider failed')).toMatchObject({ errorName: 'QuotaError' })

    expect(byMsg('All providers failed')).toMatchObject({ errorName: 'QuotaError' })
    expect(String(byMsg('All providers failed')?.error)).toContain('Key limit exceeded')
  })
})
