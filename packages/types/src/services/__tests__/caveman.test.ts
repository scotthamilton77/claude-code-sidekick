import { describe, it, expect } from 'vitest'
import { CavemanModeStateSchema, CAVEMAN_LEVELS } from '../caveman'

describe('CavemanModeStateSchema', () => {
  it('accepts every valid level', () => {
    for (const level of CAVEMAN_LEVELS) {
      const parsed = CavemanModeStateSchema.parse({
        level,
        source: 'cli',
        updatedAt: '2026-06-13T00:00:00.000Z',
      })
      expect(parsed.level).toBe(level)
    }
  })

  it('rejects an unknown level', () => {
    expect(() =>
      CavemanModeStateSchema.parse({ level: 'mega', source: 'cli', updatedAt: '2026-06-13T00:00:00.000Z' })
    ).toThrow()
  })

  it('rejects an unknown source', () => {
    expect(() =>
      CavemanModeStateSchema.parse({ level: 'full', source: 'telepathy', updatedAt: '2026-06-13T00:00:00.000Z' })
    ).toThrow()
  })
})
