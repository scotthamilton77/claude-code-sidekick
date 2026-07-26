/**
 * Tests for the throttle handlers in stage-default-user-prompt.ts
 *
 * Two concerns live here:
 *
 * 1. Invocation-time context. All daemon-only handlers must use the ctx
 *    parameter passed at invocation time, not a closed-over registration
 *    context (which may have staging: null).
 *    Root cause: commit 72177d0 consolidated isDaemonContext guards into a
 *    single early-return, replacing invocation-time ctx with closed-over
 *    daemonCtx captured at registration time.
 *
 * 2. Throttle semantics (sidekick-vctm / sidekick-ua8r). The interval is
 *    measured in conversation TURNS and the payload is re-resolved from the
 *    YAML asset at re-stage time. These tests drive a realistic transcript
 *    event stream — one UserPrompt plus ~20 AssistantMessage events per turn —
 *    because the original defect was invisible to any test that fires a single
 *    event with a pre-seeded counter.
 *
 * @see packages/feature-reminders/src/handlers/staging/stage-default-user-prompt.ts
 */

import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { StateService } from '@sidekick/core'
import type {
  DaemonContext,
  HandlerRegistration,
  HandlerContext,
  TranscriptEvent,
  TranscriptMetrics,
  SessionStartHookEvent,
  ReminderThrottleState,
} from '@sidekick/types'
import {
  createMockDaemonContext,
  createDefaultMetrics,
  MockAssetResolver,
  MockHandlerRegistry,
  MockLogger,
  MockStagingService,
  MockStateService,
  MockConfigService,
} from '@sidekick/testing-fixtures'
import { registerStageDefaultUserPrompt } from '../stage-default-user-prompt.js'
import { createRemindersState } from '../../../state.js'
import { ReminderIds } from '../../../types.js'

// ============================================================================
// Helpers
// ============================================================================

/**
 * Create a registration context (simulates daemon.ts line 1770).
 * We use a normal DaemonContext — the key insight is that handler registration
 * captures `this` reference. The test proves handlers use the INVOCATION context
 * (passed as second arg) not the registration context.
 */
function createRegistrationContext(): DaemonContext & { handlers: MockHandlerRegistry } {
  const handlers = new MockHandlerRegistry()
  const ctx = createMockDaemonContext({ handlers })
  return ctx as DaemonContext & { handlers: MockHandlerRegistry }
}

/**
 * Create a separate invocation context with real mock services.
 * This is what HandlerRegistryImpl.setContext() would provide at runtime.
 */
function createInvocationContext(): DaemonContext & {
  staging: MockStagingService
  stateService: MockStateService
  config: MockConfigService
  assets: MockAssetResolver
} {
  const config = new MockConfigService()
  config.set({
    features: {
      reminders: {
        enabled: true,
        settings: {
          reminder_thresholds: {
            [ReminderIds.USER_PROMPT_SUBMIT]: 3,
          },
        },
      },
    },
  })

  const assets = new MockAssetResolver()
  assets.register(`reminders/${ReminderIds.USER_PROMPT_SUBMIT}.yaml`, upsYaml('Standard user prompt reminder'))

  return createMockDaemonContext({
    staging: new MockStagingService(),
    stateService: new MockStateService(),
    assets,
    config,
  }) as DaemonContext & {
    staging: MockStagingService
    stateService: MockStateService
    config: MockConfigService
    assets: MockAssetResolver
  }
}

/** Build a user-prompt-submit reminder YAML with the given body. */
function upsYaml(additionalContext: string): string {
  return [
    `id: ${ReminderIds.USER_PROMPT_SUBMIT}`,
    'blocking: false',
    'priority: 10',
    'persistent: false',
    `additionalContext: "${additionalContext}"`,
  ].join('\n')
}

function createTranscriptEvent(
  eventType: 'UserPrompt' | 'AssistantMessage' | 'BulkProcessingComplete',
  sessionId: string,
  overrides?: { isBulkProcessing?: boolean; metrics?: TranscriptMetrics }
): TranscriptEvent {
  return {
    kind: 'transcript',
    eventType,
    context: { sessionId, timestamp: Date.now() },
    payload: {
      lineNumber: 1,
      entry: { type: 'text' },
    },
    metadata: {
      transcriptPath: '/mock/transcript.jsonl',
      metrics: overrides?.metrics ?? {
        ...createDefaultMetrics(),
        turnCount: 5,
        toolCount: 3,
        toolsThisTurn: 1,
        messageCount: 10,
      },
      isBulkProcessing: overrides?.isBulkProcessing ?? false,
    },
  }
}

