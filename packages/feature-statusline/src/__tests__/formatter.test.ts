/**
 * Tests for Formatter — specifically the {devMode} token rendering
 */

import { describe, it, expect } from 'vitest'
import { Formatter, formatResetsAt, formatShowsHiddenAffordance } from '../formatter.js'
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
    hiddenProject: false,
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

describe('hidden-project token suppression', () => {
  const fmt = new Formatter({ theme: DEFAULT_STATUSLINE_CONFIG.theme, useColors: false })

  it('renders the {hidden} affordance when the project is hidden', () => {
    const out = fmt.format("{hidden,suffix=' | '}END", makeViewModel({ hiddenProject: true }))
    expect(out).toBe('hidden | END')
  })

  it('is silent (token + suffix collapse) when the project is not hidden', () => {
    const out = fmt.format("{hidden,suffix=' | '}END", makeViewModel({ hiddenProject: false }))
    expect(out).toBe('END')
  })

  it('blanks {logs} when hidden, so a frozen daemon-derived count is not shown', () => {
    const vm = makeViewModel({ hiddenProject: true, warningCount: 3, errorCount: 7 })
    expect(fmt.format("{logs,suffix=' | '}END", vm)).toBe('END')
  })

  it('still renders {logs} when not hidden', () => {
    const vm = makeViewModel({ hiddenProject: false, warningCount: 3, errorCount: 7 })
    expect(fmt.format('{logs}', vm)).toContain('3')
  })

  it('retains every locally-computable token when hidden', () => {
    // Hiding removes Sidekick's opinions, not the user's context readout.
    const vm = makeViewModel({
      hiddenProject: true,
      model: 'opus',
      cost: '$0.42',
      cwd: '~/src/repo',
      branchWT: 'main',
      tokenPercentageActual: '22%',
      contextWindow: '200k',
      duration: '12m',
      projectDirShort: 'repo',
      rateLimitFiveHourPercentage: '62%',
      devMode: '🛠 dev',
    })
    const out = fmt.format(
      '{model} {cost} {cwd} {branchWT} {tokenPercentageActual} {contextWindow} {duration} {projectDirShort} {rateLimitFiveHourPercentage} {devMode}',
      vm
    )
    for (const expected of ['opus', '$0.42', '~/src/repo', 'main', '22%', '200k', '12m', 'repo', '62%', '🛠 dev']) {
      expect(out).toContain(expected)
    }
  })

  it('drops the daemon/LLM tokens the service blanks upstream', () => {
    // The service sets these to '' when hidden; confirm they collapse cleanly
    // rather than leaving stray separators behind.
    const vm = makeViewModel({ hiddenProject: true, title: '', summary: '', personaName: '' })
    const out = fmt.format(
      "{personaName,prefix='[',suffix='] | '}{model}{title,prefix=' | '}{summary,prefix=' | '}",
      vm
    )
    expect(out).toBe('opus')
  })
})

describe('formatShowsHiddenAffordance', () => {
  it('accepts the bare token', () => {
    expect(formatShowsHiddenAffordance('{hidden}{model}')).toBe(true)
  })

  it('accepts the token with attributes', () => {
    expect(formatShowsHiddenAffordance("{hidden,suffix=' | '}{model}")).toBe(true)
  })

  it('rejects a format that omits it', () => {
    expect(formatShowsHiddenAffordance('{model} | {cwd} | {tokenPercentageActual}')).toBe(false)
  })

  it('is not fooled by the bare word in literal text', () => {
    // Substring matching would call this explained. It is not: nothing on the
    // line changes when the project becomes hidden.
    expect(formatShowsHiddenAffordance('hidden {model}')).toBe(false)
  })

  it('is not fooled by a different token whose name merely contains "hidden"', () => {
    expect(formatShowsHiddenAffordance('{hiddenish} {notHidden}')).toBe(false)
  })

  it('holds for the bundled default format in code', () => {
    // The premise of the doctor advisory: users on the defaults are covered, so
    // the advisory only ever fires for a format the user chose. The other
    // bundled default — statusline.defaults.yaml — is covered where the config
    // cascade that resolves it is available; see hidden-statusline.test.ts.
    expect(formatShowsHiddenAffordance(DEFAULT_STATUSLINE_CONFIG.format)).toBe(true)
  })
})

describe('formatResetsAt', () => {
  it('formats an epoch-seconds timestamp as compressed local date/time', () => {
    const out = formatResetsAt(1754765400)
    // Timezone-dependent value; assert shape rather than exact string.
    expect(out).toMatch(/^\d{2} [A-Za-z]{3} \d{1,2}:\d{2}[ap]$/)
  })
})

