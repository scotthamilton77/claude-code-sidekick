import { describe, it, expect } from 'vitest'
import { decoratePersonaName } from '../statusline-service'

describe('decoratePersonaName', () => {
  it('leaves the name unchanged when caveman is off', () => {
    expect(decoratePersonaName('GLaDOS', 'off')).toBe('GLaDOS')
  })
  it('renders full as bare (caveman)', () => {
    expect(decoratePersonaName('GLaDOS', 'full')).toBe('GLaDOS (caveman)')
  })
  it('renders lite/ultra with the level suffix', () => {
    expect(decoratePersonaName('GLaDOS', 'lite')).toBe('GLaDOS (caveman-lite)')
    expect(decoratePersonaName('GLaDOS', 'ultra')).toBe('GLaDOS (caveman-ultra)')
  })
  it('renders a bare caveman tag when no persona is selected', () => {
    expect(decoratePersonaName('', 'ultra')).toBe('caveman-ultra')
    expect(decoratePersonaName('', 'full')).toBe('caveman')
  })
})
