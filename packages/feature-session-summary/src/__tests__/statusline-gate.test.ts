/**
 * Tests for the statusline availability gate and the call sites that honour it.
 *
 * Two things are being protected here:
 *
 * 1. FAIL OPEN. Skipping when a statusline IS live leaves the user with an
 *    empty statusline and no explanation, which is far worse than one wasted
 *    LLM call. Only a definitive "no statusline configured" may skip.
 * 2. The session SUMMARY is never gated. It titles sessions in the web UI
 *    picker/SummaryStrip and the `sidekick sessions` table, none of which
 *    involve a statusline.
 *
 * @see ../statusline-gate.ts
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import {
  createMockDaemonContext,
  MockLogger,
  MockLLMService,
  MockAssetResolver,
  MockStateService,
  MockTranscriptService,
  MockConfigService,
} from '@sidekick/testing-fixtures'
import type { DaemonContext, SessionSummaryState, EventContext, StatuslineAvailabilityProbe } from '@sidekick/types'
import { evaluateStatuslineGate } from '../statusline-gate.js'
import { orchestrateSideEffects, performAnalysis, resetAnalysisGuard } from '../handlers/update-summary.js'
import type { TranscriptEvent } from '@sidekick/core'
import {
  createSessionSummaryState,
  stagedSnarkyMessage,
  PERSONA_TRANSITION_PLACEHOLDER,
  type SessionSummaryStateAccessors,
} from '../state.js'
import { DEFAULT_SESSION_SUMMARY_CONFIG } from '../types.js'

const SESSION_ID = 'gate-session'
const SNARKY_PROMPT_FILE = 'prompts/snarky-message.prompt.txt'
const RESUME_PROMPT_FILE = 'prompts/resume-message.prompt.txt'

// ============================================================================
// Probe stubs
// ============================================================================

/** Definitively no statusline — the ONLY input allowed to suppress work. */
const noStatuslineProbe: StatuslineAvailabilityProbe = {
  check: () => Promise.resolve({ available: false, scope: 'none', reason: 'not-configured' }),
  invalidate: () => {},
}

const configuredProbe = (scope: 'user' | 'project' | 'both'): StatuslineAvailabilityProbe => ({
  check: () => Promise.resolve({ available: true, scope, reason: 'configured' }),
  invalidate: () => {},
})

const throwingProbe: StatuslineAvailabilityProbe = {
  check: () => Promise.reject(new Error('settings unreadable')),
  invalidate: () => {},
}

const indeterminateProbe: StatuslineAvailabilityProbe = {
  check: () =>
    Promise.resolve({ available: true, scope: 'unknown', reason: 'detection-error', error: 'malformed JSON' }),
  invalidate: () => {},
}

const malformedProbe = {
  check: () => Promise.resolve({ garbage: true }),
  invalidate: () => {},
} as unknown as StatuslineAvailabilityProbe

// ============================================================================
// Helpers
// ============================================================================

function createCtx(overrides?: {
  statuslineAvailability?: StatuslineAvailabilityProbe
  gateMessagesOnStatusline?: boolean
  logger?: MockLogger
  llm?: MockLLMService
  assets?: MockAssetResolver
  stateService?: MockStateService
  transcript?: MockTranscriptService
}): DaemonContext {
  const config = new MockConfigService()
  if (overrides?.gateMessagesOnStatusline !== undefined) {
    config.set({
      features: {
        'session-summary': {
          enabled: true,
          settings: { gateMessagesOnStatusline: overrides.gateMessagesOnStatusline },
        },
      },
    })
  }

  return createMockDaemonContext({
    config,
    logger: overrides?.logger ?? new MockLogger(),
    llm: overrides?.llm ?? new MockLLMService(),
    assets: overrides?.assets ?? new MockAssetResolver(),
    stateService: overrides?.stateService ?? new MockStateService(),
    transcript: overrides?.transcript ?? new MockTranscriptService(),
    ...(overrides?.statuslineAvailability ? { statuslineAvailability: overrides.statuslineAvailability } : {}),
  })
}

