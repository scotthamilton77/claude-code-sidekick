/**
 * Tests for Formatter — specifically the {devMode} token rendering
 */

import { describe, it, expect } from 'vitest'
import { Formatter } from '../formatter.js'
import { DEFAULT_STATUSLINE_CONFIG } from '../types.js'
import type { StatuslineViewModel } from '../types.js'

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

function makeViewModel(overrides: Partial<StatuslineViewModel> = {}): StatuslineViewModel {
  return {
    model: 'opus',
    effort: '',
    contextWindow: '200k',
    tokenUsageActual: '1k',
    tokenUsageEffective: '1k',
    tokenPercentageActual: '1%',
    tokenPercentageEffective: '1%',
    tokensStatus: 'normal',
    cost: '$0',
    costStatus: 'normal',
    duration: '1m',
    cwd: '~/p',
    branch: 'main',
    branchColor: 'green',
    branchWT: 'main',
    projectDirShort: 'p',
    projectDirFull: '~/p',
    worktreeName: '',
    displayMode: 'session_summary',
    summary: '',
    title: '',
    warningCount: 0,
    errorCount: 0,
    logStatus: 'normal',
    personaName: '',
    devMode: '',
    ...overrides,
  }
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('{devMode} token', () => {
  const fmt = new Formatter({ theme: DEFAULT_STATUSLINE_CONFIG.theme, useColors: false })

  it('renders the label when devMode value is set', () => {
    const out = fmt.format("{devMode,suffix=' | '}END", makeViewModel({ devMode: '🛠 dev' }))
    expect(out).toContain('🛠 dev')
    expect(out).toContain('| END')
  })

  it('is silent (token + suffix collapse) when devMode is empty', () => {
    const out = fmt.format("{devMode,suffix=' | '}END", makeViewModel({ devMode: '' }))
    expect(out).toBe('END')
  })
})
