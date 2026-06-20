/**
 * Daemon session-type wiring integration tests.
 *
 * Closes the wiring gap left by the unit tests: the pure helpers
 * (`nextStoredSessionType`, `suppressReminderForSessionType`) are unit-tested
 * in isolation, but the actual daemon lifecycle that threads a parent session's
 * type from hook → recorded map → handler context → regeneration gate was only
 * verified by inspection. These tests drive the real `Daemon` through
 * `handleHookInvoke` and assert the observable outcomes:
 *
 *  - the type recorded for a session propagates onto the DaemonContext handlers
 *    receive (handleHookInvoke writes the map, setContextForHook reads it)
 *  - subagent ('agent') hooks sharing the parent sessionId never clobber it
 *  - SessionEnd deletes the recorded type
 *  - a non-interactive session skips expensive message regeneration
 *
 * Strategy mirrors daemon-session-flow.test.ts: real Daemon, private methods
 * via type-cast, observable outcomes (published handler context, filesystem
 * state) — never internal map reads.
 *
 * @see docs/design/FEATURE-SESSION-SUMMARY.md §4.1
 * @see packages/sidekick-daemon/src/daemon-helpers.ts nextStoredSessionType
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { existsSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import fs from 'node:fs/promises'
import os from 'node:os'
import type {
  PostToolUseHookEvent,
  SessionEndHookEvent,
  HookEvent,
  HookName,
  SessionType,
  ServiceFactory,
} from '@sidekick/types'
import type { StateService } from '@sidekick/core'

let tmpDir: string
let daemons: Array<{ serviceFactory: ServiceFactory }> = []

// -------------------------------------------------------------------------
// HookEvent factories
// -------------------------------------------------------------------------

function postToolUseEvent(sessionId: string, sessionType?: SessionType): PostToolUseHookEvent {
  return {
    kind: 'hook',
    hook: 'PostToolUse',
    context: {
      sessionId,
      timestamp: Date.now(),
      ...(sessionType ? { sessionType } : {}),
    },
    payload: { toolName: 'Bash', toolInput: {}, toolResult: 'ok' },
  }
}

function sessionEndEvent(sessionId: string): SessionEndHookEvent {
  return {
    kind: 'hook',
    hook: 'SessionEnd',
    context: { sessionId, timestamp: Date.now() },
    payload: { endReason: 'other' },
  }
}

// -------------------------------------------------------------------------
// Daemon harness
// -------------------------------------------------------------------------

interface DaemonSup {
  token: string
  serviceFactory: ServiceFactory
  stateService: StateService
  handlerRegistry: { context?: { sessionType?: SessionType } }
  handleHookInvoke(params: { hook: HookName; event: HookEvent }): Promise<unknown>
  regenerateMessagesForSession(sessionId: string): Promise<void>
}

async function createTestDaemon(projectDir: string): Promise<{ sup: DaemonSup }> {
  const { Daemon } = await import('../daemon.js')
  const daemon = new Daemon(projectDir)
  const sup = daemon as unknown as DaemonSup
  sup.token = 'test-token'
  daemons.push(daemon as unknown as { serviceFactory: ServiceFactory })
  return { sup }
}

/** The sessionType on the DaemonContext that setContextForHook published to handlers. */
function publishedSessionType(sup: DaemonSup): SessionType | undefined {
  return sup.handlerRegistry.context?.sessionType
}

