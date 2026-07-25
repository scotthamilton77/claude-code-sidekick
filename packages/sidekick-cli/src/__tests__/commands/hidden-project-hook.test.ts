/**
 * Hidden-project suppression at the hook chokepoint.
 *
 * The claim under test is specific and load-bearing: a hidden project pays NO
 * daemon cost. Not "the daemon shuts down quickly" — nothing is constructed,
 * nothing is spawned, no socket is opened, and no pid/lock/socket file is left
 * behind at either project or user scope.
 *
 * @see packages/sidekick-cli/src/commands/hook-command.ts
 */
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Writable } from 'node:stream'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { HookName, ParsedHookInput } from '@sidekick/types'

// --- Spies on everything that could possibly touch a daemon -----------------
// vi.fn() inside a vi.mock() factory is NOT reset by vi.restoreAllMocks();
// each needs an explicit .mockClear() in beforeEach (see AGENTS.md).
const { mockDaemonStart, mockDaemonCtor, mockHandleHookCommand } = vi.hoisted(() => ({
  mockDaemonStart: vi.fn(),
  mockDaemonCtor: vi.fn(),
  mockHandleHookCommand: vi.fn(),
}))

vi.mock('@sidekick/core', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@sidekick/core')>()
  return {
    ...actual,
    // `function`, not an arrow — vitest 4 cannot use arrows as constructor mocks.
    DaemonClient: vi.fn().mockImplementation(function (this: unknown, ...args: unknown[]) {
      mockDaemonCtor(...args)
      return { start: mockDaemonStart.mockResolvedValue(undefined) }
    }),
  }
})

vi.mock('../../commands/hook.js', () => ({
  handleHookCommand: mockHandleHookCommand,
}))

class CollectingWritable extends Writable {
  data = ''
  _write(chunk: Buffer, _e: BufferEncoding, cb: (err?: Error | null) => void): void {
    this.data += chunk.toString()
    cb()
  }
}

function createFakeLogger() {
  return {
    trace: vi.fn() as any,
    debug: vi.fn() as any,
    info: vi.fn() as any,
    warn: vi.fn() as any,
    error: vi.fn() as any,
    fatal: vi.fn() as any,
    child: vi.fn() as any,
  }
}

