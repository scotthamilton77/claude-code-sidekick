import { describe, it, expect, vi } from 'vitest'
import { createLogManager } from '@sidekick/core'
import { FallbackProvider, ProviderError, type LLMProvider, type LLMRequest } from '../index'
import { MalformedResponseError } from '../errors'

const logger = createLogManager({
  destinations: { console: { enabled: false } },
}).getLogger()

describe('FallbackProvider', () => {
  const mockRequest: LLMRequest = {
    messages: [{ role: 'user', content: 'test' }],
  }

  const successResponse = {
    content: 'Success',
    model: 'test-model',
    rawResponse: { status: 200, body: '{}' },
  }

  it('returns primary provider response on success', async () => {
    const primary: LLMProvider = {
      id: 'primary',
      complete: vi.fn().mockResolvedValue(successResponse),
    }

    const fallback: LLMProvider = {
      id: 'fallback',
      complete: vi.fn().mockResolvedValue(successResponse),
    }

    const provider = new FallbackProvider(primary, [fallback], logger)
    const result = await provider.complete(mockRequest)

    expect(result).toEqual(successResponse)
    expect(primary.complete).toHaveBeenCalledTimes(1)
    expect(fallback.complete).not.toHaveBeenCalled()
  })

  it('falls back to secondary provider when primary fails', async () => {
    const primaryError = new ProviderError('Primary failed', 'primary', true)
    const primary: LLMProvider = {
      id: 'primary',
      complete: vi.fn().mockRejectedValue(primaryError),
    }

    const fallback: LLMProvider = {
      id: 'fallback',
      complete: vi.fn().mockResolvedValue(successResponse),
    }

    const provider = new FallbackProvider(primary, [fallback], logger)
    const result = await provider.complete(mockRequest)

    expect(result).toEqual(successResponse)
    expect(primary.complete).toHaveBeenCalledTimes(1)
    expect(fallback.complete).toHaveBeenCalledTimes(1)
  })

  it('tries all fallbacks in order', async () => {
    const primaryError = new ProviderError('Primary failed', 'primary', true)
    const primary: LLMProvider = {
      id: 'primary',
      complete: vi.fn().mockRejectedValue(primaryError),
    }

    const fallback1: LLMProvider = {
      id: 'fallback1',
      complete: vi.fn().mockRejectedValue(new ProviderError('Fallback1 failed', 'fallback1', true)),
    }

    const fallback2: LLMProvider = {
      id: 'fallback2',
      complete: vi.fn().mockResolvedValue(successResponse),
    }

    const provider = new FallbackProvider(primary, [fallback1, fallback2], logger)
    const result = await provider.complete(mockRequest)

    expect(result).toEqual(successResponse)
    expect(primary.complete).toHaveBeenCalledTimes(1)
    expect(fallback1.complete).toHaveBeenCalledTimes(1)
    expect(fallback2.complete).toHaveBeenCalledTimes(1)
  })

  it('throws original error when all providers fail', async () => {
    const primaryError = new ProviderError('Primary failed', 'primary', true)
    const primary: LLMProvider = {
      id: 'primary',
      complete: vi.fn().mockRejectedValue(primaryError),
    }

    const fallback: LLMProvider = {
      id: 'fallback',
      complete: vi.fn().mockRejectedValue(new ProviderError('Fallback failed', 'fallback', true)),
    }

    const provider = new FallbackProvider(primary, [fallback], logger)

    await expect(provider.complete(mockRequest)).rejects.toThrow('Primary failed')
    expect(primary.complete).toHaveBeenCalledTimes(1)
    expect(fallback.complete).toHaveBeenCalledTimes(1)
  })

  it('handles empty fallback array', async () => {
    const primaryError = new ProviderError('Primary failed', 'primary', true)
    const primary: LLMProvider = {
      id: 'primary',
      complete: vi.fn().mockRejectedValue(primaryError),
    }

    const provider = new FallbackProvider(primary, [], logger)

    await expect(provider.complete(mockRequest)).rejects.toThrow('Primary failed')
    expect(primary.complete).toHaveBeenCalledTimes(1)
  })

  describe('non-Error rejections', () => {
    /**
     * A provider is free to reject with anything. Propagating that value
     * unchanged hands the caller something with no message and no stack, which
     * defeats the point of a wrapper whose job is to carry the cause outward.
     */
    const rejectingPrimary = (value: unknown): LLMProvider => ({
      id: 'primary',
      complete: vi.fn().mockRejectedValue(value),
    })

    it('throws an Error carrying the detail when the primary rejects with a string', async () => {
      const provider = new FallbackProvider(rejectingPrimary('upstream exploded'), [], logger)

      const error = await provider.complete(mockRequest).catch((e: unknown) => e)

      expect(error).toBeInstanceOf(Error)
      expect((error as Error).message).toContain('upstream exploded')
    })

    it('throws an Error carrying the detail when the primary rejects with an object', async () => {
      const provider = new FallbackProvider(rejectingPrimary({ code: 'ECONNRESET', attempt: 2 }), [], logger)

      const error = await provider.complete(mockRequest).catch((e: unknown) => e)

      expect(error).toBeInstanceOf(Error)
      expect((error as Error).message).toContain('ECONNRESET')
    })

    it('throws an Error when the primary rejects with undefined', async () => {
      const provider = new FallbackProvider(rejectingPrimary(undefined), [], logger)

      const error = await provider.complete(mockRequest).catch((e: unknown) => e)

      expect(error).toBeInstanceOf(Error)
      expect((error as Error).message.length).toBeGreaterThan(0)
    })

    it('passes a real Error through unchanged, preserving its identity', async () => {
      const original = new ProviderError('Primary failed', 'primary', true)
      const provider = new FallbackProvider(rejectingPrimary(original), [], logger)

      const error = await provider.complete(mockRequest).catch((e: unknown) => e)

      expect(error).toBe(original)
    })
  })

  describe('fallback tracking', () => {
    it('tracks lastUsedProviderId as primary on primary success', async () => {
      const primary: LLMProvider = {
        id: 'primary',
        complete: vi.fn().mockResolvedValue(successResponse),
      }

      const fallback: LLMProvider = {
        id: 'fallback',
        complete: vi.fn().mockResolvedValue(successResponse),
      }

      const provider = new FallbackProvider(primary, [fallback], logger)
      await provider.complete(mockRequest)

      expect(provider.lastUsedProviderId).toBe('primary')
      expect(provider.fallbackWasUsed).toBe(false)
    })

    it('tracks fallbackWasUsed and lastUsedProviderId on fallback', async () => {
      const primaryError = new ProviderError('Primary failed', 'primary', true)
      const primary: LLMProvider = {
        id: 'primary',
        complete: vi.fn().mockRejectedValue(primaryError),
      }

      const fallback: LLMProvider = {
        id: 'fallback',
        complete: vi.fn().mockResolvedValue(successResponse),
      }

      const provider = new FallbackProvider(primary, [fallback], logger)
      await provider.complete(mockRequest)

      expect(provider.lastUsedProviderId).toBe('fallback')
      expect(provider.fallbackWasUsed).toBe(true)
    })

    it('tracks second fallback when first fallback also fails', async () => {
      const primaryError = new ProviderError('Primary failed', 'primary', true)
      const primary: LLMProvider = {
        id: 'primary',
        complete: vi.fn().mockRejectedValue(primaryError),
      }

      const fallback1: LLMProvider = {
        id: 'fallback1',
        complete: vi.fn().mockRejectedValue(new ProviderError('Fallback1 failed', 'fallback1', true)),
      }

      const fallback2: LLMProvider = {
        id: 'fallback2',
        complete: vi.fn().mockResolvedValue(successResponse),
      }

      const provider = new FallbackProvider(primary, [fallback1, fallback2], logger)
      await provider.complete(mockRequest)

      expect(provider.lastUsedProviderId).toBe('fallback2')
      expect(provider.fallbackWasUsed).toBe(true)
    })

    it('resets tracking state on new request', async () => {
      const primaryError = new ProviderError('Primary failed', 'primary', true)
      let primaryShouldFail = true

      const primary: LLMProvider = {
        id: 'primary',
        complete: vi.fn().mockImplementation(() => {
          if (primaryShouldFail) {
            return Promise.reject(primaryError)
          }
          return Promise.resolve(successResponse)
        }),
      }

      const fallback: LLMProvider = {
        id: 'fallback',
        complete: vi.fn().mockResolvedValue(successResponse),
      }

      const provider = new FallbackProvider(primary, [fallback], logger)

      // First request: primary fails, fallback succeeds
      await provider.complete(mockRequest)
      expect(provider.lastUsedProviderId).toBe('fallback')
      expect(provider.fallbackWasUsed).toBe(true)

      // Second request: primary succeeds
      primaryShouldFail = false
      await provider.complete(mockRequest)
      expect(provider.lastUsedProviderId).toBe('primary')
      expect(provider.fallbackWasUsed).toBe(false)
    })

    it('has null lastUsedProviderId when all providers fail', async () => {
      const primaryError = new ProviderError('Primary failed', 'primary', true)
      const primary: LLMProvider = {
        id: 'primary',
        complete: vi.fn().mockRejectedValue(primaryError),
      }

      const fallback: LLMProvider = {
        id: 'fallback',
        complete: vi.fn().mockRejectedValue(new ProviderError('Fallback failed', 'fallback', true)),
      }

      const provider = new FallbackProvider(primary, [fallback], logger)

      await expect(provider.complete(mockRequest)).rejects.toThrow('Primary failed')
      expect(provider.lastUsedProviderId).toBe(null)
      expect(provider.fallbackWasUsed).toBe(false)
    })
  })
})

describe('FallbackProvider - MalformedResponseError triggers fallback', () => {
  const mockRequest: LLMRequest = {
    messages: [{ role: 'user', content: 'test' }],
  }

  const fallbackResponse = {
    content: 'Fallback succeeded',
    model: 'fallback-model',
    rawResponse: { status: 200, body: '{}' },
  }

  it('invokes fallback provider when primary throws MalformedResponseError', async () => {
    const malformedError = new MalformedResponseError('openrouter', 'rate_exceeded', 'Too many')

    const primary: LLMProvider = {
      id: 'primary',
      complete: vi.fn().mockRejectedValue(malformedError),
    }

    const fallback: LLMProvider = {
      id: 'fallback',
      complete: vi.fn().mockResolvedValue(fallbackResponse),
    }

    const provider = new FallbackProvider(primary, [fallback], logger)
    const result = await provider.complete(mockRequest)

    expect(result).toEqual(fallbackResponse)
    expect(primary.complete).toHaveBeenCalledTimes(1)
    expect(fallback.complete).toHaveBeenCalledTimes(1)
    expect(provider.fallbackWasUsed).toBe(true)
  })
})