function createSummary(overrides?: Partial<SessionSummaryState>): SessionSummaryState {
  return {
    session_id: SESSION_ID,
    timestamp: new Date().toISOString(),
    session_title: 'A Title',
    session_title_confidence: 0.9,
    latest_intent: 'An intent',
    latest_intent_confidence: 0.9,
    pivot_detected: false,
    ...overrides,
  }
}

function eventContext(): EventContext {
  return { sessionId: SESSION_ID, timestamp: Date.now() }
}

// ============================================================================
// evaluateStatuslineGate
// ============================================================================

describe('evaluateStatuslineGate', () => {
  it('skips on a definitive "no statusline configured"', async () => {
    const decision = await evaluateStatuslineGate(createCtx({ statuslineAvailability: noStatuslineProbe }))

    expect(decision.skip).toBe(true)
    // The reason must reach the log payload — a silent skip is indistinguishable
    // from a bug.
    if (decision.skip) {
      expect(decision.reason).toBe('no_statusline_configured')
      expect(decision.detail).toMatchObject({ scope: 'none', availabilityReason: 'not-configured' })
    }
  })

  it.each(['user', 'project', 'both'] as const)('generates when a statusline is configured (%s)', async (scope) => {
    const decision = await evaluateStatuslineGate(createCtx({ statuslineAvailability: configuredProbe(scope) }))

    expect(decision.skip).toBe(false)
  })

  describe('fail-open', () => {
    it('generates when the probe throws', async () => {
      const decision = await evaluateStatuslineGate(createCtx({ statuslineAvailability: throwingProbe }))

      expect(decision.skip).toBe(false)
    })

    it('generates when detection was indeterminate (unreadable / malformed settings)', async () => {
      const decision = await evaluateStatuslineGate(createCtx({ statuslineAvailability: indeterminateProbe }))

      expect(decision.skip).toBe(false)
    })

    it('generates when the probe returns a malformed verdict', async () => {
      const decision = await evaluateStatuslineGate(createCtx({ statuslineAvailability: malformedProbe }))

      expect(decision.skip).toBe(false)
    })

    it('generates when no probe is wired into the context at all', async () => {
      const decision = await evaluateStatuslineGate(createCtx())

      expect(decision.skip).toBe(false)
    })

    it('generates when the config service throws while reading the override', async () => {
      const ctx = createCtx({ statuslineAvailability: noStatuslineProbe })
      const broken = {
        ...ctx,
        config: {
          ...ctx.config,
          getFeature: () => {
            throw new Error('config exploded')
          },
        },
      } as unknown as DaemonContext

      // Config being unreadable is not evidence about the statusline, so the
      // default (gate on) still applies — but it must not propagate the throw.
      await expect(evaluateStatuslineGate(broken)).resolves.toBeDefined()
    })
  })

  describe('config override', () => {
    it('never skips when gateMessagesOnStatusline is false', async () => {
      const decision = await evaluateStatuslineGate(
        createCtx({ statuslineAvailability: noStatuslineProbe, gateMessagesOnStatusline: false })
      )

      expect(decision.skip).toBe(false)
    })

    it('skips when explicitly set to true', async () => {
      const decision = await evaluateStatuslineGate(
        createCtx({ statuslineAvailability: noStatuslineProbe, gateMessagesOnStatusline: true })
      )

      expect(decision.skip).toBe(true)
    })

    it('defaults to gating when the setting is absent', async () => {
      expect(DEFAULT_SESSION_SUMMARY_CONFIG.gateMessagesOnStatusline).toBe(true)

      const decision = await evaluateStatuslineGate(createCtx({ statuslineAvailability: noStatuslineProbe }))

      expect(decision.skip).toBe(true)
    })

    // A TRUTHY non-boolean cannot tell the `typeof value === 'boolean'` guard
    // apart from a bare presence check: both leave the gate on. Only a FALSY
    // non-boolean does, and it is the dangerous case — a bare presence check
    // hands `null` back as the setting and silently disables the gate for a
    // config key someone wrote with no value under it.
    it.each([
      ['a string', 'nope'],
      ['null — a YAML key written with no value', null],
      ['zero', 0],
      ['an empty string', ''],
    ])('ignores a non-boolean override (%s) and keeps the default', async (_label, value) => {
      const config = new MockConfigService()
      config.set({
        features: {
          'session-summary': { enabled: true, settings: { gateMessagesOnStatusline: value } },
        },
      })
      const ctx = createMockDaemonContext({ config, statuslineAvailability: noStatuslineProbe })

      expect((await evaluateStatuslineGate(ctx)).skip).toBe(true)
    })
  })
})

