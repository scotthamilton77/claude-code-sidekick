import { describe, it, expect } from 'vitest'
import { StatuslineConfigSchema, DEFAULT_STATUSLINE_CONFIG } from '../types.js'

describe('StatuslineConfig devIndicator', () => {
  it('default config carries a devIndicator with enabled + label', () => {
    expect(DEFAULT_STATUSLINE_CONFIG.devIndicator).toEqual({ enabled: true, label: '🛠 dev' })
  })
  it('schema fills devIndicator default when omitted', () => {
    const parsed = StatuslineConfigSchema.parse({ ...DEFAULT_STATUSLINE_CONFIG, devIndicator: undefined })
    expect(parsed.devIndicator.enabled).toBe(true)
    expect(parsed.devIndicator.label).toBe('🛠 dev')
  })
})