function createSessionStartEvent(sessionId: string): SessionStartHookEvent {
  return {
    kind: 'hook',
    hook: 'SessionStart',
    context: {
      sessionId,
      timestamp: Date.now(),
    },
    payload: {
      startType: 'startup',
      transcriptPath: '/mock/transcript.jsonl',
    },
  }
}

// ---------------------------------------------------------------------------
// Realistic transcript stream harness
// ---------------------------------------------------------------------------

/**
 * Deliver a transcript event to a handler only if its own filter declares that
 * event type — the same gate HandlerRegistryImpl applies at runtime.
 *
 * This is what makes the original defect observable: a handler that declares
 * `AssistantMessage` receives ~20 extra events per turn, which is precisely
 * what rolled the message counter over several times inside a single turn.
 */
async function dispatchTranscriptEvent(
  handler: HandlerRegistration<HandlerContext>,
  eventType: 'UserPrompt' | 'AssistantMessage',
  ctx: DaemonContext,
  sessionId: string,
  metrics: TranscriptMetrics
): Promise<void> {
  if (handler.filter.kind !== 'transcript') return
  if (!handler.filter.eventTypes.includes(eventType)) return
  const event = createTranscriptEvent(eventType, sessionId, { metrics })
  await handler.handler(event, ctx as unknown as HandlerContext)
}

/**
 * Play one agentic turn against the handler, advancing metrics exactly the way
 * transcript-metrics-engine.ts does: turnCount increments once, on the real
 * user prompt; messageCount increments on every transcript entry.
 */
async function playTurn(
  handler: HandlerRegistration<HandlerContext>,
  ctx: DaemonContext,
  sessionId: string,
  metrics: TranscriptMetrics,
  assistantSteps: number
): Promise<void> {
  metrics.turnCount++
  metrics.messageCount++
  metrics.toolsThisTurn = 0
  await dispatchTranscriptEvent(handler, 'UserPrompt', ctx, sessionId, metrics)

  for (let step = 0; step < assistantSteps; step++) {
    metrics.messageCount++
    metrics.toolsThisTurn++
    await dispatchTranscriptEvent(handler, 'AssistantMessage', ctx, sessionId, metrics)
  }
}

// ============================================================================
// Tests
// ============================================================================