// ============================================================================
// Call site: orchestrateSideEffects
// ============================================================================

describe('orchestrateSideEffects honours the gate', () => {
  let llm: MockLLMService
  let assets: MockAssetResolver
  let stateService: MockStateService
  let transcript: MockTranscriptService
  let logger: MockLogger
  let summaryState: SessionSummaryStateAccessors

  const config = { ...DEFAULT_SESSION_SUMMARY_CONFIG, snarkyMessages: true, resumeMessages: true }

  beforeEach(() => {
    llm = new MockLLMService()
    assets = new MockAssetResolver()
    stateService = new MockStateService()
    transcript = new MockTranscriptService()
    logger = new MockLogger()
    summaryState = createSessionSummaryState(stateService)

    assets.register(SNARKY_PROMPT_FILE, 'Snark: {{session_title}}')
    assets.register(RESUME_PROMPT_FILE, 'Resume: {{sessionTitle}}')
    transcript.setMetrics({ turnCount: 5, toolCount: 10, lastProcessedLine: 100 })
    transcript.setMockExcerptContent('excerpt')
  })

  const run = async (probe?: StatuslineAvailabilityProbe): Promise<void> => {
    const ctx = createCtx({ statuslineAvailability: probe, llm, assets, stateService, transcript, logger })
    llm.queueResponses(['Snarky comment', 'Resume message'])
    await orchestrateSideEffects(ctx, eventContext(), SESSION_ID, summaryState, config, null, createSummary())
  }

  const loggedEventTypes = (): unknown[] => logger.recordedLogs.map((l) => l.meta?.type).filter(Boolean)

  it('makes no LLM calls when no statusline is configured', async () => {
    await run(noStatuslineProbe)

    expect(llm.recordedRequests).toHaveLength(0)
  })

  it('emits snarky and resume skip events carrying the reason', async () => {
    await run(noStatuslineProbe)

    expect(loggedEventTypes()).toEqual(expect.arrayContaining(['snarky-message:skipped', 'resume-message:skipped']))
    const skipped = logger.recordedLogs.filter(
      (l) => l.meta?.type === 'snarky-message:skipped' || l.meta?.type === 'resume-message:skipped'
    )
    expect(skipped).toHaveLength(2)
    // logEvent spreads the event payload into meta, so `reason` sits at the top.
    for (const entry of skipped) {
      expect(entry.meta?.reason).toBe('no_statusline_configured')
    }
  })

  it('generates when a statusline is configured', async () => {
    await run(configuredProbe('user'))

    expect(llm.recordedRequests.length).toBeGreaterThan(0)
    expect(loggedEventTypes()).not.toContain('snarky-message:skipped')
  })

  it.each([
    ['probe throws', throwingProbe],
    ['detection indeterminate', indeterminateProbe],
    ['malformed probe verdict', malformedProbe],
    ['no probe wired up', undefined],
  ])('fails open and generates when %s', async (_label, probe) => {
    await run(probe)

    expect(llm.recordedRequests.length).toBeGreaterThan(0)
  })

  it('does not emit a skip event for an artifact that was disabled anyway', async () => {
    // snarkyMessages off: the only thing the gate suppresses here is resume, so
    // reporting a snarky skip would be a phantom.
    const ctx = createCtx({ statuslineAvailability: noStatuslineProbe, llm, assets, stateService, transcript, logger })
    await orchestrateSideEffects(
      ctx,
      eventContext(),
      SESSION_ID,
      summaryState,
      { ...config, snarkyMessages: false },
      null,
      createSummary()
    )

    expect(loggedEventTypes()).toContain('resume-message:skipped')
    expect(loggedEventTypes()).not.toContain('snarky-message:skipped')
  })

  it('does not emit a resume skip event for a resume that was disabled anyway', async () => {
    // The mirror of the case above, and it was missing: with only the snarky
    // direction covered, the `if (wantResume)` guard could be deleted and every
    // test still passed, because the one arrangement that reaches the gate with
    // `wantResume` false was never exercised.
    const ctx = createCtx({ statuslineAvailability: noStatuslineProbe, llm, assets, stateService, transcript, logger })
    await orchestrateSideEffects(
      ctx,
      eventContext(),
      SESSION_ID,
      summaryState,
      { ...config, resumeMessages: false },
      null,
      createSummary()
    )

    expect(loggedEventTypes()).toContain('snarky-message:skipped')
    expect(loggedEventTypes()).not.toContain('resume-message:skipped')
  })

  it('does not consult the gate when neither message would be generated', async () => {
    let checked = false
    const spyProbe: StatuslineAvailabilityProbe = {
      check: () => {
        checked = true
        return Promise.resolve({ available: false, scope: 'none', reason: 'not-configured' })
      },
      invalidate: () => {},
    }
    const ctx = createCtx({ statuslineAvailability: spyProbe, llm, assets, stateService, transcript, logger })

    await orchestrateSideEffects(
      ctx,
      eventContext(),
      SESSION_ID,
      summaryState,
      { ...config, snarkyMessages: false, resumeMessages: false },
      null,
      createSummary()
    )

    expect(checked).toBe(false)
    expect(loggedEventTypes()).not.toContain('resume-message:skipped')
  })
})

