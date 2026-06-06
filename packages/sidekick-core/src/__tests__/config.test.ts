/**
 * Unit tests for the CoreConfigSchema Zod schema.
 *
 * @see packages/sidekick-core/src/config.ts
 */

import { describe, expect, it } from 'vitest'

import { CoreConfigSchema } from '../config'

describe('daemon.cleanup config', () => {
  const base = {
    logging: { level: 'info', format: 'json', consoleEnabled: false },
    paths: { state: '.sidekick' },
    daemon: { idleTimeoutMs: 300000, shutdownTimeoutMs: 30000 },
    ipc: { connectTimeoutMs: 5000, requestTimeoutMs: 30000, maxRetries: 3, retryDelayMs: 100 },
    development: { enabled: false },
  }

  it('applies cleanup defaults when omitted', () => {
    const parsed = CoreConfigSchema.parse(base)
    expect(parsed.daemon.cleanup).toEqual({
      sessionMaxAgeDays: 7,
      logMaxAgeDays: 30,
      intervalHours: 4,
    })
  })

  it('accepts explicit cleanup overrides', () => {
    const parsed = CoreConfigSchema.parse({
      ...base,
      daemon: { ...base.daemon, cleanup: { sessionMaxAgeDays: 14, logMaxAgeDays: 60, intervalHours: 2 } },
    })
    expect(parsed.daemon.cleanup.sessionMaxAgeDays).toBe(14)
    expect(parsed.daemon.cleanup.logMaxAgeDays).toBe(60)
    expect(parsed.daemon.cleanup.intervalHours).toBe(2)
  })

  it('fills missing keys from per-field defaults on a partial cleanup override', () => {
    const parsed = CoreConfigSchema.parse({
      ...base,
      daemon: { ...base.daemon, cleanup: { intervalHours: 2 } },
    })
    expect(parsed.daemon.cleanup).toEqual({
      sessionMaxAgeDays: 7, // default
      logMaxAgeDays: 30, // default
      intervalHours: 2, // overridden
    })
  })

  it('rejects zero or negative thresholds', () => {
    expect(() =>
      CoreConfigSchema.parse({
        ...base,
        daemon: { ...base.daemon, cleanup: { sessionMaxAgeDays: 0, logMaxAgeDays: 30, intervalHours: 4 } },
      })
    ).toThrow()
  })
})
