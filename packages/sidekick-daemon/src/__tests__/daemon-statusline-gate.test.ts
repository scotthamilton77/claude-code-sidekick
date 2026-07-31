/**
 * Daemon statusline-gate wiring integration tests.
 *
 * `evaluateStatuslineGate` is unit-tested in feature-session-summary; what is
 * only verifiable here is how `regenerateMessagesForSession` ORDERS the gate
 * against everything else it does, and that the verdict it honours is a fresh
 * one.
 *
 * Strategy mirrors daemon-session-type.test.ts: real `Daemon`, private members
 * reached via type-cast, observable outcomes rather than internal reads. The
 * probe is injected in every test — the default probe reads the developer's
 * real `~/.claude/settings.json` and `~/.sidekick` heartbeat, which would make
 * the "generates" cases pass by accident on a machine that has a statusline.
 *
 * ## Why the LLM generators are mocked
 *
 * The assertion these tests exist to make is "did LLM work happen", and file
 * state cannot answer it. `stagePersonaTransition` writes `snarky-message.json`
 * before any generation, so `existsSync(snarky)` is true on the gated path, the
 * ungated path and the provider-failure path alike — an assertion that cannot
 * distinguish the three. Counting calls on injected generator mocks can, and
 * asserting on artifact CONTENT (staged placeholder vs. the outgoing persona's
 * message) distinguishes a correctly retired artifact from a stale leftover.
 *
 * @see packages/feature-session-summary/src/statusline-gate.ts
 * @see docs/design/FEATURE-STATUSLINE.md
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { existsSync, rmSync } from 'node:fs'
import { dirname, join } from 'node:path'
import fs from 'node:fs/promises'
import os from 'node:os'
import type { HookEvent, HookName, PostToolUseHookEvent, ServiceFactory } from '@sidekick/types'
import type { StatuslineAvailability, StatuslineAvailabilityProbe } from '@sidekick/types'
import type { StateService } from '@sidekick/core'
import { ClaudeCodeStatuslineProbe } from '@sidekick/core'

/**
 * The two LLM entry points `regenerateMessagesForSession` guards. Hoisted so
 * the `vi.mock` factory below can close over them; reset explicitly in
 * `beforeEach` because `vi.restoreAllMocks()` does not clear a bare `vi.fn()`.
 */
const generators = vi.hoisted(() => ({
  snarky: vi.fn(),
  resume: vi.fn(),
}))

vi.mock('@sidekick/feature-session-summary', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@sidekick/feature-session-summary')>()
  return {
    ...actual,
    generateSnarkyMessageOnDemand: generators.snarky,
    generateResumeMessageOnDemand: generators.resume,
  }
})

let tmpDir: string
let daemons: Array<{ serviceFactory: ServiceFactory }> = []

function postToolUseEvent(sessionId: string): PostToolUseHookEvent {
  return {
    kind: 'hook',
    hook: 'PostToolUse',
    context: { sessionId, timestamp: Date.now(), sessionType: 'interactive' },
    payload: { toolName: 'Bash', toolInput: {}, toolResult: 'ok' },
  }
}

interface DaemonSup {
  token: string
  serviceFactory: ServiceFactory
  stateService: StateService
  statuslineAvailability: StatuslineAvailabilityProbe
  llmManager: { getOrCreateInstrumentedProvider(sessionId: string, sessionDir: string): Promise<unknown> }
  handlerRegistry: { context?: { statuslineAvailability?: StatuslineAvailabilityProbe } }
  handleHookInvoke(params: { hook: HookName; event: HookEvent }): Promise<unknown>
  regenerateMessagesForSession(sessionId: string): Promise<void>
}

/** Probe stub resolving to a fixed verdict. */
function probeReturning(value: StatuslineAvailability): StatuslineAvailabilityProbe {
  return { check: () => Promise.resolve(value), invalidate: () => {} }
}

const NO_STATUSLINE: StatuslineAvailability = { available: false, scope: 'none', reason: 'not-configured' }
const HAS_STATUSLINE: StatuslineAvailability = { available: true, scope: 'user', reason: 'configured' }