// ============================================================================
// Non-regression: the session SUMMARY is never gated
// ============================================================================

describe('performAnalysis is NOT gated by statusline availability', () => {
  let llm: MockLLMService
  let assets: MockAssetResolver
  let stateService: MockStateService
  let transcript: MockTranscriptService
  let logger: MockLogger
  let tempDir: string

  const SUMMARY_RESPONSE = JSON.stringify({
    session_title: 'Refactoring auth',
    session_title_confidence: 0.9,
    latest_intent: 'Splitting the token module',
    latest_intent_confidence: 0.9,
    pivot_detected: false,
  })

  beforeEach(async () => {
    resetAnalysisGuard()
    llm = new MockLLMService()
    assets = new MockAssetResolver()
    transcript = new MockTranscriptService()
    logger = new MockLogger()
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'sk-gate-summary-'))
    stateService = new MockStateService(tempDir)

    assets.register('prompts/session-summary.prompt.txt', 'Analyze: {{transcript}}')
    assets.register('prompts/snarky-message.prompt.txt', 'Snark: {{session_title}}')
    assets.register('prompts/resume-message.prompt.txt', 'Resume: {{sessionTitle}}')
    transcript.setMockExcerptContent('User: refactor auth')
    transcript.setMetrics({ turnCount: 5, toolCount: 10, lastProcessedLine: 100 })
  })

  afterEach(async () => {
    await fs.rm(tempDir, { recursive: true, force: true })
  })

  const analysisEvent = (): TranscriptEvent =>
    ({
      kind: 'transcript',
      eventType: 'UserPrompt',
      context: { sessionId: SESSION_ID, timestamp: Date.now() },
      payload: { lineNumber: 100, content: 'refactor auth' },
      metadata: {},
    }) as TranscriptEvent

  it('still writes a session summary when no statusline is configured', async () => {
    // Session titles drive the web UI session picker / SummaryStrip and the
    // `sidekick sessions` table, none of which need a statusline. Gating the
    // summary would leave every session untitled.
    const ctx = createCtx({
      statuslineAvailability: noStatuslineProbe,
      llm,
      assets,
      stateService,
      transcript,
      logger,
    })
    llm.queueResponses([SUMMARY_RESPONSE])

    await performAnalysis(analysisEvent(), ctx, createSessionSummaryState(stateService), 'user_prompt_forced')

    const stored = await createSessionSummaryState(stateService).sessionSummary.read(SESSION_ID)
    expect(stored.data?.session_title).toBe('Refactoring auth')
    // Exactly one LLM call: the fast-lite analysis. Snarky/resume suppressed.
    expect(llm.recordedRequests).toHaveLength(1)
    expect(llm.recordedRequests[0].messages[0].content).toContain('Analyze:')
  })

  it('emits session-summary:finish, never session-summary:skipped, when gated', async () => {
    const ctx = createCtx({
      statuslineAvailability: noStatuslineProbe,
      llm,
      assets,
      stateService,
      transcript,
      logger,
    })
    llm.queueResponses([SUMMARY_RESPONSE])

    await performAnalysis(analysisEvent(), ctx, createSessionSummaryState(stateService), 'user_prompt_forced')

    const types = logger.recordedLogs.map((l) => l.meta?.type)
    expect(types).toContain('session-summary:finish')
    expect(types).not.toContain('session-summary:skipped')
  })
})

