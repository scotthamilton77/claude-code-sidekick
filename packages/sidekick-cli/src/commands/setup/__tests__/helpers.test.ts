/**
 * Tests for helpers.ts — shared setup helper functions.
 */

import { describe, it, expect } from 'vitest'
import { classifyStatusLine } from '../helpers.js'

describe('classifyStatusLine', () => {
  it('returns "none" when existing is undefined', () => {
    expect(classifyStatusLine(undefined)).toBe('none')
  })

  it('returns "none" when existing has no command', () => {
    expect(classifyStatusLine({})).toBe('none')
  })

  it('returns "dev-mode" when command includes dev-sidekick', () => {
    expect(classifyStatusLine({ command: '/path/to/dev-sidekick statusline' })).toBe('dev-mode')
  })

  it('returns "sidekick" when command includes @scotthamilton77/sidekick', () => {
    expect(classifyStatusLine({ command: 'npx @scotthamilton77/sidekick statusline --project-dir=$CLAUDE_PROJECT_DIR' })).toBe('sidekick')
  })

  it('returns "sidekick" when command includes "sidekick statusline"', () => {
    expect(classifyStatusLine({ command: 'sidekick statusline --some-flag' })).toBe('sidekick')
  })

  it('returns "foreign" when command is unrecognized', () => {
    expect(classifyStatusLine({ command: 'some-other-tool statusline' })).toBe('foreign')
  })
})