describe('throttle-restage handlers use invocation-time context', () => {
  const SESSION_ID = 'test-session-123'
  let registrationCtx: DaemonContext & { handlers: MockHandlerRegistry }
  let invocationCtx: ReturnType<typeof createInvocationContext>

  beforeEach(() => {
    vi.restoreAllMocks()

    registrationCtx = createRegistrationContext()
    invocationCtx = createInvocationContext()

    // Register handlers using the registration context
    registerStageDefaultUserPrompt(registrationCtx)
  })

  it('Handler 6 (throttle-restage) calls stageReminder on invocation context', async () => {
    // Seed throttle state in the INVOCATION context's state service
    const throttleStatePath = invocationCtx.stateService.sessionStatePath(SESSION_ID, 'reminder-throttle.json')
    const throttleState: ReminderThrottleState = {
      [ReminderIds.USER_PROMPT_SUBMIT]: {
        lastStagedTurnCount: 2, // threshold is 3; event metrics report turn 5
        targetHook: 'UserPromptSubmit',
        templateContext: {},
      },
    }
    invocationCtx.stateService.setStored(throttleStatePath, throttleState)

    // Spy on invocation context's staging service
    const stageSpy = vi.spyOn(invocationCtx.staging, 'stageReminder')

    // Get the throttle-restage handler
    const handler = registrationCtx.handlers.getHandler('reminders:throttle-restage')
    expect(handler).toBeDefined()

    // Fire the handler with INVOCATION context (simulating HandlerRegistryImpl dispatch)
    const event = createTranscriptEvent('UserPrompt', SESSION_ID)
    await handler!.handler(event, invocationCtx as unknown as Record<string, unknown>)

    // Should have called stageReminder on the INVOCATION context's staging service
    expect(stageSpy).toHaveBeenCalledTimes(1)
    expect(stageSpy).toHaveBeenCalledWith(
      'UserPromptSubmit',
      ReminderIds.USER_PROMPT_SUBMIT,
      expect.objectContaining({
        name: ReminderIds.USER_PROMPT_SUBMIT,
        stagedAt: expect.objectContaining({
          turnCount: 5,
          toolsThisTurn: 1,
          toolCount: 3,
        }),
      }),
      undefined
    )
  })

  it('Handler 6 uses invocation context config for thresholds', async () => {
    // Default threshold for user-prompt-submit is 5; the invocation context
    // overrides it to 3, and the event reports turn 5 against an anchor of 2.
    const throttleStatePath = invocationCtx.stateService.sessionStatePath(SESSION_ID, 'reminder-throttle.json')
    invocationCtx.stateService.setStored(throttleStatePath, {
      [ReminderIds.USER_PROMPT_SUBMIT]: {
        lastStagedTurnCount: 2,
        targetHook: 'UserPromptSubmit',
        templateContext: {},
      },
    })

    const stageSpy = vi.spyOn(invocationCtx.staging, 'stageReminder')

    const handler = registrationCtx.handlers.getHandler('reminders:throttle-restage')
    const event = createTranscriptEvent('UserPrompt', SESSION_ID)
    await handler!.handler(event, invocationCtx as unknown as Record<string, unknown>)

    expect(stageSpy).toHaveBeenCalledTimes(1)
  })

  it('Handler 4 (throttle-reset-session-start) uses invocation context stateService', async () => {
    const throttleStatePath = invocationCtx.stateService.sessionStatePath(SESSION_ID, 'reminder-throttle.json')
    invocationCtx.stateService.setStored(throttleStatePath, {
      [ReminderIds.USER_PROMPT_SUBMIT]: {
        lastStagedTurnCount: 5,
        targetHook: 'UserPromptSubmit',
        templateContext: {},
      },
    })

    const handler = registrationCtx.handlers.getHandler('reminders:throttle-reset-session-start')
    expect(handler).toBeDefined()

    const event = createSessionStartEvent(SESSION_ID)
    await handler!.handler(event, invocationCtx as unknown as Record<string, unknown>)

    // Verify the anchor was cleared via the invocation context's state service
    const stored = invocationCtx.stateService.getStored(throttleStatePath) as ReminderThrottleState
    expect(stored[ReminderIds.USER_PROMPT_SUBMIT].lastStagedTurnCount).toBeNull()
  })

  it('Handler 5 (throttle-reset-bulk) uses invocation context stateService', async () => {
    const throttleStatePath = invocationCtx.stateService.sessionStatePath(SESSION_ID, 'reminder-throttle.json')
    invocationCtx.stateService.setStored(throttleStatePath, {
      [ReminderIds.USER_PROMPT_SUBMIT]: {
        lastStagedTurnCount: 7,
        targetHook: 'UserPromptSubmit',
        templateContext: {},
      },
    })

    const handler = registrationCtx.handlers.getHandler('reminders:throttle-reset-bulk')
    expect(handler).toBeDefined()

    // BulkProcessingComplete with isBulkProcessing=false (post-bulk signal)
    const event = createTranscriptEvent('BulkProcessingComplete', SESSION_ID, {
      isBulkProcessing: false,
    })
    await handler!.handler(event, invocationCtx as unknown as Record<string, unknown>)

    const stored = invocationCtx.stateService.getStored(throttleStatePath) as ReminderThrottleState
    expect(stored[ReminderIds.USER_PROMPT_SUBMIT].lastStagedTurnCount).toBeNull()
  })

  it('Handler 3 (throttle-register) uses invocation context stateService', async () => {
    const handler = registrationCtx.handlers.getHandler('reminders:throttle-register-ups-session-start')
    expect(handler).toBeDefined()

    const event = createSessionStartEvent(SESSION_ID)
    await handler!.handler(event, invocationCtx as unknown as Record<string, unknown>)

    // Verify throttle state was written via invocation context's state service,
    // carrying the template variables (and NOT a snapshot of the reminder text)
    const throttleStatePath = invocationCtx.stateService.sessionStatePath(SESSION_ID, 'reminder-throttle.json')
    const stored = invocationCtx.stateService.getStored(throttleStatePath) as ReminderThrottleState
    const entry = stored[ReminderIds.USER_PROMPT_SUBMIT]
    expect(entry).toBeDefined()
    expect(entry.lastStagedTurnCount).toBeNull()
    expect(entry.templateContext).toEqual({ sessionId: SESSION_ID })
    expect(JSON.stringify(entry)).not.toContain('Standard user prompt reminder')
  })

  it('re-stages the caveman-mode reminder via its default throttle threshold', async () => {
    // Regression: caveman-mode reminder is persistent:false, so it survives
    // re-injection ONLY via the throttle-replay loop. That loop hard-skips any
    // reminder whose ID has no entry in reminder_thresholds. Use a context that
    // relies on the PRODUCTION default thresholds (no reminder_thresholds
    // override) so this exercises DEFAULT_REMINDERS_SETTINGS — the real bug.
    const defaultsConfig = new MockConfigService()
    const defaultsAssets = new MockAssetResolver()
    defaultsAssets.register(
      `reminders/${ReminderIds.CAVEMAN_MODE}.yaml`,
      [
        `id: ${ReminderIds.CAVEMAN_MODE}`,
        'blocking: false',
        'priority: 5',
        'persistent: false',
        'additionalContext: "{{caveman_directive}}"',
      ].join('\n')
    )
    const defaultsCtx = createMockDaemonContext({
      staging: new MockStagingService(),
      stateService: new MockStateService(),
      assets: defaultsAssets,
      config: defaultsConfig,
    }) as DaemonContext & { staging: MockStagingService; stateService: MockStateService }

    // Seed a caveman-mode entry whose anchor is one turn beyond the default
    // threshold (8) relative to the event's turnCount of 5 -> re-stage.
    const throttleStatePath = defaultsCtx.stateService.sessionStatePath(SESSION_ID, 'reminder-throttle.json')
    defaultsCtx.stateService.setStored(throttleStatePath, {
      [ReminderIds.CAVEMAN_MODE]: {
        lastStagedTurnCount: 0,
        targetHook: 'UserPromptSubmit',
        templateContext: { caveman_directive: 'UGG. SPEAK SHORT.' },
      },
    } satisfies ReminderThrottleState)

    const stageSpy = vi.spyOn(defaultsCtx.staging, 'stageReminder')

    const handler = registrationCtx.handlers.getHandler('reminders:throttle-restage')
    expect(handler).toBeDefined()

    const event = createTranscriptEvent('UserPrompt', SESSION_ID, {
      metrics: { ...createDefaultMetrics(), turnCount: 8 },
    })
    await handler!.handler(event, defaultsCtx as unknown as Record<string, unknown>)

    expect(stageSpy).toHaveBeenCalledTimes(1)
    expect(stageSpy).toHaveBeenCalledWith(
      'UserPromptSubmit',
      ReminderIds.CAVEMAN_MODE,
      expect.objectContaining({
        name: ReminderIds.CAVEMAN_MODE,
        // Interpolated from the stored template context, not from a cached blob
        additionalContext: 'UGG. SPEAK SHORT.',
      }),
      undefined
    )
  })

  it('proves handlers use ctx param not closed-over registration context', async () => {
    // The registration and invocation contexts are DIFFERENT objects
    expect(registrationCtx).not.toBe(invocationCtx)
    expect(registrationCtx.staging).not.toBe(invocationCtx.staging)
    expect(registrationCtx.stateService).not.toBe(invocationCtx.stateService)

    // Seed state only in invocation context
    const throttleStatePath = invocationCtx.stateService.sessionStatePath(SESSION_ID, 'reminder-throttle.json')
    invocationCtx.stateService.setStored(throttleStatePath, {
      [ReminderIds.USER_PROMPT_SUBMIT]: {
        lastStagedTurnCount: 2,
        targetHook: 'UserPromptSubmit',
        templateContext: {},
      },
    })

    // Spy on BOTH contexts' staging services
    const invocationStageSpy = vi.spyOn(invocationCtx.staging, 'stageReminder')
    const registrationStageSpy = vi.spyOn(registrationCtx.staging, 'stageReminder')

    const handler = registrationCtx.handlers.getHandler('reminders:throttle-restage')
    const event = createTranscriptEvent('UserPrompt', SESSION_ID)
    await handler!.handler(event, invocationCtx as unknown as Record<string, unknown>)

    // Invocation context's staging should be called, not registration context's
    expect(invocationStageSpy).toHaveBeenCalledTimes(1)
    expect(registrationStageSpy).not.toHaveBeenCalled()
  })
})