// ============================================================================
// A gated cycle must not permanently consume the snarky trigger
// ============================================================================

describe('snarky generation recovers from a gated cycle', () => {
  let llm: MockLLMService
  let assets: MockAssetResolver
  let stateService: MockStateService
  let transcript: MockTranscriptService
  let logger: MockLogger
  let summaryState: SessionSummaryStateAccessors

  /**
   * Deliberately reused verbatim by every cycle. orchestrateSideEffects runs
   * AFTER updateSummaryState() has persisted the title and intent, so a gated
   * cycle consumes the only change that would ever have produced snark: from
   * the next cycle on, both change flags read false and the early return in
   * orchestrateSideEffects fires before the gate is even consulted. Resume
   * survives this because of its `!hasResume` disjunct; snarky needs the
   * matching one. Varying the title between cycles would let the test pass
   * through `changes.titleChanged` and prove nothing about recovery.
   */
  const SUMMARY_RESPONSE = JSON.stringify({
    session_title: 'Refactoring auth',
    session_title_confidence: 0.9,
    latest_intent: 'Splitting the token module',
    latest_intent_confidence: 0.9,
    pivot_detected: false,
  })

  beforeEach(() => {
    resetAnalysisGuard()
    llm = new MockLLMService()
    assets = new MockAssetResolver()
    stateService = new MockStateService()
    transcript = new MockTranscriptService()
    logger = new MockLogger()
    summaryState = createSessionSummaryState(stateService)

    assets.register('prompts/session-summary.prompt.txt', 'Analyze: {{transcript}}')
    assets.register(SNARKY_PROMPT_FILE, 'Snark: {{session_title}}')
    assets.register(RESUME_PROMPT_FILE, 'Resume: {{sessionTitle}}')
    transcript.setMockExcerptContent('User: refactor auth')
    transcript.setMetrics({ turnCount: 5, toolCount: 10, lastProcessedLine: 100 })
  })

  const analysisEvent = (): TranscriptEvent =>
    ({
      kind: 'transcript',
      eventType: 'UserPrompt',
      context: { sessionId: SESSION_ID, timestamp: Date.now() },
      payload: { lineNumber: 100, content: 'refactor auth' },
      metadata: {},
    }) as TranscriptEvent

  const runCycle = async (probe: StatuslineAvailabilityProbe, responses: string[]): Promise<void> => {
    const ctx = createCtx({ statuslineAvailability: probe, llm, assets, stateService, transcript, logger })
    llm.queueResponses(responses)
    await performAnalysis(analysisEvent(), ctx, summaryState, 'user_prompt_forced')
  }

  /**
   * The registered prompts start with distinct literals, so the prefix says
   * which pipeline made the call. A total request count could not tell a
   * snarky call from a second analysis call.
   */
  const snarkyCalls = (): unknown[] => llm.recordedRequests.filter((r) => r.messages[0].content.startsWith('Snark:'))
  const storedSnarky = async (): Promise<string> => (await summaryState.snarkyMessage.read(SESSION_ID)).data.message

  it('generates on a later cycle even though nothing changed, and only once', async () => {
    // --- Cycle 1: gated. Analysis still runs; snarky is suppressed. ---
    await runCycle(noStatuslineProbe, [SUMMARY_RESPONSE])

    expect(snarkyCalls()).toHaveLength(0)
    expect(logger.recordedLogs.map((l) => l.meta?.type)).toContain('snarky-message:skipped')
    // The summary is never gated — and it has now consumed the change.
    // This read happens BEFORE cycle 2 runs, so it is also the proof that
    // cycle 2 sees a non-null currentSummary: `isInitialAnalysis` is false
    // going into cycle 2, closing the third of the four disjuncts.
    const afterCycle1 = await summaryState.sessionSummary.read(SESSION_ID)
    expect(afterCycle1.data).not.toBeNull()
    expect(afterCycle1.data?.session_title).toBe('Refactoring auth')
    expect(await storedSnarky()).toBe('')

    // --- Cycle 2: statusline present, IDENTICAL title and intent. ---
    await runCycle(configuredProbe('user'), [SUMMARY_RESPONSE, 'Recovered snark'])

    // Prove the crux instead of assuming it: the stored summary carries the
    // previous values forward, so previous_* now equals the current values,
    // which are still cycle 1's. Both change flags are therefore false and
    // only the recovery arm can have fired.
    const afterCycle2 = await summaryState.sessionSummary.read(SESSION_ID)
    expect(afterCycle2.data?.session_title).toBe('Refactoring auth')
    expect(afterCycle2.data?.previous_title).toBe('Refactoring auth')
    expect(afterCycle2.data?.latest_intent).toBe('Splitting the token module')
    expect(afterCycle2.data?.previous_intent).toBe('Splitting the token module')

    expect(snarkyCalls()).toHaveLength(1)
    expect(await storedSnarky()).toBe('Recovered snark')

    // --- Cycle 3: artifact present now, still nothing changed. ---
    // Two jobs. First, boundedness: recovery is once per missing artifact, not
    // once per cycle forever, or a missing file becomes a recurring LLM charge.
    //
    // Second, cycle 3 is the negative control that makes cycle 2 a proof rather
    // than a coincidence. Its arrangement is identical to cycle 2's — same
    // probe, same verbatim response, same non-null previous summary — and the
    // ONLY input that differs is that the snarky artifact is now non-empty.
    // Cycle 2 generated and cycle 3 does not, so the generation in cycle 2 is
    // attributable to `!hasSnarky` alone. Had `isInitialAnalysis` or either
    // change flag been true, cycle 3 would have generated too and this
    // assertion would read 2.
    await runCycle(configuredProbe('user'), [SUMMARY_RESPONSE, 'Should never be requested'])

    expect(snarkyCalls()).toHaveLength(1)
    expect(await storedSnarky()).toBe('Recovered snark')
  })
})