describe('rate-limit tokens', () => {
  const fmt = new Formatter({ theme: DEFAULT_STATUSLINE_CONFIG.theme, useColors: false })
  const colorFmt = new Formatter({ theme: DEFAULT_STATUSLINE_CONFIG.theme, useColors: true })

  it('renders {rateLimitFiveHourPercentage} and {rateLimitWeekPercentage} when set', () => {
    const out = fmt.format(
      '{rateLimitFiveHourPercentage} | {rateLimitWeekPercentage}',
      makeViewModel({ rateLimitFiveHourPercentage: '62%', rateLimitWeekPercentage: '82%' })
    )
    expect(out).toBe('62% | 82%')
  })

  it('renders {rateLimitFiveHourResetsAt} and {rateLimitWeekResetsAt} when set', () => {
    const out = fmt.format(
      '{rateLimitFiveHourResetsAt} | {rateLimitWeekResetsAt}',
      makeViewModel({ rateLimitFiveHourResetsAt: '09 Aug 1:30p', rateLimitWeekResetsAt: '10 Aug 6:00a' })
    )
    expect(out).toBe('09 Aug 1:30p | 10 Aug 6:00a')
  })

  it('collapses cleanly (token + separators) when below the show threshold (fields absent)', () => {
    const out = fmt.format('{model} | {rateLimitFiveHourPercentage} | {rateLimitWeekPercentage}', makeViewModel())
    expect(out).toBe('opus')
  })

  it('collapses cleanly when two empty tokens are directly adjacent with no literal between them', () => {
    // Zero-width adjacency (no literal text between the two tokens) is a distinct case
    // from pipe-separated adjacency below: both continue past the empty-token check before
    // any prefix is applied, so no prefix-related spacing artifact can occur here.
    const out = fmt.format('{model} | {rateLimitFiveHourPercentage}{rateLimitWeekPercentage} | {cwd}', makeViewModel())
    expect(out).toBe('opus | ~/p')
  })

  it('collapses cleanly (pipe-separated) when both rate-limit tokens are empty, mirroring the shipped default format', () => {
    // Mirrors: "... | {logs} | {rateLimitFiveHourPercentage,prefix='5h:'} | {rateLimitWeekPercentage,prefix='7d:'} | {cwd}..."
    const out = fmt.format(
      "{model} | {rateLimitFiveHourPercentage,prefix='5h:'} | {rateLimitWeekPercentage,prefix='7d:'} | {cwd}",
      makeViewModel()
    )
    expect(out).toBe('opus | ~/p')
  })

  it('renders only the populated side when one of two pipe-separated tokens is empty', () => {
    const out = fmt.format(
      "{model} | {rateLimitFiveHourPercentage,prefix='5h:'} | {rateLimitWeekPercentage,prefix='7d:'} | {cwd}",
      makeViewModel({ rateLimitWeekPercentage: '82%' })
    )
    expect(out).toBe('opus | 7d:82% | ~/p')
  })

  it('renders both sides when both pipe-separated tokens are populated', () => {
    const out = fmt.format(
      "{model} | {rateLimitFiveHourPercentage,prefix='5h:'} | {rateLimitWeekPercentage,prefix='7d:'} | {cwd}",
      makeViewModel({ rateLimitFiveHourPercentage: '62%', rateLimitWeekPercentage: '82%' })
    )
    expect(out).toBe('opus | 5h:62% | 7d:82% | ~/p')
  })

  it('colors the percentage red at critical status', () => {
    const out = colorFmt.format(
      '{rateLimitFiveHourPercentage}',
      makeViewModel({ rateLimitFiveHourPercentage: '92%', rateLimitFiveHourStatus: 'critical' })
    )
    expect(out).toContain('\x1b[31m') // red
    expect(out).toContain('92%')
  })

  it('colors the percentage amber/yellow at warning status', () => {
    const out = colorFmt.format(
      '{rateLimitWeekPercentage}',
      makeViewModel({ rateLimitWeekPercentage: '78%', rateLimitWeekStatus: 'warning' })
    )
    expect(out).toContain('\x1b[33m') // yellow
  })

  it('appends the fire decoration when rateLimitFiveHourFire is true', () => {
    const out = fmt.format(
      '{rateLimitFiveHourPercentage}',
      makeViewModel({
        rateLimitFiveHourPercentage: '97%',
        rateLimitFiveHourStatus: 'critical',
        rateLimitFiveHourFire: true,
      })
    )
    // Default theme useNerdFonts is 'safe' -> BMP-safe fire glyph, not the astral emoji.
    expect(out).toBe('97% ‼')
  })

  it('does not append the fire decoration when rateLimitWeekFire is false', () => {
    const out = fmt.format(
      '{rateLimitWeekPercentage}',
      makeViewModel({ rateLimitWeekPercentage: '82%', rateLimitWeekStatus: 'warning', rateLimitWeekFire: false })
    )
    expect(out).toBe('82%')
  })

  it('uses the astral fire emoji in full symbol mode', () => {
    const fullFmt = new Formatter({
      theme: { ...DEFAULT_STATUSLINE_CONFIG.theme, useNerdFonts: 'full' },
      useColors: false,
    })
    const out = fullFmt.format(
      '{rateLimitWeekPercentage}',
      makeViewModel({ rateLimitWeekPercentage: '96%', rateLimitWeekFire: true })
    )
    expect(out).toBe('96% \u{1F525}')
  })
})