describe('Daemon session-type wiring', () => {
  beforeEach(async () => {
    daemons = []
    tmpDir = await fs.mkdtemp(join(os.tmpdir(), 'session-type-test-'))
    await fs.mkdir(join(tmpDir, '.sidekick'), { recursive: true })
  })

  afterEach(async () => {
    // Stop transcript watchers started by setContextForHook before removing tmpDir.
    for (const daemon of daemons) {
      await daemon.serviceFactory.shutdownAllSessions()
    }
    vi.restoreAllMocks()
    await new Promise((r) => setImmediate(r))
    if (existsSync(tmpDir)) {
      rmSync(tmpDir, { recursive: true })
    }
  })

  // -----------------------------------------------------------------------
  // Recording + propagation to handler context
  // -----------------------------------------------------------------------

  it('propagates a non-interactive parent hook onto the handler context', async () => {
    const { sup } = await createTestDaemon(tmpDir)
    const sessionId = 'sess-noninteractive'

    await sup.handleHookInvoke({ hook: 'PostToolUse', event: postToolUseEvent(sessionId, 'non-interactive') })

    expect(publishedSessionType(sup)).toBe('non-interactive')
  })

  it('defaults the handler context to interactive when the hook omits a session type', async () => {
    const { sup } = await createTestDaemon(tmpDir)
    const sessionId = 'sess-default'

    await sup.handleHookInvoke({ hook: 'PostToolUse', event: postToolUseEvent(sessionId, undefined) })

    expect(publishedSessionType(sup)).toBe('interactive')
  })

  it('does not let a subagent (agent) hook clobber the recorded parent type', async () => {
    const { sup } = await createTestDaemon(tmpDir)
    const sessionId = 'sess-shared'

    // Parent records non-interactive...
    await sup.handleHookInvoke({ hook: 'PostToolUse', event: postToolUseEvent(sessionId, 'non-interactive') })
    // ...then a subagent hook arrives on the SAME sessionId (agent hooks share the parent's id).
    await sup.handleHookInvoke({ hook: 'PostToolUse', event: postToolUseEvent(sessionId, 'agent') })

    expect(publishedSessionType(sup)).toBe('non-interactive')
  })

  it('clears the recorded type on SessionEnd', async () => {
    const { sup } = await createTestDaemon(tmpDir)
    const sessionId = 'sess-lifecycle'

    await sup.handleHookInvoke({ hook: 'PostToolUse', event: postToolUseEvent(sessionId, 'non-interactive') })
    expect(publishedSessionType(sup)).toBe('non-interactive')

    await sup.handleHookInvoke({ hook: 'SessionEnd', event: sessionEndEvent(sessionId) })

    // A later hook with no session type would keep the stored value if it were
    // still recorded; defaulting back to interactive proves the delete happened.
    await sup.handleHookInvoke({ hook: 'PostToolUse', event: postToolUseEvent(sessionId, undefined) })
    expect(publishedSessionType(sup)).toBe('interactive')
  })

  // -----------------------------------------------------------------------
  // Regeneration gate (the expensive-LLM-op skip)
  // -----------------------------------------------------------------------

  it('skips message regeneration for a non-interactive session', async () => {
    const { sup } = await createTestDaemon(tmpDir)
    const sessionId = 'sess-regen-skip'

    await sup.handleHookInvoke({ hook: 'PostToolUse', event: postToolUseEvent(sessionId, 'non-interactive') })
    await sup.regenerateMessagesForSession(sessionId)

    // stagePersonaTransition (first step of regeneration) writes snarky-message.json.
    // The gate returns before that, so the file must not exist.
    const snarkyPath = sup.stateService.sessionStatePath(sessionId, 'snarky-message.json')
    expect(existsSync(snarkyPath)).toBe(false)
  })

  it('does not gate regeneration for an interactive session', async () => {
    const { sup } = await createTestDaemon(tmpDir)
    const sessionId = 'sess-regen-run'

    await sup.handleHookInvoke({ hook: 'PostToolUse', event: postToolUseEvent(sessionId, 'interactive') })
    await sup.regenerateMessagesForSession(sessionId)

    // Gate does not fire: stagePersonaTransition runs and stages the placeholder
    // before any LLM work, so snarky-message.json exists regardless of LLM outcome.
    const snarkyPath = sup.stateService.sessionStatePath(sessionId, 'snarky-message.json')
    expect(existsSync(snarkyPath)).toBe(true)
  })
})
