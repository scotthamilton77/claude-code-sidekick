/**
 * Tests for user profile reminder staging handler
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mkdirSync, rmSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  createMockDaemonContext,
  createMockCLIContext,
  MockStagingService,
  MockLogger,
  MockHandlerRegistry,
  MockAssetResolver,
  MockConfigService,
  MockStateService,
} from '@sidekick/testing-fixtures'
import type { CLIContext, DaemonContext, RuntimeContext, SessionStartHookEvent, StagedReminder } from '@sidekick/types'
import {
  stageUserProfileRemindersForSession,
  registerStageUserProfileReminders,
} from '../handlers/staging/stage-user-profile-reminders'
import { createConsumptionHandler } from '../handlers/consumption/consumption-handler-factory'
import { resolveReminder } from '../reminder-utils'

// Mock @sidekick/core — mock loadUserProfile
vi.mock('@sidekick/core', async (importOriginal) => {
  const mod = await importOriginal<typeof import('@sidekick/core')>()
  return {
    ...mod,
    loadUserProfile: vi.fn().mockReturnValue(null),
  }
})

import { loadUserProfile } from '@sidekick/core'
const mockLoadUserProfile = loadUserProfile as ReturnType<typeof vi.fn>

describe('stageUserProfileRemindersForSession', () => {
  let ctx: DaemonContext
  let staging: MockStagingService
  let mockLogger: MockLogger
  let mockAssets: MockAssetResolver

  beforeEach(() => {
    mockLoadUserProfile.mockClear()

    staging = new MockStagingService()
    mockLogger = new MockLogger()
    mockAssets = new MockAssetResolver()

    // Set up asset resolver to return the reminder YAML
    mockAssets.register(
      'reminders/user-profile.yaml',
      [
        'id: user-profile',
        'blocking: false',
        'priority: 4',
        'persistent: false',
        'additionalContext: |',
        '  This session is with {{user_name}}.',
      ].join('\n')
    )

    ctx = createMockDaemonContext({
      staging,
      logger: mockLogger,
      assets: mockAssets,
      handlers: new MockHandlerRegistry(),
      config: new MockConfigService(),
      stateService: new MockStateService(),
    })
  })

  it('clears reminders when no profile exists', async () => {
    mockLoadUserProfile.mockReturnValue(null)

    // Pre-stage a reminder so we can verify it gets deleted
    await staging.stageReminder('UserPromptSubmit', 'user-profile', {
      name: 'user-profile',
      blocking: false,
      priority: 4,
      persistent: true,
      additionalContext: 'old content',
    })

    await stageUserProfileRemindersForSession(ctx, 'test-session')

    // Reminders should be cleared
    expect(staging.getRemindersForHook('UserPromptSubmit').some((r) => r.name === 'user-profile')).toBe(false)
    expect(staging.getRemindersForHook('SessionStart').some((r) => r.name === 'user-profile')).toBe(false)
  })

  it('stages the reminder on SessionStart only, not UserPromptSubmit', async () => {
    mockLoadUserProfile.mockReturnValue({
      name: 'Scott',
      role: 'Software Architect',
      interests: ['Sci-Fi', '80s sitcoms'],
    })

    await stageUserProfileRemindersForSession(ctx, 'test-session')

    // SessionStart carries the profile; a UserPromptSubmit copy would re-inject
    // it on every single turn.
    expect(staging.getRemindersForHook('SessionStart').some((r) => r.name === 'user-profile')).toBe(true)
    expect(staging.getRemindersForHook('UserPromptSubmit').some((r) => r.name === 'user-profile')).toBe(false)
  })

  it('clears a UserPromptSubmit copy left over from an earlier session', async () => {
    mockLoadUserProfile.mockReturnValue({
      name: 'Scott',
      role: 'Software Architect',
      interests: ['Sci-Fi'],
    })

    // Pre-flip sessions staged this copy with persistent: true baked into the
    // JSON, so consumption never renames it away — only this handler removes it.
    await staging.stageReminder('UserPromptSubmit', 'user-profile', {
      name: 'user-profile',
      blocking: false,
      priority: 4,
      persistent: true,
      additionalContext: 'stale content',
    })

    await stageUserProfileRemindersForSession(ctx, 'test-session')

    expect(staging.getRemindersForHook('UserPromptSubmit').some((r) => r.name === 'user-profile')).toBe(false)
  })

  it('stages reminder with interpolated user name', async () => {
    mockLoadUserProfile.mockReturnValue({
      name: 'Scott',
      role: 'Software Architect',
      interests: ['Sci-Fi'],
    })

    await stageUserProfileRemindersForSession(ctx, 'test-session')

    const reminders = staging.getRemindersForHook('SessionStart')
    const profileReminder = reminders.find((r) => r.name === 'user-profile')
    expect(profileReminder).toBeDefined()
    expect(profileReminder!.additionalContext).toContain('Scott')
  })

  it('logs debug message when profile is staged', async () => {
    mockLoadUserProfile.mockReturnValue({
      name: 'Scott',
      role: 'Dev',
      interests: [],
    })

    await stageUserProfileRemindersForSession(ctx, 'test-session')

    const debugLog = mockLogger.recordedLogs.find(
      (l) => l.level === 'debug' && l.msg === 'Staged user profile reminders'
    )
    expect(debugLog).toBeDefined()
    expect(debugLog!.meta).toMatchObject({ sessionId: 'test-session', userName: 'Scott' })
  })

  describe('when reminder YAML cannot be resolved', () => {
    let cwdSpy: ReturnType<typeof vi.spyOn>

    beforeEach(() => {
      // Prevent file-system fallback from finding real YAML files
      cwdSpy = vi.spyOn(process, 'cwd').mockReturnValue('/nonexistent')
    })

    afterEach(() => {
      cwdSpy.mockRestore()
    })

    it('logs warning when reminder YAML cannot be resolved', async () => {
      mockLoadUserProfile.mockReturnValue({
        name: 'Scott',
        role: 'Dev',
        interests: [],
      })

      // Remove the YAML asset so resolveReminder returns null
      mockAssets.reset()

      await stageUserProfileRemindersForSession(ctx, 'test-session')

      expect(mockLogger.wasLoggedAtLevel('Failed to resolve user-profile reminder', 'warn')).toBe(true)
      // No reminders should be staged
      expect(staging.getRemindersForHook('UserPromptSubmit')).toHaveLength(0)
      expect(staging.getRemindersForHook('SessionStart')).toHaveLength(0)
    })
  })
})

// ============================================================================
// sidekick-ua8r: the staged copy must not survive to be replayed
// ============================================================================

describe('user-profile freshness (sidekick-ua8r)', () => {
  // Real staging directory — CLIStagingReader reads from projectStateDir
  const testStateDir = '/tmp/claude/test-user-profile-freshness'
  const sessionId = 'user-profile-session'
  const stagingDir = join(testStateDir, 'sessions', sessionId, 'stage', 'SessionStart')

  /** Repo-root assets dir, so the bundled reminder YAML is exercised as shipped. */
  const bundledAssetsDir = join(__dirname, '..', '..', '..', '..', 'assets', 'sidekick')

  let cliCtx: CLIContext
  let handlers: MockHandlerRegistry

  function writeStaged(reminder: StagedReminder): void {
    writeFileSync(join(stagingDir, `${reminder.name}.json`), JSON.stringify(reminder), 'utf-8')
  }

  function sessionStartEvent(): SessionStartHookEvent {
    return {
      kind: 'hook' as const,
      hook: 'SessionStart' as const,
      context: { sessionId, timestamp: Date.now() },
      payload: { startType: 'startup' as const, transcriptPath: '/test/transcript.jsonl' },
    }
  }

  beforeEach(() => {
    mockLoadUserProfile.mockClear()
    mkdirSync(stagingDir, { recursive: true })

    handlers = new MockHandlerRegistry()
    cliCtx = createMockCLIContext({
      logger: new MockLogger(),
      handlers,
      config: new MockConfigService(),
      paths: {
        projectDir: '/mock/project',
        userConfigDir: '/mock/user',
        projectStateDir: testStateDir,
      },
    })
    createConsumptionHandler(cliCtx, { id: 'reminders:inject-session-start', hook: 'SessionStart' })
  })

  afterEach(() => {
    rmSync(testStateDir, { recursive: true, force: true })
  })

  it('the bundled reminder is non-persistent so its staged copy is consumable', () => {
    // persistent: true was what let a staged copy outlive consumption and be
    // re-read forever — on disk, a UserPromptSubmit copy from before PR #216
    // was still serving pre-32dffbcf text with no <user-profile> tags.
    const reminder = resolveReminder('user-profile', {
      assetsDir: bundledAssetsDir,
      context: { user_name: 'Scott', user_role: 'Architect', user_interests: 'Sci-Fi' },
    })
    expect(reminder).not.toBeNull()
    expect(reminder!.persistent).toBe(false)
  })

  it('is consumed and re-staged fresh rather than replaying a baked copy', async () => {
    const handler = handlers.getHandler('reminders:inject-session-start')!

    // Session start #1 — the daemon stages the profile as it reads today.
    writeStaged({
      name: 'user-profile',
      blocking: false,
      priority: 4,
      persistent: false,
      additionalContext: '<user-profile>ORIGINAL</user-profile>',
    })

    const first = (await handler.handler(sessionStartEvent(), cliCtx as unknown as Record<string, unknown>)) as {
      response: { additionalContext?: string }
    }
    expect(first.response.additionalContext).toBe('<user-profile>ORIGINAL</user-profile>')

    // The staged file is renamed away, so it cannot be served a second time.
    expect(readdirSync(stagingDir)).not.toContain('user-profile.json')
    const replay = (await handler.handler(sessionStartEvent(), cliCtx as unknown as Record<string, unknown>)) as {
      response: { additionalContext?: string }
    }
    expect(replay.response.additionalContext).toBeUndefined()

    // Session start #2 (resume/compact) re-stages from the current asset.
    writeStaged({
      name: 'user-profile',
      blocking: false,
      priority: 4,
      persistent: false,
      additionalContext: '<user-profile>EDITED</user-profile>',
    })

    const second = (await handler.handler(sessionStartEvent(), cliCtx as unknown as Record<string, unknown>)) as {
      response: { additionalContext?: string }
    }
    expect(second.response.additionalContext).toBe('<user-profile>EDITED</user-profile>')
  })

  it('a persistent copy would be replayed forever (the defect being guarded against)', async () => {
    const handler = handlers.getHandler('reminders:inject-session-start')!

    writeStaged({
      name: 'user-profile',
      blocking: false,
      priority: 4,
      persistent: true,
      additionalContext: '<user-profile>STALE</user-profile>',
    })

    await handler.handler(sessionStartEvent(), cliCtx as unknown as Record<string, unknown>)
    const replay = (await handler.handler(sessionStartEvent(), cliCtx as unknown as Record<string, unknown>)) as {
      response: { additionalContext?: string }
    }

    // Documents why the flip matters: with persistent: true the same blob comes
    // back on every consumption, no matter what the asset says now.
    expect(readdirSync(stagingDir)).toContain('user-profile.json')
    expect(replay.response.additionalContext).toBe('<user-profile>STALE</user-profile>')
  })
})

