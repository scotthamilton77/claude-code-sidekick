/**
 * Caveman staging branch tests
 *
 * When caveman mode is active for a session, stagePersonaRemindersForSession
 * must stage the compact "caveman-mode" directive INSTEAD of the persona-voice
 * "remember-your-persona" reminder — regardless of the injectPersonaIntoClaude
 * toggle or whether a persona is selected.
 *
 * @see packages/feature-session-summary/src/caveman.ts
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
import type { DaemonContext, CavemanModeState, StagedReminder } from '@sidekick/types'
import { LastStagedPersonaSchema } from '@sidekick/types'
import { stagePersonaRemindersForSession } from '../stage-persona-reminders'
import { createRemindersState } from '../../../state'

// Mirror the @sidekick/core mock used by the sibling staging suite: preserve all
// real exports (incl. SessionStateAccessor, sessionState) and stub the persona
// loader so persona resolution is deterministic.
vi.mock('@sidekick/core', async (importOriginal) => {
  const mod = await importOriginal<typeof import('@sidekick/core')>()
  return {
    ...mod,
    createPersonaLoader: vi.fn().mockReturnValue({ discover: () => new Map() }),
    getDefaultPersonasDir: vi.fn().mockReturnValue('/mock/personas'),
  }
})
import { createPersonaLoader } from '@sidekick/core'
const mockCreatePersonaLoader = createPersonaLoader as ReturnType<typeof vi.fn>

const sessionId = 'test-session'
const PROJECT_DIR = '/tmp/claude/test-caveman-staging'

const testPersona = {
  id: 'glados',
  display_name: 'GLaDOS',
  theme: 'A passive-aggressive AI',
  personality_traits: ['cold', 'calculating'],
  tone_traits: ['dry', 'menacing'],
  snarky_examples: ['The cake is a lie.'],
}

/** YAML for both reminders the branch may resolve. */
const reminderAssets = {
  'reminders/remember-your-persona.yaml': `id: remember-your-persona
blocking: false
priority: 5
persistent: false
additionalContext: "Persona: {{persona_name}}"
`,
  'reminders/caveman-mode.yaml': `id: caveman-mode
blocking: false
priority: 5
persistent: false
additionalContext: |
  {{caveman_directive}}
`,
}

function setupPersonaState(stateService: MockStateService, personaId: string): void {
  const personaPath = stateService.sessionStatePath(sessionId, 'session-persona.json')
  stateService.setStored(personaPath, {
    persona_id: personaId,
    selected_from: [personaId],
    timestamp: new Date().toISOString(),
  })
}

function setupCavemanState(stateService: MockStateService, state: CavemanModeState): void {
  const path = stateService.sessionStatePath(sessionId, 'caveman-mode.json')
  stateService.setStored(path, state)
}

