/**
 * Daemon Session Flow Safety Net Tests
 *
 * Tests the session lifecycle through handleSessionStart and handleSessionEnd.
 * These methods STAY on Daemon after extraction and represent the session
 * orchestration contract.
 *
 * Strategy: Calls private methods directly via type-cast. Verifies OBSERVABLE
 * outcomes (filesystem state, serviceFactory calls, persona cache) without
 * accessing fields that will MOVE during extraction.
 *
 * Fields accessed (all STAY on Daemon):
 * - handleSessionStart, handleSessionEnd, consumeCachedPersona (methods)
 * - serviceFactory (field)
 *
 * Fields NOT accessed (MOVE during extraction):
 * - logCounters, globalLogCounters -> LogMetricsManager
 * - instrumentedProviders -> LLMProviderManager
 *
 * @see docs/design/DAEMON.md §4.7
 * @see docs/design/FEATURE-REMINDERS.md §4.1
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { existsSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import fs from 'node:fs/promises'
import os from 'node:os'
import type {
  ServiceFactory,
  SessionStartHookEvent,
  SessionEndHookEvent,
  PostCompactHookEvent,
  PreCompactHookEvent,
  TranscriptService,
} from '@sidekick/types'
import * as featureReminders from '@sidekick/feature-reminders'
import { projectStateDir } from '@sidekick/core'

let tmpDir: string

// -------------------------------------------------------------------------
// HookEvent factories
// -------------------------------------------------------------------------

function makeSessionStartEvent(
  sessionId: string,
  startType: 'startup' | 'resume' | 'clear' | 'compact'
): SessionStartHookEvent {
  return {
    kind: 'hook',
    hook: 'SessionStart',
    context: { sessionId, timestamp: Date.now() },
    payload: { startType, transcriptPath: '/tmp/fake-transcript' },
  }
}

function makeSessionEndEvent(
  sessionId: string,
  endReason: 'clear' | 'logout' | 'prompt_input_exit' | 'other'
): SessionEndHookEvent {
  return {
    kind: 'hook',
    hook: 'SessionEnd',
    context: { sessionId, timestamp: Date.now() },
    payload: { endReason },
  }
}

describe('Daemon session flow', () => {
  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(join(os.tmpdir(), 'session-flow-test-'))
    await fs.mkdir(join(tmpDir, '.sidekick'), { recursive: true })
  })

  afterEach(async () => {
    vi.restoreAllMocks()
    await new Promise((r) => setImmediate(r))
    if (existsSync(tmpDir)) {
      rmSync(tmpDir, { recursive: true })
    }
  })

  /**
   * Helper to create a Daemon with session-flow method access.
   * Only accesses fields/methods that STAY on Daemon after extraction.
   */
  async function createTestDaemon(projectDir: string): Promise<{
    daemon: InstanceType<typeof import('../daemon.js').Daemon>
    sup: {
      token: string
      handleSessionStart(event: SessionStartHookEvent, options?: { logger?: unknown }): Promise<void>
      handleSessionEnd(event: SessionEndHookEvent, options?: { logger?: unknown }): Promise<void>
      consumeCachedPersona(): string | null
      serviceFactory: ServiceFactory
    }
  }> {
    const { Daemon } = await import('../daemon.js')
    const daemon = new Daemon(projectDir)
    const sup = daemon as unknown as {
      token: string
      handleSessionStart(event: SessionStartHookEvent, options?: { logger?: unknown }): Promise<void>
      handleSessionEnd(event: SessionEndHookEvent, options?: { logger?: unknown }): Promise<void>
      consumeCachedPersona(): string | null
      serviceFactory: ServiceFactory
    }
    sup.token = 'test-token'
    return { daemon, sup }
  }

  // -------------------------------------------------------------------------
  // SessionStart: staging cleanup
  // -------------------------------------------------------------------------

  describe('SessionStart', () => {
    it('startup clears staging directory', async () => {
      const { sup } = await createTestDaemon(tmpDir)
      const sessionId = 'test-session-startup'

      // Pre-populate staging files via the serviceFactory (stays on Daemon)
      const staging = sup.serviceFactory.getStagingService(sessionId)
      await staging.stageReminder('PreToolUse', 'test-reminder', {
        name: 'test-reminder',
        blocking: false,
        priority: 50,
        persistent: false,
        userMessage: 'test message',
      })

      // Verify staging was created
      const before = await staging.listReminders('PreToolUse')
      expect(before).toHaveLength(1)

      // Act: SessionStart with startup should clear staging
      await sup.handleSessionStart(makeSessionStartEvent(sessionId, 'startup'))

      // Assert: staging is cleared
      const after = await staging.listReminders('PreToolUse')
      expect(after).toHaveLength(0)
    })

    it('clear clears staging directory', async () => {
      const { sup } = await createTestDaemon(tmpDir)
      const sessionId = 'test-session-clear'

      // Pre-populate staging
      const staging = sup.serviceFactory.getStagingService(sessionId)
      await staging.stageReminder('Stop', 'another-reminder', {
        name: 'another-reminder',
        blocking: false,
        priority: 30,
        persistent: false,
        userMessage: 'another message',
      })

      // Verify staging was created
      expect(await staging.listReminders('Stop')).toHaveLength(1)

      // Act: SessionStart with clear should clear staging
      await sup.handleSessionStart(makeSessionStartEvent(sessionId, 'clear'))

      // Assert: staging is cleared
      expect(await staging.listReminders('Stop')).toHaveLength(0)
    })

    it('resume preserves staging directory', async () => {
      const { sup } = await createTestDaemon(tmpDir)
      const sessionId = 'test-session-resume'

      // Pre-populate staging
      const staging = sup.serviceFactory.getStagingService(sessionId)
      await staging.stageReminder('PreToolUse', 'persistent-reminder', {
        name: 'persistent-reminder',
        blocking: false,
        priority: 50,
        persistent: true,
        userMessage: 'should survive resume',
      })

      // Verify staging was created
      expect(await staging.listReminders('PreToolUse')).toHaveLength(1)

      // Act: SessionStart with resume should NOT clear staging
      await sup.handleSessionStart(makeSessionStartEvent(sessionId, 'resume'))

      // Assert: staging is preserved
      const after = await staging.listReminders('PreToolUse')
      expect(after).toHaveLength(1)
      expect(after[0].name).toBe('persistent-reminder')
    })
  })

  // -------------------------------------------------------------------------
  // SessionEnd: persona handoff and service shutdown
  // -------------------------------------------------------------------------

  describe('SessionEnd', () => {
    it('clear caches persona for handoff', async () => {
      const { sup } = await createTestDaemon(tmpDir)
      const sessionId = 'test-session-persona'

      // Write session-persona.json to disk (what the CLI would write)
      const sessionStateDir = join(projectStateDir(tmpDir), 'sessions', sessionId, 'state')
      await fs.mkdir(sessionStateDir, { recursive: true })
      await fs.writeFile(
        join(sessionStateDir, 'session-persona.json'),
        JSON.stringify({
          persona_id: 'grumpy-cat',
          selected_from: ['grumpy-cat', 'sidekick'],
          timestamp: new Date().toISOString(),
        })
      )

      // Act: SessionEnd with clear should cache persona
      await sup.handleSessionEnd(makeSessionEndEvent(sessionId, 'clear'))

      // Assert: consumeCachedPersona returns the persona from the file
      const cached = sup.consumeCachedPersona()
      expect(cached).toBe('grumpy-cat')
    })

    it('non-clear end does NOT cache persona', async () => {
      const { sup } = await createTestDaemon(tmpDir)
      const sessionId = 'test-session-no-cache'

      // Write session-persona.json (persona exists but end reason is not clear)
      const sessionStateDir = join(projectStateDir(tmpDir), 'sessions', sessionId, 'state')
      await fs.mkdir(sessionStateDir, { recursive: true })
      await fs.writeFile(
        join(sessionStateDir, 'session-persona.json'),
        JSON.stringify({
          persona_id: 'sidekick',
          selected_from: ['sidekick'],
          timestamp: new Date().toISOString(),
        })
      )

      // Act: SessionEnd with 'other' should NOT cache persona
      await sup.handleSessionEnd(makeSessionEndEvent(sessionId, 'other'))

      // Assert: no cached persona
      expect(sup.consumeCachedPersona()).toBeNull()
    })

    it('shuts down session services via serviceFactory', async () => {
      const { sup } = await createTestDaemon(tmpDir)
      const sessionId = 'test-session-shutdown'

      // Spy on serviceFactory.shutdownSession (stays on Daemon)
      const shutdownSpy = vi.spyOn(sup.serviceFactory, 'shutdownSession').mockResolvedValue(undefined)

      // Act
      await sup.handleSessionEnd(makeSessionEndEvent(sessionId, 'other'))

      // Assert: shutdownSession called with the session ID
      expect(shutdownSpy).toHaveBeenCalledWith(sessionId)
    })
  })

  // -------------------------------------------------------------------------
  // State path redirection
  // -------------------------------------------------------------------------

  describe('state path redirection', () => {
    it('session log writer targets the redirected project state dir', async () => {
      const { daemon } = await createTestDaemon(tmpDir)
      const writerSessionsDir = (daemon as unknown as { sessionLogWriter: { sessionsDir: string } }).sessionLogWriter
        .sessionsDir
      expect(writerSessionsDir).toBe(join(projectStateDir(tmpDir), 'sessions'))
    })

    it('state service resolves sessions under the redirected project state dir', async () => {
      const { daemon } = await createTestDaemon(tmpDir)
      const stateSessionsDir = (
        daemon as unknown as { stateService: { sessionsDir(): string } }
      ).stateService.sessionsDir()
      expect(stateSessionsDir).toBe(join(projectStateDir(tmpDir), 'sessions'))
    })
  })

  // -------------------------------------------------------------------------
  // PostCompact: compaction signal
  // -------------------------------------------------------------------------

  describe('PostCompact', () => {
    function makePostCompactEvent(sessionId: string, trigger: 'manual' | 'auto' = 'auto'): PostCompactHookEvent {
      return {
        kind: 'hook',
        hook: 'PostCompact',
        context: { sessionId, timestamp: Date.now() },
        payload: { compactionTrigger: trigger, transcriptPath: '/tmp/fake.jsonl' },
      }
    }

    it('calls signalCompaction on the session transcript service', async () => {
      const { sup } = await createTestDaemon(tmpDir)
      const sessionId = 'test-session-postcompact'

      // Inject a mock transcript service into the serviceFactory's cache
      const signalCompactionSpy = vi.fn().mockResolvedValue(undefined)
      const mockTranscriptService: Partial<TranscriptService> = { signalCompaction: signalCompactionSpy }
      const implFactory = sup.serviceFactory as unknown as { getTranscriptServices(): Map<string, TranscriptService> }
      implFactory.getTranscriptServices().set(sessionId, mockTranscriptService as TranscriptService)

      // Access handlePostCompact via type-cast (private method)
      const daemonSup = sup as unknown as {
        handlePostCompact(event: PostCompactHookEvent, options?: { logger?: unknown }): Promise<unknown>
      }

      await daemonSup.handlePostCompact(makePostCompactEvent(sessionId, 'auto'))

      expect(signalCompactionSpy).toHaveBeenCalledOnce()
    })

    it('returns empty response when no transcript service is found', async () => {
      const { sup } = await createTestDaemon(tmpDir)

      // Neutralize durable-state recompute so the map-miss path resolves to {} and
      // this test isolates the no-transcript-service branch (not the recompute path).
      const personaSpy = vi
        .spyOn(featureReminders, 'resolvePersonaContextForSnapshot')
        .mockResolvedValue(undefined)
      const profileSpy = vi.spyOn(featureReminders, 'resolveUserProfileContextForSnapshot').mockResolvedValue(undefined)

      const daemonSup = sup as unknown as {
        handlePostCompact(event: PostCompactHookEvent, options?: { logger?: unknown }): Promise<unknown>
      }

      const result = await daemonSup.handlePostCompact(makePostCompactEvent('no-such-session'))
      expect(result).toEqual({})

      personaSpy.mockRestore()
      profileSpy.mockRestore()
    })

    it('returns empty response when sessionId is missing', async () => {
      const { sup } = await createTestDaemon(tmpDir)

      const daemonSup = sup as unknown as {
        handlePostCompact(event: PostCompactHookEvent, options?: { logger?: unknown }): Promise<unknown>
      }

      const eventWithNoSession = {
        kind: 'hook' as const,
        hook: 'PostCompact' as const,
        context: { sessionId: '', timestamp: Date.now() },
        payload: { compactionTrigger: 'auto' as const, transcriptPath: '/tmp/fake.jsonl' },
      }

      const result = await daemonSup.handlePostCompact(eventWithNoSession)
      expect(result).toEqual({})
    })
  })

  // -------------------------------------------------------------------------
  // PreCompact snapshot + PostCompact re-injection
  // -------------------------------------------------------------------------

  describe('PreCompact snapshot and PostCompact re-injection', () => {
    function makePreCompactEvent(sessionId: string): PreCompactHookEvent {
      return {
        kind: 'hook',
        hook: 'PreCompact',
        context: { sessionId, timestamp: Date.now() },
        payload: { transcriptPath: '/tmp/fake.jsonl', transcriptSnapshotPath: '/tmp/fake-snap.jsonl' },
      }
    }

    function makePostCompactEvent(sessionId: string): PostCompactHookEvent {
      return {
        kind: 'hook',
        hook: 'PostCompact',
        context: { sessionId, timestamp: Date.now() },
        payload: { compactionTrigger: 'auto', transcriptPath: '/tmp/fake.jsonl' },
      }
    }

    type DaemonSup = {
      handlePreCompact(event: PreCompactHookEvent, options?: { logger?: unknown }): Promise<void>
      handlePostCompact(
        event: PostCompactHookEvent,
        options?: { logger?: unknown }
      ): Promise<{ additionalContext?: string }>
    }

    it('returns compaction snapshot as additionalContext when PreCompact ran first', async () => {
      const { sup } = await createTestDaemon(tmpDir)
      const sessionId = 'snap-test-session'

      // Mock the resolve functions used by handlePreCompact (generated from durable state,
      // not from the staging service which is empty after SessionStart consumption)
      const personaSpy = vi
        .spyOn(featureReminders, 'resolvePersonaContextForSnapshot')
        .mockResolvedValue('You are Quark. Act accordingly.')
      const profileSpy = vi.spyOn(featureReminders, 'resolveUserProfileContextForSnapshot').mockResolvedValue(undefined)

      const daemonSup = sup as unknown as DaemonSup

      // Fire PreCompact → snapshot captured
      await daemonSup.handlePreCompact(makePreCompactEvent(sessionId))

      // Fire PostCompact → snapshot returned
      const result = await daemonSup.handlePostCompact(makePostCompactEvent(sessionId))

      expect(result.additionalContext).toContain('Context was compacted')
      expect(result.additionalContext).toContain('You are Quark')
      personaSpy.mockRestore()
      profileSpy.mockRestore()
    })

    it('returns empty response when no PreCompact snapshot exists', async () => {
      const { sup } = await createTestDaemon(tmpDir)
      const sessionId = 'no-snap-session'

      // Neutralize durable-state recompute so the map-miss path stays empty and this
      // test isolates the no-PreCompact-snapshot branch (not the recompute path).
      const personaSpy = vi
        .spyOn(featureReminders, 'resolvePersonaContextForSnapshot')
        .mockResolvedValue(undefined)
      const profileSpy = vi.spyOn(featureReminders, 'resolveUserProfileContextForSnapshot').mockResolvedValue(undefined)

      const daemonSup = sup as unknown as DaemonSup

      // PostCompact without PreCompact and no durable context → no snapshot
      const result = await daemonSup.handlePostCompact(makePostCompactEvent(sessionId))
      expect(result.additionalContext).toBeUndefined()

      personaSpy.mockRestore()
      profileSpy.mockRestore()
    })

    it('consumes snapshot once — second PostCompact returns no additionalContext', async () => {
      const { sup } = await createTestDaemon(tmpDir)
      const sessionId = 'once-snap-session'

      const personaSpy = vi
        .spyOn(featureReminders, 'resolvePersonaContextForSnapshot')
        .mockResolvedValue('Persona context here.')
      const profileSpy = vi.spyOn(featureReminders, 'resolveUserProfileContextForSnapshot').mockResolvedValue(undefined)

      const daemonSup = sup as unknown as DaemonSup

      await daemonSup.handlePreCompact(makePreCompactEvent(sessionId))

      const first = await daemonSup.handlePostCompact(makePostCompactEvent(sessionId))
      expect(first.additionalContext).toBeDefined()

      // The stored snapshot is consumed once. Neutralize durable-state recompute so the
      // second call's map-miss resolves to nothing, isolating the once-from-map contract.
      personaSpy.mockResolvedValue(undefined)
      profileSpy.mockResolvedValue(undefined)

      const second = await daemonSup.handlePostCompact(makePostCompactEvent(sessionId))
      expect(second.additionalContext).toBeUndefined()

      personaSpy.mockRestore()
      profileSpy.mockRestore()
    })

    it('recomputes the snapshot when the in-memory map is empty (no PreCompact)', async () => {
      const { sup } = await createTestDaemon(tmpDir)
      const sessionId = 'recompute-snap-session'

      // Durable persona/user state resolves to content (same arrangement as the
      // happy-path test) but PreCompact is never fired, so compactionSnapshots has
      // no entry — simulating a daemon restart/eviction between the two hooks.
      const personaSpy = vi
        .spyOn(featureReminders, 'resolvePersonaContextForSnapshot')
        .mockResolvedValue('You are Quark. Act accordingly.')
      const profileSpy = vi.spyOn(featureReminders, 'resolveUserProfileContextForSnapshot').mockResolvedValue(undefined)

      const daemonSup = sup as unknown as DaemonSup

      // No handlePreCompact call here — go straight to PostCompact.
      const result = await daemonSup.handlePostCompact(makePostCompactEvent(sessionId))

      expect(result).toHaveProperty('additionalContext')
      expect(result.additionalContext).toContain('Re-establishing session context')

      personaSpy.mockRestore()
      profileSpy.mockRestore()
    })

    it('returns no additionalContext when no durable context resolves', async () => {
      const { sup } = await createTestDaemon(tmpDir)
      const sessionId = 'recompute-empty-session'

      // Persona/user resolvers yield nothing → buildCompactionSnapshot returns undefined.
      const personaSpy = vi
        .spyOn(featureReminders, 'resolvePersonaContextForSnapshot')
        .mockResolvedValue(undefined)
      const profileSpy = vi.spyOn(featureReminders, 'resolveUserProfileContextForSnapshot').mockResolvedValue(undefined)

      const daemonSup = sup as unknown as DaemonSup

      const result = await daemonSup.handlePostCompact(makePostCompactEvent(sessionId))

      expect(result).toEqual({})

      personaSpy.mockRestore()
      profileSpy.mockRestore()
    })
  })
})