// ============================================================================
// sidekick-vctm: the throttle unit is TURNS, not transcript messages
// ============================================================================

describe('throttle interval is measured in conversation turns', () => {
  const SESSION_ID = 'turn-stream-session'
  /** Agentic steps per turn — measured at ~27 messages/turn in a real session. */
  const ASSISTANT_STEPS_PER_TURN = 20
  const THRESHOLD = 5

  let handlers: MockHandlerRegistry
  let ctx: DaemonContext & { staging: MockStagingService; stateService: MockStateService; assets: MockAssetResolver }
  let handler: HandlerRegistration<HandlerContext>
  let metrics: TranscriptMetrics

  beforeEach(async () => {
    vi.restoreAllMocks()

    handlers = new MockHandlerRegistry()
    const config = new MockConfigService()
    config.set({
      features: {
        reminders: {
          enabled: true,
          settings: { reminder_thresholds: { [ReminderIds.USER_PROMPT_SUBMIT]: THRESHOLD } },
        },
      },
    })
    const assets = new MockAssetResolver()
    assets.register(`reminders/${ReminderIds.USER_PROMPT_SUBMIT}.yaml`, upsYaml('v1 body'))

    ctx = createMockDaemonContext({
      handlers,
      staging: new MockStagingService(),
      stateService: new MockStateService(),
      assets,
      config,
    }) as typeof ctx

    registerStageDefaultUserPrompt(ctx)
    handler = handlers.getHandler('reminders:throttle-restage')!

    // Simulate the SessionStart registration that owns this reminder
    const sessionStart = handlers.getHandler('reminders:throttle-register-ups-session-start')!
    await sessionStart.handler(createSessionStartEvent(SESSION_ID), ctx as unknown as HandlerContext)

    metrics = createDefaultMetrics()
  })

  it('does not subscribe to AssistantMessage events at all', () => {
    // The defect: filtering on AssistantMessage meant ~20 counter increments
    // per turn, so a "10 message" interval elapsed 2-3 times inside one turn.
    expect(handler.filter.kind).toBe('transcript')
    if (handler.filter.kind !== 'transcript') throw new Error('expected transcript filter')
    expect(handler.filter.eventTypes).toEqual(['UserPrompt'])
  })

  it('harness fidelity: a handler with the old filter really does see the flood', async () => {
    // Guards the suppression tests below from passing vacuously. A handler that
    // declares both event types — as `reminders:throttle-restage` used to —
    // receives 21 events per turn, which is the arithmetic that broke the
    // message-count throttle (21 events/turn vs a threshold of 10).
    const seen: string[] = []
    const probe: HandlerRegistration<HandlerContext> = {
      id: 'test:probe',
      priority: 50,
      filter: { kind: 'transcript', eventTypes: ['UserPrompt', 'AssistantMessage'] },
      handler: (event) => {
        seen.push((event as TranscriptEvent).eventType)
        return Promise.resolve()
      },
    }

    const probeMetrics = createDefaultMetrics()
    for (let turn = 0; turn < 3; turn++) {
      await playTurn(probe, ctx, SESSION_ID, probeMetrics, ASSISTANT_STEPS_PER_TURN)
    }

    expect(seen.filter((t) => t === 'UserPrompt')).toHaveLength(3)
    expect(seen.filter((t) => t === 'AssistantMessage')).toHaveLength(3 * ASSISTANT_STEPS_PER_TURN)
    // 63 increments across 3 turns would have crossed a threshold of 10 six times
    expect(seen.length).toBe(63)
  })

  it('suppresses re-staging for threshold-1 turns of a tool-heavy session', async () => {
    // 12 turns x 20 assistant steps = 252 transcript messages. Under the old
    // message-counting throttle this staged ~24 times (roughly twice per turn);
    // the reminder was therefore always waiting at the next prompt.
    const stageSpy = vi.spyOn(ctx.staging, 'stageReminder')
    const stagedOnTurn: number[] = []
    for (let turn = 0; turn < 12; turn++) {
      const before = stageSpy.mock.calls.length
      await playTurn(handler, ctx, SESSION_ID, metrics, ASSISTANT_STEPS_PER_TURN)
      if (stageSpy.mock.calls.length > before) stagedOnTurn.push(metrics.turnCount)
    }

    expect(metrics.messageCount).toBe(12 * (ASSISTANT_STEPS_PER_TURN + 1))
    // Turn 1 anchors the interval; re-stages land exactly THRESHOLD turns apart.
    expect(stagedOnTurn).toEqual([1 + THRESHOLD, 1 + 2 * THRESHOLD])
    expect(stageSpy).toHaveBeenCalledTimes(2)
  })

  it('a flood of assistant steps within one turn never triggers a re-stage', async () => {
    // Anchor the interval on turn 1.
    await playTurn(handler, ctx, SESSION_ID, metrics, 0)
    const stageSpy = vi.spyOn(ctx.staging, 'stageReminder')

    // 200 agentic steps, no new user prompt.
    for (let step = 0; step < 200; step++) {
      metrics.messageCount++
      await dispatchTranscriptEvent(handler, 'AssistantMessage', ctx, SESSION_ID, metrics)
    }

    expect(stageSpy).not.toHaveBeenCalled()
  })

  it('local-command output does not advance the interval', async () => {
    // transcript-metrics-engine emits UserPrompt for local-command stdout
    // (e.g. /context) WITHOUT incrementing turnCount. Counting event arrivals
    // instead of turnCount would let slash-command noise trip the throttle.
    await playTurn(handler, ctx, SESSION_ID, metrics, 0) // anchors at turn 1
    const stageSpy = vi.spyOn(ctx.staging, 'stageReminder')

    for (let i = 0; i < 50; i++) {
      metrics.messageCount++ // turnCount deliberately unchanged
      await dispatchTranscriptEvent(handler, 'UserPrompt', ctx, SESSION_ID, metrics)
    }

    expect(stageSpy).not.toHaveBeenCalled()
  })

  it('records the turn anchor in state rather than a message counter', async () => {
    for (let turn = 0; turn < 6; turn++) {
      await playTurn(handler, ctx, SESSION_ID, metrics, ASSISTANT_STEPS_PER_TURN)
    }

    const state = await createRemindersState(ctx.stateService).reminderThrottle.read(SESSION_ID)
    expect(state.data[ReminderIds.USER_PROMPT_SUBMIT].lastStagedTurnCount).toBe(1 + THRESHOLD)
  })
})