describe('caveman staging branch', () => {
  let ctx: DaemonContext
  let staging: MockStagingService
  let stateService: MockStateService

  function buildCtx(config?: MockConfigService): DaemonContext {
    return createMockDaemonContext({
      staging,
      logger: new MockLogger(),
      handlers: new MockHandlerRegistry(),
      assets: (() => {
        const a = new MockAssetResolver()
        a.registerAll(reminderAssets)
        return a
      })(),
      stateService,
      ...(config ? { config } : {}),
      paths: {
        projectDir: PROJECT_DIR,
        userConfigDir: '/mock/user',
        projectConfigDir: '/mock/project-config',
      },
    })
  }

  beforeEach(() => {
    vi.clearAllMocks()
    mockCreatePersonaLoader.mockReturnValue({ discover: () => new Map() })
    staging = new MockStagingService()
    stateService = new MockStateService(PROJECT_DIR)
    ctx = buildCtx()
  })

  function stagedNames(): string[] {
    // stageReminder(ctx, hook, reminder) → ctx.staging.stageReminder(hook, reminder.name, reminder, enrichment)
    // so call arg index 1 is the reminder name string.
    return (staging.stageReminder as ReturnType<typeof vi.fn>).mock.calls.map((c: unknown[]) => c[1] as string)
  }

  it('stages the caveman reminder (not the persona reminder) when level is ultra', async () => {
    vi.spyOn(staging, 'stageReminder')
    setupCavemanState(stateService, { level: 'ultra', source: 'cli', updatedAt: 'x' })
    setupPersonaState(stateService, 'glados')
    mockCreatePersonaLoader.mockReturnValue({ discover: () => new Map([['glados', testPersona]]) })

    await stagePersonaRemindersForSession(ctx, sessionId)

    const staged = stagedNames()
    expect(staged).toContain('caveman-mode')
    expect(staged).not.toContain('remember-your-persona')
  })

  it('stages the persona reminder when caveman is off', async () => {
    vi.spyOn(staging, 'stageReminder')
    // No caveman state (null) and no config default → resolves to 'off'.
    setupPersonaState(stateService, 'glados')
    mockCreatePersonaLoader.mockReturnValue({ discover: () => new Map([['glados', testPersona]]) })

    await stagePersonaRemindersForSession(ctx, sessionId)

    const staged = stagedNames()
    expect(staged).toContain('remember-your-persona')
    expect(staged).not.toContain('caveman-mode')
  })

  it('stages caveman even when persona injection is disabled', async () => {
    const config = new MockConfigService()
    config.set({
      features: {
        'session-summary': {
          enabled: true,
          settings: { personas: { injectPersonaIntoClaude: false } },
        },
      },
    })
    ctx = buildCtx(config)
    vi.spyOn(staging, 'stageReminder')
    setupCavemanState(stateService, { level: 'full', source: 'cli', updatedAt: 'x' })
    setupPersonaState(stateService, 'glados')
    mockCreatePersonaLoader.mockReturnValue({ discover: () => new Map([['glados', testPersona]]) })

    await stagePersonaRemindersForSession(ctx, sessionId)

    expect(stagedNames()).toContain('caveman-mode')
  })

  it('stages caveman even when no persona is selected', async () => {
    vi.spyOn(staging, 'stageReminder')
    // No persona state written → loadPersonaForSession would return null.
    setupCavemanState(stateService, { level: 'lite', source: 'cli', updatedAt: 'x' })

    await stagePersonaRemindersForSession(ctx, sessionId)

    expect(stagedNames()).toContain('caveman-mode')
  })

  it('delivers the caveman directive on the requested hook only', async () => {
    setupCavemanState(stateService, { level: 'full', source: 'cli', updatedAt: 'x' })

    // SessionStart path: that hook's own response carries the directive.
    await stagePersonaRemindersForSession(ctx, sessionId, { deliveryHook: 'SessionStart' })
    expect(staging.getRemindersForHook('SessionStart').some((r) => r.name === 'caveman-mode')).toBe(true)
    expect(staging.getRemindersForHook('UserPromptSubmit').some((r) => r.name === 'caveman-mode')).toBe(false)
  })

  it('delivers the caveman directive on UserPromptSubmit for mid-session toggles', async () => {
    // Mid-session detection/CLI toggle has no SessionStart hook to ride on.
    setupCavemanState(stateService, { level: 'full', source: 'cli', updatedAt: 'x' })

    await stagePersonaRemindersForSession(ctx, sessionId)

    expect(staging.getRemindersForHook('UserPromptSubmit').some((r) => r.name === 'caveman-mode')).toBe(true)
    expect(staging.getRemindersForHook('SessionStart').some((r) => r.name === 'caveman-mode')).toBe(false)
  })

  it('removes a stale caveman reminder when caveman turns off', async () => {
    // A caveman directive lingers from a prior active session; caveman is now off.
    const stale: StagedReminder = { name: 'caveman-mode', blocking: false, priority: 5, persistent: false }
    await staging.stageReminder('UserPromptSubmit', 'caveman-mode', stale)
    await staging.stageReminder('SessionStart', 'caveman-mode', stale)
    setupPersonaState(stateService, 'glados')
    mockCreatePersonaLoader.mockReturnValue({ discover: () => new Map([['glados', testPersona]]) })

    await stagePersonaRemindersForSession(ctx, sessionId)

    expect(staging.getRemindersForHook('UserPromptSubmit').some((r) => r.name === 'caveman-mode')).toBe(false)
    expect(staging.getRemindersForHook('SessionStart').some((r) => r.name === 'caveman-mode')).toBe(false)
  })

  it('registers the caveman reminder for UserPromptSubmit throttling only', async () => {
    setupCavemanState(stateService, { level: 'ultra', source: 'cli', updatedAt: 'x' })

    await stagePersonaRemindersForSession(ctx, sessionId)

    const throttle = await createRemindersState(stateService).reminderThrottle.read(sessionId)
    expect(throttle.data['caveman-mode']).toBeDefined()
    expect(throttle.data['caveman-mode'].targetHook).toBe('UserPromptSubmit')
  })

  it('preserves last-staged-persona state when caveman is active (does not clear it)', async () => {
    // Regression for PR #196: the caveman branch must NOT null last-staged-persona.
    // The persona stays selected; only its reminder is replaced. Clearing it would
    // make persona-change detection misfire (persona "changed from none") once
    // caveman is turned off again.
    setupCavemanState(stateService, { level: 'full', source: 'cli', updatedAt: 'x' })
    setupPersonaState(stateService, 'glados')
    const lastStagedPath = stateService.sessionStatePath(sessionId, 'last-staged-persona.json')
    stateService.setStored(lastStagedPath, { personaId: 'glados' })
    mockCreatePersonaLoader.mockReturnValue({ discover: () => new Map([['glados', testPersona]]) })

    await stagePersonaRemindersForSession(ctx, sessionId)

    const after = await stateService.read(lastStagedPath, LastStagedPersonaSchema, null)
    expect(after.data).toEqual({ personaId: 'glados' })
  })
})