/** What `stagePersonaTransition` writes. Retiring the outgoing persona means landing exactly this. */
const STAGED_PLACEHOLDER = 'Persona changed.'
const OUTGOING_SNARKY = 'The outgoing persona had opinions.'
const OUTGOING_RESUME = 'The outgoing persona left a resume blurb.'

async function createTestDaemon(projectDir: string, probe: StatuslineAvailabilityProbe): Promise<{ sup: DaemonSup }> {
  const { Daemon } = await import('../daemon.js')
  const daemon = new Daemon(projectDir)
  const sup = daemon as unknown as DaemonSup
  sup.token = 'test-token'
  sup.statuslineAvailability = probe
  daemons.push(daemon as unknown as { serviceFactory: ServiceFactory })
  return { sup }
}

function snarkyPathFor(sup: DaemonSup, sessionId: string): string {
  return sup.stateService.sessionStatePath(sessionId, 'snarky-message.json')
}

function resumePathFor(sup: DaemonSup, sessionId: string): string {
  return sup.stateService.sessionStatePath(sessionId, 'resume-message.json')
}

/**
 * Put the PREVIOUS persona's artifacts on disk, which is the real precondition
 * of every persona change. Without them, "the artifact exists" and "the
 * artifact was retired" look identical.
 */
async function seedOutgoingPersonaArtifacts(sup: DaemonSup, sessionId: string): Promise<void> {
  const snarky = snarkyPathFor(sup, sessionId)
  const resume = resumePathFor(sup, sessionId)
  await fs.mkdir(dirname(snarky), { recursive: true })
  const timestamp = new Date().toISOString()
  await fs.writeFile(snarky, JSON.stringify({ message: OUTGOING_SNARKY, timestamp }), 'utf-8')
  await fs.writeFile(resume, JSON.stringify({ message: OUTGOING_RESUME, timestamp }), 'utf-8')
}

/** Read straight from disk, bypassing any StateService cache. */
async function readSnarkyArtifact(
  sup: DaemonSup,
  sessionId: string
): Promise<{ message?: string; staged?: boolean } | null> {
  try {
    const raw = await fs.readFile(snarkyPathFor(sup, sessionId), 'utf-8')
    return JSON.parse(raw) as { message?: string; staged?: boolean }
  } catch {
    return null
  }
}

async function readSnarkyMessage(sup: DaemonSup, sessionId: string): Promise<string | null> {
  return (await readSnarkyArtifact(sup, sessionId))?.message ?? null
}

