/**
 * Daemon statusline-gate wiring integration tests.
 *
 * `evaluateStatuslineGate` is unit-tested in feature-session-summary; what is
 * only verifiable here is that the daemon actually wires a probe onto the
 * DaemonContext it builds, and that `regenerateMessagesForSession` honours the
 * verdict before spending anything.
 *
 * Strategy mirrors daemon-session-type.test.ts: real `Daemon`, private members
 * reached via type-cast, observable outcomes (filesystem state) rather than
 * internal reads. The probe is injected in every test — the default probe reads
 * the developer's real ~/.claude/settings.json, which would make the
 * "generates" cases pass by accident on a machine that has a statusline.
 *
 * @see packages/feature-session-summary/src/statusline-gate.ts
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { existsSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import fs from 'node:fs/promises'
import os from 'node:os'
import type { HookEvent, HookName, PostToolUseHookEvent, ServiceFactory } from '@sidekick/types'
import type { StatuslineAvailability, StatuslineAvailabilityProbe } from '@sidekick/types'
import type { StateService } from '@sidekick/core'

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

async function createTestDaemon(projectDir: string, probe: StatuslineAvailabilityProbe): Promise<{ sup: DaemonSup }> {
  const { Daemon } = await import('../daemon.js')
  const daemon = new Daemon(projectDir)
  const sup = daemon as unknown as DaemonSup
  sup.token = 'test-token'
  sup.statuslineAvailability = probe
  daemons.push(daemon as unknown as { serviceFactory: ServiceFactory })
  return { sup }
}

describe('Daemon statusline-gate wiring', () => {
  beforeEach(async () => {
    daemons = []
    tmpDir = await fs.mkdtemp(join(os.tmpdir(), 'statusline-gate-test-'))
    await fs.mkdir(join(tmpDir, '.sidekick'), { recursive: true })
  })

  afterEach(async () => {
    for (const daemon of daemons) {
      await daemon.serviceFactory.shutdownAllSessions()
    }
    vi.restoreAllMocks()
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

  it('skips message regeneration when no statusline is configured', async () => {
    const { sup } = await createTestDaemon(tmpDir, probeReturning(NO_STATUSLINE))
    const sessionId = 'sess-gated'

    await sup.handleHookInvoke({ hook: 'PostToolUse', event: postToolUseEvent(sessionId) })
    await sup.regenerateMessagesForSession(sessionId)

    // stagePersonaTransition (first step of regeneration) writes
    // snarky-message.json. The gate returns before that, so it must not exist.
    expect(existsSync(sup.stateService.sessionStatePath(sessionId, 'snarky-message.json'))).toBe(false)
  })

  it('regenerates when a statusline is configured', async () => {
    const { sup } = await createTestDaemon(tmpDir, probeReturning(HAS_STATUSLINE))
    const sessionId = 'sess-ungated'

    await sup.handleHookInvoke({ hook: 'PostToolUse', event: postToolUseEvent(sessionId) })
    await sup.regenerateMessagesForSession(sessionId)

    expect(existsSync(sup.stateService.sessionStatePath(sessionId, 'snarky-message.json'))).toBe(true)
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

      expect(existsSync(sup.stateService.sessionStatePath(sessionId, 'snarky-message.json'))).toBe(true)
    })

    it('regenerates when detection was indeterminate', async () => {
      const { sup } = await createTestDaemon(
        tmpDir,
        probeReturning({ available: true, scope: 'unknown', reason: 'detection-error', error: 'malformed JSON' })
      )
      const sessionId = 'sess-indeterminate'

      await sup.handleHookInvoke({ hook: 'PostToolUse', event: postToolUseEvent(sessionId) })
      await sup.regenerateMessagesForSession(sessionId)

      expect(existsSync(sup.stateService.sessionStatePath(sessionId, 'snarky-message.json'))).toBe(true)
    })
  })
})