describe('registerStageUserProfileReminders', () => {
  beforeEach(() => {
    mockLoadUserProfile.mockClear()
  })

  it('registers handler in daemon context for SessionStart', () => {
    const handlers = new MockHandlerRegistry()
    const ctx = createMockDaemonContext({
      handlers,
      staging: new MockStagingService(),
      logger: new MockLogger(),
    })

    registerStageUserProfileReminders(ctx)

    const registrations = handlers.getHandlersForHook('SessionStart')
    expect(registrations.some((h) => h.id === 'reminders:stage-user-profile-reminders')).toBe(true)
  })

  it('does not register in CLI context', () => {
    const cliCtx = createMockCLIContext()

    registerStageUserProfileReminders(cliCtx)

    expect((cliCtx.handlers as MockHandlerRegistry).getRegistrations()).toHaveLength(0)
  })

  it('invokes stageUserProfileRemindersForSession on SessionStart event', async () => {
    mockLoadUserProfile.mockReturnValue({
      name: 'Test',
      role: 'Dev',
      interests: [],
    })

    const handlers = new MockHandlerRegistry()
    const staging = new MockStagingService()
    const assets = new MockAssetResolver()
    assets.register(
      'reminders/user-profile.yaml',
      'id: user-profile\nblocking: false\npriority: 4\npersistent: false\nadditionalContext: "Hello {{user_name}}"\n'
    )

    const ctx = createMockDaemonContext({
      handlers,
      staging,
      logger: new MockLogger(),
      assets,
      config: new MockConfigService(),
      stateService: new MockStateService(),
    })

    registerStageUserProfileReminders(ctx)

    const handler = handlers.getHandler('reminders:stage-user-profile-reminders')
    expect(handler).toBeDefined()

    const event = {
      kind: 'hook' as const,
      hook: 'SessionStart' as const,
      context: { sessionId: 'test-session', timestamp: Date.now() },
      payload: { startType: 'startup' as const, transcriptPath: '/test/transcript.jsonl' },
    }

    await handler!.handler(event, ctx as unknown as import('@sidekick/types').HandlerContext)

    const reminders = staging.getRemindersForHook('SessionStart')
    expect(reminders.some((r) => r.name === 'user-profile')).toBe(true)
  })
})