// ============================================================================
// sidekick-ua8r: re-staged payload is re-resolved, never replayed from cache
// ============================================================================

describe('throttle re-staging serves current asset text', () => {
  const SESSION_ID = 'freshness-session'
  const THRESHOLD = 2

  let handlers: MockHandlerRegistry
  let assets: MockAssetResolver
  let logger: MockLogger
  let ctx: DaemonContext & { staging: MockStagingService; stateService: MockStateService }
  let handler: HandlerRegistration<HandlerContext>
  let metrics: TranscriptMetrics

  beforeEach(async () => {
    vi.restoreAllMocks()

    handlers = new MockHandlerRegistry()
    logger = new MockLogger()
    assets = new MockAssetResolver()
    assets.register(`reminders/${ReminderIds.USER_PROMPT_SUBMIT}.yaml`, upsYaml('ORIGINAL text for {{sessionId}}'))

    const config = new MockConfigService()
    config.set({
      features: {
        reminders: {
          enabled: true,
          settings: { reminder_thresholds: { [ReminderIds.USER_PROMPT_SUBMIT]: THRESHOLD } },
        },
      },
    })

    ctx = createMockDaemonContext({
      handlers,
      assets,
      logger,
      staging: new MockStagingService(),
      stateService: new MockStateService(),
      config,
    }) as typeof ctx

    registerStageDefaultUserPrompt(ctx)
    handler = handlers.getHandler('reminders:throttle-restage')!

    const sessionStart = handlers.getHandler('reminders:throttle-register-ups-session-start')!
    await sessionStart.handler(createSessionStartEvent(SESSION_ID), ctx as unknown as HandlerContext)

    metrics = createDefaultMetrics()
  })

  it('picks up an asset edit made mid-session', async () => {
    // Turn 1 anchors; turn 3 re-stages with the original text.
    for (let turn = 0; turn < 3; turn++) {
      await playTurn(handler, ctx, SESSION_ID, metrics, 5)
    }
    expect(ctx.staging.getRemindersForHook('UserPromptSubmit')[0].additionalContext).toBe(
      `ORIGINAL text for ${SESSION_ID}`
    )

    // The user edits the reminder asset while the session is running.
    assets.register(`reminders/${ReminderIds.USER_PROMPT_SUBMIT}.yaml`, upsYaml('EDITED text for {{sessionId}}'))

    // Next interval must serve the edited body, not the SessionStart snapshot.
    for (let turn = 0; turn < THRESHOLD; turn++) {
      await playTurn(handler, ctx, SESSION_ID, metrics, 5)
    }
    expect(ctx.staging.getRemindersForHook('UserPromptSubmit')[0].additionalContext).toBe(
      `EDITED text for ${SESSION_ID}`
    )
  })

  it('never writes reminder text into throttle state', async () => {
    for (let turn = 0; turn < 3; turn++) {
      await playTurn(handler, ctx, SESSION_ID, metrics, 5)
    }

    const state = await createRemindersState(ctx.stateService).reminderThrottle.read(SESSION_ID)
    expect(JSON.stringify(state.data)).not.toContain('ORIGINAL text')
    expect(state.data[ReminderIds.USER_PROMPT_SUBMIT].templateContext).toEqual({ sessionId: SESSION_ID })
  })

  it('advances the anchor when the asset cannot be resolved, so retries are bounded to one per interval', async () => {
    await playTurn(handler, ctx, SESSION_ID, metrics, 5) // anchor at turn 1
    assets.reset()
    // resolveReminder falls back to <cwd>/assets/sidekick — point it at nothing
    vi.spyOn(process, 'cwd').mockReturnValue('/nonexistent')

    const stageSpy = vi.spyOn(ctx.staging, 'stageReminder')
    for (let turn = 0; turn < THRESHOLD; turn++) {
      await playTurn(handler, ctx, SESSION_ID, metrics, 5)
    }

    // Nothing is staged, but the anchor MOVES to the turn the failure was seen.
    // Holding it put would re-enter the resolve branch on every subsequent
    // UserPrompt — including local-command output, which emits UserPrompt without
    // advancing turnCount — producing unbounded asset reads and warn logs.
    expect(stageSpy).not.toHaveBeenCalled()
    const state = await createRemindersState(ctx.stateService).reminderThrottle.read(SESSION_ID)
    expect(state.data[ReminderIds.USER_PROMPT_SUBMIT].lastStagedTurnCount).toBe(1 + THRESHOLD)

    // One retry per interval, not one per event: replaying the same turn count
    // (what a local command does) must not trigger another resolve attempt.
    const warnsAfterFirstFailure = logger.getLogsByLevel('warn').length
    expect(warnsAfterFirstFailure).toBe(1)
    await dispatchTranscriptEvent(handler, 'UserPrompt', ctx, SESSION_ID, metrics)
    expect(logger.getLogsByLevel('warn')).toHaveLength(warnsAfterFirstFailure)

    // Once the asset is repaired the next interval re-stages normally.
    assets.register(`reminders/${ReminderIds.USER_PROMPT_SUBMIT}.yaml`, upsYaml('RESTORED text for {{sessionId}}'))
    for (let turn = 0; turn < THRESHOLD; turn++) {
      await playTurn(handler, ctx, SESSION_ID, metrics, 5)
    }
    expect(stageSpy).toHaveBeenCalledTimes(1)
    expect(ctx.staging.getRemindersForHook('UserPromptSubmit')[0].additionalContext).toBe(
      `RESTORED text for ${SESSION_ID}`
    )
  })
})

