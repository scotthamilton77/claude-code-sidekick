/**
 * Error Class Contract Tests
 *
 * Every provider error must keep the upstream detail retrievable rather than
 * flattening it into a fixed string, and every class must stay catchable as
 * ProviderError.
 */

import { describe, it, expect } from 'vitest'
import {
  ProviderError,
  RateLimitError,
  AuthError,
  KeyExpiredError,
  QuotaError,
  TimeoutError,
  MalformedResponseError,
  type AccountLimitState,
} from '../index'

const accountState: AccountLimitState = {
  limit: 100,
  limitRemaining: 54.68124079,
  limitResetCadence: 'weekly',
  usage: 259.892846369,
  usageDaily: 0.00389875,
  usageWeekly: 45.31875921,
  usageMonthly: 200.033194398,
  expiresAt: '2026-08-15T05:20:12.204Z',
  isFreeTier: false,
}

describe('provider error classes', () => {
  describe('upstream detail preservation', () => {
    it('AuthError keeps the upstream message in both the message and providerMessage', () => {
      const err = new AuthError('openrouter', new Error('No auth credentials found'))

      expect(err.providerMessage).toBe('No auth credentials found')
      expect(err.message).toContain('No auth credentials found')
      expect(err.message).not.toBe('Authentication failed')
    })

    it('AuthError prefers an explicit providerMessage over the cause message', () => {
      const err = new AuthError('openrouter', new Error('403 wrapped'), 'User not found')

      expect(err.providerMessage).toBe('User not found')
      expect(err.message).toContain('User not found')
    })

    it('AuthError still reads as an authentication failure when no detail is available', () => {
      const err = new AuthError('openai')

      expect(err.message).toBe('Authentication failed')
      expect(err.providerMessage).toBeUndefined()
    })

    it('RateLimitError keeps the upstream message and stays retryable', () => {
      const err = new RateLimitError('openrouter', 60, new Error('Too many requests, slow down'))

      expect(err.providerMessage).toBe('Too many requests, slow down')
      expect(err.message).toContain('Too many requests, slow down')
      expect(err.message).not.toBe('Rate limit exceeded')
      expect(err.retryAfter).toBe(60)
      expect(err.retryable).toBe(true)
    })

    it('TimeoutError keeps the upstream message and stays retryable', () => {
      const err = new TimeoutError('openrouter', new Error('socket hang up'))

      expect(err.providerMessage).toBe('socket hang up')
      expect(err.message).toContain('socket hang up')
      expect(err.retryable).toBe(true)
    })

    it('MalformedResponseError keeps preserving its provider message', () => {
      const err = new MalformedResponseError('openrouter', 'bad_gateway', 'upstream returned nothing')

      expect(err.providerMessage).toBe('upstream returned nothing')
      expect(err.message).toContain('upstream returned nothing')
    })
  })

  describe('QuotaError', () => {
    it('is a non-retryable ProviderError carrying the upstream detail and status', () => {
      const err = new QuotaError(
        'openrouter',
        'Key limit exceeded (monthly limit).',
        403,
        new Error('403 Key limit exceeded (monthly limit).')
      )

      expect(err).toBeInstanceOf(ProviderError)
      expect(err.name).toBe('QuotaError')
      expect(err.retryable).toBe(false)
      expect(err.status).toBe(403)
      expect(err.providerMessage).toBe('Key limit exceeded (monthly limit).')
      expect(err.message).toContain('Key limit exceeded (monthly limit).')
    })

    it('never describes itself as an authentication failure', () => {
      const err = new QuotaError('openrouter', 'Insufficient credits.', 402)

      expect(err.message).not.toContain('Authentication failed')
    })

    it('withAccountState returns a copy carrying the account state and the same message', () => {
      const err = new QuotaError('openrouter', 'Insufficient credits.', 402)
      const enriched = err.withAccountState(accountState)

      expect(enriched).not.toBe(err)
      expect(enriched).toBeInstanceOf(QuotaError)
      expect(enriched.message).toBe(err.message)
      expect(enriched.status).toBe(402)
      expect(enriched.providerMessage).toBe('Insufficient credits.')
      expect(enriched.accountState).toEqual(accountState)
      expect(err.accountState).toBeUndefined()
    })
  })

  describe('catchability', () => {
    it('every provider error class is still catchable as ProviderError', () => {
      const errors = [
        new ProviderError('boom', 'p', false),
        new RateLimitError('p'),
        new AuthError('p'),
        new QuotaError('p'),
        new TimeoutError('p'),
        new MalformedResponseError('p'),
      ]

      for (const err of errors) {
        expect(err).toBeInstanceOf(ProviderError)
        expect(err).toBeInstanceOf(Error)
      }
    })

    it('QuotaError is not an AuthError and AuthError is not a QuotaError', () => {
      expect(new QuotaError('p')).not.toBeInstanceOf(AuthError)
      expect(new AuthError('p')).not.toBeInstanceOf(QuotaError)
    })
  })

  describe('KeyExpiredError', () => {
    it('states the provider-reported expiry in the message, where a bare auth failure said nothing', () => {
      const err = new KeyExpiredError('openrouter', '2026-08-15T05:20:12.204Z', 'User not found.')

      expect(err.message).toBe('API key expired at 2026-08-15T05:20:12.204Z: User not found.')
      expect(err.expiresAt).toBe('2026-08-15T05:20:12.204Z')
      expect(err.message).not.toContain('Authentication failed')
    })

    it('still reads as an expiry when the provider offered no words of its own', () => {
      const err = new KeyExpiredError('openrouter', '2026-08-15T05:20:12.204Z')

      expect(err.message).toBe('API key expired at 2026-08-15T05:20:12.204Z')
    })

    it('remains an AuthError, so callers that refuse to retry auth failures still refuse', () => {
      const err = new KeyExpiredError('openrouter', '2026-08-15T05:20:12.204Z', 'User not found.', undefined, 401)

      expect(err).toBeInstanceOf(KeyExpiredError)
      expect(err).toBeInstanceOf(AuthError)
      expect(err).toBeInstanceOf(ProviderError)
      expect(err.retryable).toBe(false)
      expect(err.name).toBe('KeyExpiredError')
      expect(err.status).toBe(401)
    })

    it('is not produced by a plain AuthError, so a wrong key never reads as a lapsed one', () => {
      expect(new AuthError('openrouter', undefined, 'User not found.', 401)).not.toBeInstanceOf(KeyExpiredError)
    })

    it('redacts a credential the provider echoed back, exactly as AuthError does', () => {
      const err = new KeyExpiredError(
        'openrouter',
        '2026-08-15T05:20:12.204Z',
        'Incorrect API key provided: sk-or-v1-0123456789abcdef0123456789abcdef'
      )

      expect(err.message).not.toContain('0123456789abcdef0123456789abcdef')
      expect(err.message).toContain('[REDACTED]')
      expect(err.message).toContain('API key expired at 2026-08-15T05:20:12.204Z')
    })

    it('keeps its class when enriched with account state', () => {
      const enriched = new KeyExpiredError(
        'openrouter',
        '2026-08-15T05:20:12.204Z',
        'User not found.'
      ).withAccountState(accountState)

      expect(enriched).toBeInstanceOf(KeyExpiredError)
      expect(enriched.expiresAt).toBe('2026-08-15T05:20:12.204Z')
      expect(enriched.accountState).toEqual(accountState)
      expect(enriched.message).toBe('API key expired at 2026-08-15T05:20:12.204Z: User not found.')
    })
  })

  describe('AuthError account state', () => {
    it('withAccountState returns a copy carrying the state and the same message', () => {
      const err = new AuthError('openrouter', undefined, 'User not found.', 401)
      const enriched = err.withAccountState(accountState)

      expect(enriched).not.toBe(err)
      expect(enriched).toBeInstanceOf(AuthError)
      expect(enriched).not.toBeInstanceOf(KeyExpiredError)
      expect(enriched.message).toBe(err.message)
      expect(enriched.status).toBe(401)
      expect(enriched.accountState).toEqual(accountState)
      expect(err.accountState).toBeUndefined()
    })
  })

  describe('secret redaction', () => {
    it('redacts a key-shaped token from a preserved upstream message', () => {
      const err = new AuthError(
        'openai',
        new Error('Incorrect API key provided: sk-or-v1-0123456789abcdef0123456789abcdef')
      )

      expect(err.message).not.toContain('0123456789abcdef0123456789abcdef')
      expect(err.providerMessage).not.toContain('0123456789abcdef0123456789abcdef')
      expect(err.message).toContain('[REDACTED]')
      expect(err.message).toContain('Incorrect API key provided')
    })

    it('leaves ordinary upstream text untouched', () => {
      const err = new QuotaError(
        'openrouter',
        'Key limit exceeded (monthly limit). Manage it using https://openrouter.ai/keys'
      )

      expect(err.providerMessage).toBe('Key limit exceeded (monthly limit). Manage it using https://openrouter.ai/keys')
    })
  })
})