describe('Daemon statusline-gate wiring', () => {
  beforeEach(async () => {
    daemons = []
    generators.snarky.mockReset().mockResolvedValue({ success: true })
    generators.resume.mockReset().mockResolvedValue({ success: true })
    tmpDir = await fs.mkdtemp(join(os.tmpdir(), 'statusline-gate-test-'))
    await fs.mkdir(join(tmpDir, '.sidekick'), { recursive: true })
  })

  afterEach(async () => {
    for (const daemon of daemons) {
      await daemon.serviceFactory.shutdownAllSessions()
    }
    vi.restoreAllMocks()
    vi.unstubAllEnvs()
    await new Promise((r) => setImmediate(r))
    if (existsSync(tmpDir)) {
      rmSync(tmpDir, { recursive: true })
    }
  })

  it('publishes a statusline probe onto the DaemonContext handlers receive', async () => {
    const probe = probeReturning(HAS_STATUSLINE)
    const { sup } = await createTestDaemon(tmpDir, probe)

    await sup.handleHookInvoke({ hook: 'PostToolUse', event: postToolUseEvent('sess-ctx') })

    // Without this the gate would silently fail open forever and the feature
    // would be dead code.
    expect(sup.handlerRegistry.context?.statuslineAvailability).toBe(probe)
  })

  it('regenerates when a statusline is configured', async () => {
    const { sup } = await createTestDaemon(tmpDir, probeReturning(HAS_STATUSLINE))
    const sessionId = 'sess-ungated'

    await sup.handleHookInvoke({ hook: 'PostToolUse', event: postToolUseEvent(sessionId) })
    await sup.regenerateMessagesForSession(sessionId)

    expect(generators.snarky).toHaveBeenCalledTimes(1)
    expect(generators.resume).toHaveBeenCalledTimes(1)
  })

  it('shows the placeholder to a NON-GATED user for the whole regeneration window', async () => {
    // The placeholder is a bridge: it exists so the OUTGOING persona's snark is
    // not still on screen while the incoming one is being generated. Marking it
    // `staged` must not make it invisible, and retiring the artifact by deleting
    // it — the way resume is retired — would blank the slot for this user.
    const { sup } = await createTestDaemon(tmpDir, probeReturning(HAS_STATUSLINE))
    const sessionId = 'sess-mid-transition'

    await sup.handleHookInvoke({ hook: 'PostToolUse', event: postToolUseEvent(sessionId) })
    await seedOutgoingPersonaArtifacts(sup, sessionId)

    // Sample from INSIDE the generator. That is precisely the window a
    // statusline render lands in: staging has happened, generation has not
    // finished. Sampling before or after the call would prove nothing about it.
    let inFlight: { message?: string; staged?: boolean } | null = null
    generators.snarky.mockImplementation(async () => {
      inFlight = await readSnarkyArtifact(sup, sessionId)
      return { success: true }
    })

    await sup.regenerateMessagesForSession(sessionId)

    expect(generators.snarky).toHaveBeenCalledTimes(1)
    // Not blank, and not the outgoing persona's message.
    expect(inFlight).toEqual(expect.objectContaining({ message: STAGED_PLACEHOLDER, staged: true }))
  })

  describe('the gate suppresses LLM spend, not local cleanup', () => {
    it('retires the outgoing persona artifacts even when it suppresses generation', async () => {
      const { sup } = await createTestDaemon(tmpDir, probeReturning(NO_STATUSLINE))
      const sessionId = 'sess-gated'

      await sup.handleHookInvoke({ hook: 'PostToolUse', event: postToolUseEvent(sessionId) })
      await seedOutgoingPersonaArtifacts(sup, sessionId)

      await sup.regenerateMessagesForSession(sessionId)

      // The point of the gate is LLM spend. Zero calls — asserted on the mock,
      // not inferred from file state.
      expect(generators.snarky).not.toHaveBeenCalled()
      expect(generators.resume).not.toHaveBeenCalled()

      // `stagePersonaTransition` is two local file operations and must still
      // run: the web UI State tab and the timeline read these files and are
      // exactly the consumers who have no statusline. An existsSync check here
      // would pass on the stale artifact too, so assert the CONTENT.
      expect(await readSnarkyMessage(sup, sessionId)).toBe(STAGED_PLACEHOLDER)
      expect(existsSync(resumePathFor(sup, sessionId))).toBe(false)
    })
  })

  describe('ordering against provider construction', () => {
    it('retires the outgoing persona artifacts even when provider construction rejects', async () => {
      const { sup } = await createTestDaemon(tmpDir, probeReturning(HAS_STATUSLINE))
      const sessionId = 'sess-provider-reject'

      await sup.handleHookInvoke({ hook: 'PostToolUse', event: postToolUseEvent(sessionId) })
      await seedOutgoingPersonaArtifacts(sup, sessionId)

      // A missing or invalid API key surfaces exactly here.
      vi.spyOn(sup.llmManager, 'getOrCreateInstrumentedProvider').mockRejectedValue(new Error('no API key'))

      await sup.regenerateMessagesForSession(sessionId)

      // Staging is local file work with no provider dependency, so it must have
      // already happened when the provider blew up. Otherwise the statusline
      // keeps rendering the OUTGOING persona forever — a persona change is a
      // one-shot event and is never retried.
      expect(await readSnarkyMessage(sup, sessionId)).toBe(STAGED_PLACEHOLDER)
      expect(existsSync(resumePathFor(sup, sessionId))).toBe(false)
      expect(generators.snarky).not.toHaveBeenCalled()
      expect(generators.resume).not.toHaveBeenCalled()
    })

    it('builds the task context exactly once per regeneration', async () => {
      const { sup } = await createTestDaemon(tmpDir, probeReturning(HAS_STATUSLINE))
      const sessionId = 'sess-one-context'

      await sup.handleHookInvoke({ hook: 'PostToolUse', event: postToolUseEvent(sessionId) })

      // Spy AFTER the hook: setContextForHook legitimately builds one of its own.
      const providerSpy = vi.spyOn(sup.llmManager, 'getOrCreateInstrumentedProvider')

      await sup.regenerateMessagesForSession(sessionId)

      // One `getContextForTask` per regeneration. Two means the gate and the
      // generators each built their own — two provider constructions, two
      // profile factories, two staging lookups, two runtime-path builds, so the
      // gate can read three fields.
      expect(providerSpy).toHaveBeenCalledTimes(1)
      expect(generators.snarky).toHaveBeenCalledTimes(1)
    })
  })

  describe('verdict freshness', () => {
    it('re-reads availability on a persona change rather than trusting the cached verdict', async () => {
      // Real probe, real TTL, over a tmp home — the cache is the thing under test.
      const homeDir = join(tmpDir, 'home')
      const claudeDir = join(homeDir, '.claude')
      await fs.mkdir(claudeDir, { recursive: true })
      // Do not inherit the developer's own config dir; it would answer for us.
      vi.stubEnv('CLAUDE_CONFIG_DIR', '')

      const probe = new ClaudeCodeStatuslineProbe({ projectDir: tmpDir, homeDir })
      const { sup } = await createTestDaemon(tmpDir, probe)
      const sessionId = 'sess-stale-verdict'

      await sup.handleHookInvoke({ hook: 'PostToolUse', event: postToolUseEvent(sessionId) })

      // Prime the cache with a definitive "no statusline".
      await expect(probe.check()).resolves.toMatchObject({ available: false, reason: 'not-configured' })

      // The user configures a statusline moments later — inside the 30s TTL.
      await fs.writeFile(
        join(claudeDir, 'settings.json'),
        JSON.stringify({ statusLine: { type: 'command', command: 'npx @scotthamilton77/sidekick statusline' } }),
        'utf-8'
      )

      await sup.regenerateMessagesForSession(sessionId)

      // A persona change is one-shot: honouring the cached verdict here strands
      // this user with no snark and no resume until they change persona again.
      expect(generators.snarky).toHaveBeenCalledTimes(1)
      expect(generators.resume).toHaveBeenCalledTimes(1)

      // ...and it generated because the probe re-read the settings file, not
      // because something errored and the gate fell open. The verdict now
      // cached is the definitive YES.
      await expect(probe.check()).resolves.toEqual({ available: true, scope: 'user', reason: 'configured' })
    })
  })

  describe('fail-open', () => {
    it('regenerates when the probe throws', async () => {
      const throwing: StatuslineAvailabilityProbe = {
        check: () => Promise.reject(new Error('settings unreadable')),
        invalidate: () => {},
      }
      const { sup } = await createTestDaemon(tmpDir, throwing)
      const sessionId = 'sess-throw'

      await sup.handleHookInvoke({ hook: 'PostToolUse', event: postToolUseEvent(sessionId) })
      await sup.regenerateMessagesForSession(sessionId)

      expect(generators.snarky).toHaveBeenCalledTimes(1)
      expect(generators.resume).toHaveBeenCalledTimes(1)
    })

    it('regenerates when detection was indeterminate', async () => {
      const { sup } = await createTestDaemon(
        tmpDir,
        probeReturning({ available: true, scope: 'unknown', reason: 'detection-error', error: 'malformed JSON' })
      )
      const sessionId = 'sess-indeterminate'

      await sup.handleHookInvoke({ hook: 'PostToolUse', event: postToolUseEvent(sessionId) })
      await sup.regenerateMessagesForSession(sessionId)

      expect(generators.snarky).toHaveBeenCalledTimes(1)
      expect(generators.resume).toHaveBeenCalledTimes(1)
    })
  })
})