describe('hidden-project suppression at the hook chokepoint', () => {
  let tmpRoot: string
  let homeDir: string
  let projectRoot: string
  let logger: ReturnType<typeof createFakeLogger>

  function writeHiddenList(entries: string[]): void {
    const dir = join(homeDir, '.sidekick')
    mkdirSync(dir, { recursive: true })
    writeFileSync(dir + '/core.yaml', `projects:\n  hidden:\n${entries.map((e) => `    - "${e}"`).join('\n')}\n`)
  }

  async function runHook(hookName: HookName = 'SessionStart'): Promise<{ output: string; exitCode: number }> {
    const { handleUnifiedHookCommand } = await import('../../commands/hook-command.js')
    const stdout = new CollectingWritable()
    const hookInput = {
      sessionId: 'test-session',
      hookEventName: hookName,
      cwd: projectRoot,
      raw: {},
    } as unknown as ParsedHookInput

    const result = await handleUnifiedHookCommand(
      hookName,
      {
        projectRoot,
        hookInput,
        correlationId: 'test-correlation',
        // Only homeDir is read on the guard path; the rest is never reached.
        runtime: { homeDir, logger } as never,
      },
      logger as never,
      stdout
    )
    return { output: stdout.data.trim(), exitCode: result.exitCode }
  }

  beforeEach(() => {
    tmpRoot = realpathSync.native(mkdtempSync(join(tmpdir(), 'sk-hook-hidden-')))
    homeDir = join(tmpRoot, 'home')
    projectRoot = join(tmpRoot, 'client-repo')
    mkdirSync(homeDir, { recursive: true })
    mkdirSync(projectRoot, { recursive: true })
    logger = createFakeLogger()

    mockDaemonStart.mockClear()
    mockDaemonCtor.mockClear()
    mockHandleHookCommand.mockClear()
    mockHandleHookCommand.mockResolvedValue(undefined)
    delete process.env.SIDEKICK_SUBPROCESS
  })

  afterEach(() => {
    rmSync(tmpRoot, { recursive: true, force: true })
    vi.restoreAllMocks()
  })

  // ==========================================================================
  // The core claim: nothing spawns
  // ==========================================================================

  describe('when the project is hidden', () => {
    beforeEach(() => {
      writeHiddenList([projectRoot])
    })

    it('never constructs a DaemonClient and never starts a daemon', async () => {
      await runHook()

      expect(mockDaemonCtor).not.toHaveBeenCalled()
      expect(mockDaemonStart).not.toHaveBeenCalled()
    })

    it('never reaches the downstream hook handler (no IPC)', async () => {
      await runHook()

      // All daemon IPC lives downstream of handleHookCommand. Not reaching it
      // is what guarantees no socket connect is even attempted.
      expect(mockHandleHookCommand).not.toHaveBeenCalled()
    })

    it('leaves no pid, socket, lock, or user-scope daemon registry file', async () => {
      const { getPidPath, getLockPath, getSocketPath, getUserPidPath } = await import('@sidekick/core')

      await runHook()

      expect(existsSync(getPidPath(projectRoot, homeDir))).toBe(false)
      expect(existsSync(getLockPath(projectRoot, homeDir))).toBe(false)
      expect(existsSync(getSocketPath(projectRoot))).toBe(false)
      // ~/.sidekick/daemons/<hash>.pid — the --kill-all discovery registry.
      expect(existsSync(getUserPidPath(projectRoot))).toBe(false)
    })

    it('writes nothing at all into the project directory', async () => {
      await runHook()

      // Hiding exists partly so no Sidekick files appear in the repo.
      expect(readdirSync(projectRoot)).toEqual([])
    })

    it('returns the Claude Code "nothing to say" response with exit code 0', async () => {
      const { output, exitCode } = await runHook()

      // Never an error, never a stall.
      expect(output).toBe('{}')
      expect(exitCode).toBe(0)
    })

    it('suppresses every hook, not just SessionStart', async () => {
      const hooks: HookName[] = ['SessionStart', 'UserPromptSubmit', 'PostToolUse', 'Stop', 'SessionEnd', 'PreCompact']

      for (const hook of hooks) {
        const { output, exitCode } = await runHook(hook)
        expect(output, `hook ${hook}`).toBe('{}')
        expect(exitCode, `hook ${hook}`).toBe(0)
      }

      expect(mockDaemonCtor).not.toHaveBeenCalled()
      expect(mockHandleHookCommand).not.toHaveBeenCalled()
    })

    it('emits a diagnosable suppression event naming the matched entry', async () => {
      await runHook()

      // Without this breadcrumb, "hidden on purpose" and "broken" are
      // indistinguishable in the logs.
      const logged = logger.info.mock.calls.concat(logger.debug.mock.calls, logger.warn.mock.calls)
      const serialised = JSON.stringify(logged)
      expect(serialised).toContain('project:hidden-suppressed')
      expect(serialised).toContain(projectRoot)
    })

    it('suppresses a subdirectory of the hidden project', async () => {
      const subdir = join(projectRoot, 'packages', 'api')
      mkdirSync(subdir, { recursive: true })
      projectRoot = subdir

      const { output } = await runHook()
      expect(output).toBe('{}')
      expect(mockHandleHookCommand).not.toHaveBeenCalled()
    })
  })

  // ==========================================================================
  // The guard must not fire when it shouldn't
  // ==========================================================================

  describe('when the project is NOT hidden', () => {
    /**
     * Assert the hidden guard did not fire.
     *
     * Deliberately NOT asserting that `handleHookCommand` ran: downstream of
     * the guard the hook may still bail into degraded mode (an unconfigured
     * temp dir has no healthy setup state), and that path also returns `{}`.
     * Only the absence of the suppression event isolates the guard itself.
     */
    function expectGuardDidNotFire(): void {
      const serialised = JSON.stringify(
        logger.info.mock.calls.concat(logger.debug.mock.calls, logger.warn.mock.calls)
      )
      expect(serialised).not.toContain('project:hidden-suppressed')
    }

    it('does not suppress when nothing is hidden', async () => {
      await runHook()

      expectGuardDidNotFire()
    })

    it('does not suppress a prefix-sharing sibling (/a/b hidden must not hide /a/bc)', async () => {
      const sibling = `${projectRoot}-archive`
      mkdirSync(sibling, { recursive: true })
      writeHiddenList([projectRoot])
      projectRoot = sibling

      await runHook()

      expectGuardDidNotFire()
    })

    it('does not suppress when the hidden list is malformed (fail safe, with a warning)', async () => {
      mkdirSync(join(homeDir, '.sidekick'), { recursive: true })
      writeFileSync(join(homeDir, '.sidekick', 'core.yaml'), 'projects:\n  hidden: "not-a-list"\n')

      await runHook()

      // A config typo must never silently disable Sidekick — but it must leave
      // a warning so the user can find out why nothing changed.
      expectGuardDidNotFire()
      expect(logger.warn).toHaveBeenCalled()
    })

    it('does not suppress when a DIFFERENT project is hidden', async () => {
      const other = join(tmpRoot, 'some-other-repo')
      mkdirSync(other, { recursive: true })
      writeHiddenList([other])

      await runHook()

      expectGuardDidNotFire()
    })
  })
})