// ============================================================================
// Mid-upgrade migration, driven through the production read path
// ============================================================================

/**
 * A session already running when the turn-based throttle ships still has the
 * pre-migration entry shape on disk (`messagesSinceLastStaging` + `cachedReminder`,
 * no `templateContext`). Asserting the schema in isolation is not enough — what
 * matters is what the real StateService hands the re-stage handler, because an
 * entry that survived with an empty context would re-resolve the asset with no
 * variables and inject a literal `{{sessionId}}` into the user's prompt.
 *
 * These tests use the real StateService against a temp directory so the whole
 * chain runs: JSON on disk -> ReminderThrottleStateSchema.safeParse -> corrupt
 * recovery -> default value -> handler 6.
 */
describe('pre-migration throttle state read through the real StateService', () => {
  const SESSION_ID = 'migration-session'
  const THRESHOLD = 2

  /** Entry shape written by the build that shipped before the turn-based rewrite. */
  const LEGACY_ENTRY = {
    messagesSinceLastStaging: 7,
    targetHook: 'UserPromptSubmit',
    cachedReminder: {
      name: ReminderIds.USER_PROMPT_SUBMIT,
      blocking: false,
      priority: 10,
      persistent: false,
      additionalContext: 'stale baked text',
    },
  }

  let tmpRoot: string
  let stateService: StateService

  beforeEach(async () => {
    vi.restoreAllMocks()
    tmpRoot = await mkdtemp(join(tmpdir(), 'sidekick-throttle-migration-'))
    // stateDir: '' selects user scope, where projectRoot is used as the state root as-is.
    stateService = new StateService(tmpRoot, { stateDir: '' })
  })

  afterEach(async () => {
    await rm(tmpRoot, { recursive: true, force: true })
  })

  /** Write raw JSON to the throttle state path, bypassing write-side validation. */
  async function seedLegacyState(contents: Record<string, unknown>): Promise<string> {
    const path = createRemindersState(stateService).reminderThrottle.getPath(SESSION_ID)
    await mkdir(dirname(path), { recursive: true })
    await writeFile(path, JSON.stringify(contents, null, 2), 'utf-8')
    return path
  }

  it('falls back to an empty map instead of surfacing an entry with no template context', async () => {
    await seedLegacyState({ [ReminderIds.USER_PROMPT_SUBMIT]: LEGACY_ENTRY })

    const result = await createRemindersState(stateService).reminderThrottle.read(SESSION_ID)

    expect(result.source).toBe('recovered')
    expect(result.data).toEqual({})
  })

  it('drops every entry when only one is pre-migration shape', async () => {
    // z.record is all-or-nothing: there is no per-key recovery, so a single
    // legacy entry invalidates the file and the whole map falls back to {}.
    // That is safe — handler 6 early-returns on an empty map and SessionStart
    // re-registers each reminder with a real template context.
    await seedLegacyState({
      [ReminderIds.USER_PROMPT_SUBMIT]: LEGACY_ENTRY,
      'remember-your-persona': {
        lastStagedTurnCount: 3,
        targetHook: 'UserPromptSubmit',
        templateContext: { persona_name: 'Skippy' },
      },
    })

    const result = await createRemindersState(stateService).reminderThrottle.read(SESSION_ID)

    expect(result.data).toEqual({})
  })

  it('moves the pre-migration file aside so the next read starts clean', async () => {
    const path = await seedLegacyState({ [ReminderIds.USER_PROMPT_SUBMIT]: LEGACY_ENTRY })

    await createRemindersState(stateService).reminderThrottle.read(SESSION_ID)

    expect(existsSync(path)).toBe(false)
    expect(existsSync(`${path}.bak`)).toBe(true)
  })

  it('never re-stages a reminder carrying an unresolved placeholder after upgrade', async () => {
    await seedLegacyState({ [ReminderIds.USER_PROMPT_SUBMIT]: LEGACY_ENTRY })

    const handlers = new MockHandlerRegistry()
    const assets = new MockAssetResolver()
    assets.register(`reminders/${ReminderIds.USER_PROMPT_SUBMIT}.yaml`, upsYaml('Reminder for {{sessionId}}'))

    const config = new MockConfigService()
    config.set({
      features: {
        reminders: {
          enabled: true,
          settings: { reminder_thresholds: { [ReminderIds.USER_PROMPT_SUBMIT]: THRESHOLD } },
        },
      },
    })

    const ctx = createMockDaemonContext({
      handlers,
      assets,
      config,
      staging: new MockStagingService(),
      // The real StateService is the point of this suite; the fixture's param is
      // typed to the mock, so cast at the boundary.
      stateService: stateService as unknown as MockStateService,
    }) as DaemonContext & { staging: MockStagingService }

    registerStageDefaultUserPrompt(ctx)
    const handler = handlers.getHandler('reminders:throttle-restage')!

    const metrics = createDefaultMetrics()
    for (let turn = 0; turn < THRESHOLD + 2; turn++) {
      await playTurn(handler, ctx, SESSION_ID, metrics, 5)
    }

    // Nothing re-staged at all — and in particular nothing containing `{{sessionId}}`.
    const staged = ctx.staging.getRemindersForHook('UserPromptSubmit')
    expect(staged).toHaveLength(0)

    // SessionStart re-registers with a real context, and the throttle resumes.
    const sessionStart = handlers.getHandler('reminders:throttle-register-ups-session-start')!
    await sessionStart.handler(createSessionStartEvent(SESSION_ID), ctx as unknown as HandlerContext)

    for (let turn = 0; turn < THRESHOLD + 1; turn++) {
      await playTurn(handler, ctx, SESSION_ID, metrics, 5)
    }

    const afterRegistration = ctx.staging.getRemindersForHook('UserPromptSubmit')
    expect(afterRegistration).toHaveLength(1)
    expect(afterRegistration[0].additionalContext).toBe(`Reminder for ${SESSION_ID}`)
  })
})
