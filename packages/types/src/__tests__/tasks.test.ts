import { describe, it, expect } from 'vitest'
import { CleanupPayloadSchema } from '../tasks.js'

describe('CleanupPayloadSchema', () => {
  it('accepts logMaxAgeMs', () => {
    const parsed = CleanupPayloadSchema.parse({ maxAgeMs: 1000, logMaxAgeMs: 2000, dryRun: true })
    expect(parsed.logMaxAgeMs).toBe(2000)
  })

  it('treats logMaxAgeMs as optional', () => {
    const parsed = CleanupPayloadSchema.parse({})
    expect(parsed.logMaxAgeMs).toBeUndefined()
  })
})
