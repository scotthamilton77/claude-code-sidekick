import { describe, it, expect } from 'vitest'
import { resolveCavemanLevel, buildCavemanDirective, CavemanModeDescriptor } from '../caveman'

describe('resolveCavemanLevel', () => {
  it('prefers the per-session level over the persistent default', () => {
    expect(resolveCavemanLevel({ level: 'ultra', source: 'cli', updatedAt: 'x' }, 'lite')).toBe('ultra')
  })
  it('falls back to the persistent default when there is no per-session state', () => {
    expect(resolveCavemanLevel(null, 'full')).toBe('full')
  })
  it('falls back to off when neither is set', () => {
    expect(resolveCavemanLevel(null, undefined)).toBe('off')
  })
})

describe('buildCavemanDirective', () => {
  it('returns level-appropriate, code-safe text', () => {
    expect(buildCavemanDirective('lite')).toMatch(/keep articles/i)
    expect(buildCavemanDirective('full')).toMatch(/drop articles/i)
    expect(buildCavemanDirective('ultra')).toMatch(/never abbreviate code symbols/i)
    for (const lvl of ['lite', 'full', 'ultra'] as const) {
      expect(buildCavemanDirective(lvl)).toMatch(/irreversible/i)
    }
  })
})

describe('CavemanModeDescriptor', () => {
  it('targets the caveman-mode.json session file with a null default', () => {
    expect(CavemanModeDescriptor.filename).toBe('caveman-mode.json')
    expect(CavemanModeDescriptor.scope).toBe('session')
    expect(CavemanModeDescriptor.defaultValue).toBeNull()
  })
})
