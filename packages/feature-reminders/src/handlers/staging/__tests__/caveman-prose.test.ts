/**
 * Prose caveman detection tests.
 *
 * The matcher is gated (no scan unless caveman is already active) and anchored
 * (requires the literal token "caveman" with an intent token within a proximity
 * window). The negatives are the high-risk cases — they prevent the "in normal
 * mode the app does X" false-positive class. Spike (Task 8) confirmed the hook
 * carries the raw prompt at `event.payload.prompt`.
 *
 * @see docs/plans/2026-06-13-caveman-mode.md (Phase 2, Task 10)
 * @see docs/superpowers/specs/2026-06-13-caveman-mode-design.md §5b
 */
import { describe, it, expect, beforeEach, vi } from 'vitest'
import {
  createMockDaemonContext,
  MockStagingService,
  MockLogger,
  MockHandlerRegistry,
  MockAssetResolver,
  MockConfigService,
  MockStateService,
} from '@sidekick/testing-fixtures'
import type { DaemonContext, CavemanModeState, HandlerContext, UserPromptSubmitHookEvent } from '@sidekick/types'
import { CavemanModeStateSchema } from '@sidekick/types'
import { detectCavemanProseDirective, registerCavemanProseDetection } from '../caveman-prose-detector'

// Preserve real @sidekick/core exports (SessionStateAccessor, sessionState) and
// stub the persona loader so the re-stage triggered by applyDetectedCaveman is
// deterministic.
vi.mock('@sidekick/core', async (importOriginal) => {
  const mod = await importOriginal<typeof import('@sidekick/core')>()
  return {
    ...mod,
    createPersonaLoader: vi.fn().mockReturnValue({ discover: () => new Map() }),
    getDefaultPersonasDir: vi.fn().mockReturnValue('/mock/personas'),
  }
})

describe('detectCavemanProseDirective (gated on current level, anchored on "caveman")', () => {
  it('returns null when caveman is currently off (no scan)', () => {
    expect(detectCavemanProseDirective('make caveman ultra', 'off')).toBeNull()
  })

  it('changes level while on', () => {
    expect(detectCavemanProseDirective('make caveman ultra', 'lite')).toEqual({ level: 'ultra' })
  })

  it('turns off on "stop caveman" while on', () => {
    expect(detectCavemanProseDirective('ok stop caveman please', 'full')).toEqual({ level: 'off' })
  })

  it('ignores anchorless "normal mode" while on (v1 precision)', () => {
    expect(detectCavemanProseDirective('in normal mode the app does X', 'full')).toBeNull()
  })

  it('ignores a level token with no caveman anchor', () => {
    expect(detectCavemanProseDirective('switch to ultra widescreen', 'full')).toBeNull()
  })

  it('respects the proximity window (intent token too far from anchor)', () => {
    expect(
      detectCavemanProseDirective('caveman mode is great but later switch the renderer to ultra', 'full')
    ).toBeNull()
  })

  it('returns null when the requested level equals the current level', () => {
    expect(detectCavemanProseDirective('keep caveman full', 'full')).toBeNull()
  })

  it('picks the intent token nearest the anchor', () => {
    // "lite" (dist 1) is nearer than "ultra" (dist 3) → lite wins.
    expect(detectCavemanProseDirective('set caveman lite not ultra', 'full')).toEqual({ level: 'lite' })
  })

  it('treats the "no more" phrase near the anchor as off', () => {
    expect(detectCavemanProseDirective('caveman no more', 'lite')).toEqual({ level: 'off' })
  })
})

describe('registerCavemanProseDetection handler (gated + anchored, end-to-end)', () => {
  const sessionId = 'test-session'
  const PROJECT_DIR = '/tmp/claude/test-caveman-prose'
  let ctx: DaemonContext
  let staging: MockStagingService
  let stateService: MockStateService

  const cavemanAsset = {
    'reminders/caveman-mode.yaml': `id: caveman-mode
blocking: false
priority: 5
persistent: false
additionalContext: |
  {{caveman_directive}}
`,
  }

  beforeEach(() => {
    vi.clearAllMocks()
    staging = new MockStagingService()
    stateService = new MockStateService(PROJECT_DIR)
    ctx = createMockDaemonContext({
      staging,
      logger: new MockLogger(),
      handlers: new MockHandlerRegistry(),
      config: new MockConfigService(),
      assets: (() => {
        const a = new MockAssetResolver()
        a.registerAll(cavemanAsset)
        return a
      })(),
      stateService,
      paths: { projectDir: PROJECT_DIR, userConfigDir: '/mock/user', projectConfigDir: '/mock/project-config' },
    })
  })

  function cavemanPath(): string {
    return stateService.sessionStatePath(sessionId, 'caveman-mode.json')
  }

  async function readCaveman(): Promise<CavemanModeState | null> {
    return (await stateService.read(cavemanPath(), CavemanModeStateSchema, null)).data
  }

  function promptEvent(prompt: string): UserPromptSubmitHookEvent {
    return {
      kind: 'hook',
      hook: 'UserPromptSubmit',
      context: { sessionId, timestamp: Date.now() },
      payload: { prompt, transcriptPath: '/mock/transcript.jsonl', cwd: PROJECT_DIR, permissionMode: 'default' },
    }
  }

  async function fire(prompt: string): Promise<void> {
    registerCavemanProseDetection(ctx)
    const reg = (ctx.handlers as MockHandlerRegistry).getHandler('reminders:caveman-detect-prose')
    if (!reg) throw new Error('handler not registered')
    await reg.handler(promptEvent(prompt), ctx as unknown as HandlerContext)
  }

  it('does NOT activate from off — the state gate blocks prose scanning', async () => {
    // No per-session state, default config (cavemanMode off) → currentLevel 'off'.
    await fire('please make caveman ultra')

    expect(await readCaveman()).toBeNull()
  })

  it('changes the level via prose when caveman is already active', async () => {
    stateService.setStored(cavemanPath(), { level: 'lite', source: 'cli', updatedAt: 'SEED' })

    await fire('switch caveman to ultra')

    expect(await readCaveman()).toMatchObject({ level: 'ultra', source: 'detected-prose' })
  })

  it('leaves state untouched for a prompt with no caveman directive', async () => {
    stateService.setStored(cavemanPath(), { level: 'full', source: 'cli', updatedAt: 'SEED' })

    await fire('just keep working on the parser')

    expect(await readCaveman()).toEqual({ level: 'full', source: 'cli', updatedAt: 'SEED' })
  })
})
