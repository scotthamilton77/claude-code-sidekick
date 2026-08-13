/**
 * OpenAI Native Provider - OpenRouter `reasoning` Parameter Tests
 *
 * Tests for the new `reasoning?: boolean` profile field flowing through
 * OpenAINativeProvider.complete() into OpenRouter's `reasoning.enabled`
 * request body field.
 *
 * @see https://openrouter.ai/docs/use-cases/reasoning-tokens
 * Pattern modeled on openai-native-routing.test.ts (provider allowlist/blocklist).
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { createLogManager } from '@sidekick/core'
import { OpenAINativeProvider } from '../providers/openai-native'
import { accountStateMemory } from '../account-state-memory'

// Mock the OpenAI client (constructor mock — must use `function`, not arrow)
vi.mock('openai', () => {
  return {
    default: vi.fn().mockImplementation(function () {
      return {
        chat: {
          completions: {
            create: vi.fn().mockResolvedValue({
              choices: [{ message: { content: 'test response' } }],
              model: 'test-model',
              usage: { prompt_tokens: 10, completion_tokens: 20 },
            }),
          },
        },
      }
    }),
  }
})

const logger = createLogManager({
  destinations: { console: { enabled: false } },
}).getLogger()

describe('OpenAINativeProvider - OpenRouter reasoning parameter', () => {
  let mockCreate: ReturnType<typeof vi.fn>

  beforeEach(async () => {
    const OpenAI = (await import('openai')).default
    vi.mocked(OpenAI).mockClear()
    mockCreate = vi.fn().mockResolvedValue({
      choices: [{ message: { content: 'test response' } }],
      model: 'test-model',
      usage: { prompt_tokens: 10, completion_tokens: 20 },
    })
    vi.mocked(OpenAI).mockImplementation(function () {
      return {
        chat: {
          completions: {
            create: mockCreate,
          },
        },
      } as any
    })

    // A successful OpenRouter completion schedules a key-expiry check against
    // GET /api/v1/key. Stubbed so this suite never reaches the network, and
    // cleared so its throttle state cannot leak between tests.
    accountStateMemory.clear()
    vi.stubGlobal(
      'fetch',
      vi.fn(() => Promise.resolve({ ok: false, status: 401, json: () => Promise.resolve({}) }))
    )
  })

  afterEach(() => {
    vi.clearAllMocks()
    vi.unstubAllGlobals()
  })

  describe('reasoning on OpenRouter', () => {
    it('includes reasoning: { enabled: false } when reasoning=false on openrouter', async () => {
      const provider = new OpenAINativeProvider(
        {
          apiKey: 'test-key',
          baseURL: 'https://openrouter.ai/api/v1',
          model: 'mistralai/mistral-small-2603',
          reasoning: false,
        },
        logger
      )

      await provider.complete({ messages: [{ role: 'user', content: 'test' }] })

      expect(mockCreate).toHaveBeenCalledWith(
        expect.objectContaining({
          reasoning: { enabled: false },
        })
      )
    })

    it('includes reasoning: { enabled: true } when reasoning=true on openrouter', async () => {
      const provider = new OpenAINativeProvider(
        {
          apiKey: 'test-key',
          baseURL: 'https://openrouter.ai/api/v1',
          model: 'mistralai/mistral-small-2603',
          reasoning: true,
        },
        logger
      )

      await provider.complete({ messages: [{ role: 'user', content: 'test' }] })

      expect(mockCreate).toHaveBeenCalledWith(
        expect.objectContaining({
          reasoning: { enabled: true },
        })
      )
    })

    it('omits reasoning entirely when the field is not set', async () => {
      const provider = new OpenAINativeProvider(
        {
          apiKey: 'test-key',
          baseURL: 'https://openrouter.ai/api/v1',
          model: 'google/gemini-2.5-flash-lite',
          // no reasoning field
        },
        logger
      )

      await provider.complete({ messages: [{ role: 'user', content: 'test' }] })

      const callArgs = mockCreate.mock.calls[0][0]
      expect(callArgs).not.toHaveProperty('reasoning')
    })
  })

  describe('reasoning on non-OpenRouter providers', () => {
    it('does NOT include reasoning when provider id is openai (non-openrouter)', async () => {
      // baseURL omitted → provider id resolves to 'openai'.
      // Even if reasoning is set, it must be dropped for non-openrouter providers.
      const provider = new OpenAINativeProvider(
        {
          apiKey: 'test-key',
          model: 'gpt-4',
          reasoning: true,
        },
        logger
      )

      await provider.complete({ messages: [{ role: 'user', content: 'test' }] })

      const callArgs = mockCreate.mock.calls[0][0]
      expect(callArgs).not.toHaveProperty('reasoning')
    })
  })
})