// ============================================================================
// A persona change must not permanently consume the snarky trigger either
// ============================================================================

/**
 * The recovery arm above is content-based, and a persona change is the one path
 * that leaves NON-EMPTY content behind without a message having been generated:
 * `stagePersonaTransition` deletes `resume-message.json` but OVERWRITES
 * `snarky-message.json` with a placeholder. The `staged` marker is what the
 * predicate consults instead of the content, and both of its directions matter
 * — a marked placeholder must not count as a message, and an artifact with no
 * marker at all must.
 *
 * @see packages/sidekick-daemon/src/persona-transition.ts
 */
describe('the staged marker governs snarky recovery', () => {
  let llm: MockLLMService
  let assets: MockAssetResolver
  let stateService: MockStateService
  let transcript: MockTranscriptService
  let logger: MockLogger
  let summaryState: SessionSummaryStateAccessors

  /** Reused verbatim by every cycle — see the note on the block above. */
  const SUMMARY_RESPONSE = JSON.stringify({
    session_title: 'Refactoring auth',
    session_title_confidence: 0.9,
    latest_intent: 'Splitting the token module',
    latest_intent_confidence: 0.9,
    pivot_detected: false,
  })

  beforeEach(() => {
    resetAnalysisGuard()
    llm = new MockLLMService()
    assets = new MockAssetResolver()
    stateService = new MockStateService()
    transcript = new MockTranscriptService()
    logger = new MockLogger()
    summaryState = createSessionSummaryState(stateService)

    assets.register('prompts/session-summary.prompt.txt', 'Analyze: {{transcript}}')
    assets.register(SNARKY_PROMPT_FILE, 'Snark: {{session_title}}')
    assets.register(RESUME_PROMPT_FILE, 'Resume: {{sessionTitle}}')
    transcript.setMockExcerptContent('User: refactor auth')
    transcript.setMetrics({ turnCount: 5, toolCount: 10, lastProcessedLine: 100 })
  })

  const analysisEvent = (): TranscriptEvent =>
    ({
      kind: 'transcript',
      eventType: 'UserPrompt',
      context: { sessionId: SESSION_ID, timestamp: Date.now() },
      payload: { lineNumber: 100, content: 'refactor auth' },
      metadata: {},
    }) as TranscriptEvent

  const runCycle = async (probe: StatuslineAvailabilityProbe, responses: string[]): Promise<void> => {
    const ctx = createCtx({ statuslineAvailability: probe, llm, assets, stateService, transcript, logger })
    llm.queueResponses(responses)
    await performAnalysis(analysisEvent(), ctx, summaryState, 'user_prompt_forced')
  }

  const snarkyCalls = (): unknown[] => llm.recordedRequests.filter((r) => r.messages[0].content.startsWith('Snark:'))
  const storedSnarky = async (): Promise<string> => (await summaryState.snarkyMessage.read(SESSION_ID)).data.message

  describe('a persona change staged while gated', () => {
    it('regenerates on a later cycle even though the placeholder is non-empty, and only once', async () => {
      // --- Cycle 1: statusline present. A real message from the outgoing persona. ---
      await runCycle(configuredProbe('user'), [SUMMARY_RESPONSE, 'Snark from the outgoing persona'])

      expect(snarkyCalls()).toHaveLength(1)
      expect(await storedSnarky()).toBe('Snark from the outgoing persona')

      // --- The user changes persona while GATED. ---
      // The daemon retires the outgoing persona's artifacts before consulting
      // the gate, then the gate suppresses regeneration, leaving exactly this on
      // disk. Arranged through the SAME factory `stagePersonaTransition` writes,
      // so this is the production payload rather than a hand-copied mirror of
      // it. That the daemon's own write produces an artifact this predicate
      // rejects is pinned across the package boundary in
      // packages/sidekick-daemon/src/__tests__/persona-transition.test.ts.
      await summaryState.snarkyMessage.write(SESSION_ID, stagedSnarkyMessage())
      expect(await storedSnarky()).toBe(PERSONA_TRANSITION_PLACEHOLDER)

      // --- Cycle 2: statusline present, IDENTICAL title and intent. ---
      await runCycle(configuredProbe('user'), [SUMMARY_RESPONSE, 'Snark from the incoming persona'])

      // Prove the crux rather than assume it: the stored summary carried the
      // previous values forward on cycle 1, so previous_* now equals the current
      // values and both change flags are false. currentSummary is non-null, so
      // isInitialAnalysis is false too. Only the recovery arm can have fired.
      const afterCycle2 = await summaryState.sessionSummary.read(SESSION_ID)
      expect(afterCycle2.data?.session_title).toBe('Refactoring auth')
      expect(afterCycle2.data?.previous_title).toBe('Refactoring auth')
      expect(afterCycle2.data?.latest_intent).toBe('Splitting the token module')
      expect(afterCycle2.data?.previous_intent).toBe('Splitting the token module')

      expect(snarkyCalls()).toHaveLength(2)
      expect(await storedSnarky()).toBe('Snark from the incoming persona')

      // --- Cycle 3: negative control, identical in every input but one. ---
      // Same probe, same verbatim response, same non-null previous summary. The
      // ONLY difference from cycle 2 is that the stored artifact is a generated
      // message instead of the staged placeholder. No third call, so cycle 2's
      // generation is attributable to the placeholder alone — and recovery stays
      // bounded rather than becoming a per-cycle LLM charge.
      await runCycle(configuredProbe('user'), [SUMMARY_RESPONSE, 'Should never be requested'])

      expect(snarkyCalls()).toHaveLength(2)
      expect(await storedSnarky()).toBe('Snark from the incoming persona')
    })

    it('reports the skip while still gated, rather than silently dropping the placeholder', async () => {
      // Recovery must reach the gate, not stop short of it. If the placeholder
      // retired `wantSnarky`, orchestrateSideEffects would early-return before
      // the gate is consulted and this event would never be emitted. Resume is
      // off by default, so the skip event here can only be snarky's.
      await runCycle(configuredProbe('user'), [SUMMARY_RESPONSE, 'Snark from the outgoing persona'])
      await summaryState.snarkyMessage.write(SESSION_ID, stagedSnarkyMessage())

      await runCycle(noStatuslineProbe, [SUMMARY_RESPONSE])

      expect(snarkyCalls()).toHaveLength(1)
      expect(logger.recordedLogs.map((l) => l.meta?.type)).toContain('snarky-message:skipped')
      // Still gated, so the bridge is still what a State-tab reader sees.
      expect(await storedSnarky()).toBe(PERSONA_TRANSITION_PLACEHOLDER)
    })
  })

  it('requests no generation for an artifact written before the marker existed', async () => {
    // The other direction of the marker, and the one with the wider blast
    // radius: every `snarky-message.json` already on disk lacks the field. What
    // matters is the CONSEQUENCE, not that the schema default applies — reading
    // `staged === false` back proves only the parse. If those artifacts read as
    // staged, upgrading sweeps every existing session into a fresh LLM call.
    //
    // Cycle 1 is gated: it persists the summary without writing snark, so cycle
    // 2 runs with isInitialAnalysis false and both change flags false. That is
    // the only arrangement in which the recovery arm can fire at all, which is
    // what makes the zero below meaningful.
    await runCycle(noStatuslineProbe, [SUMMARY_RESPONSE])
    expect(snarkyCalls()).toHaveLength(0)

    // A pre-upgrade artifact: no `staged` key at all. Written past the accessor,
    // so the schema cannot add one on the way in.
    stateService.setStored(stateService.sessionStatePath(SESSION_ID, 'snarky-message.json'), {
      message: 'Legacy snark',
      timestamp: '2026-01-01T00:00:00.000Z',
    })

    // --- Cycle 2: ungated, so nothing but the artifact can suppress a call. ---
    await runCycle(configuredProbe('user'), [SUMMARY_RESPONSE, 'Should never be requested'])

    expect(snarkyCalls()).toHaveLength(0)
    expect(await storedSnarky()).toBe('Legacy snark')
  })
})
