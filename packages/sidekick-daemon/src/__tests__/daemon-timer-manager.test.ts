/**
 * Timer Manager Tests
 *
 * Tests the TimerManager class extracted from Daemon (Step 3).
 * Verifies idle check, heartbeat, eviction, and registry timers.
 *
 * @see docs/design/CLI.md §7 Daemon Lifecycle Management
 * @see docs/design/DAEMON.md §4.6 / §4.7
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { HiddenProjectVerdict } from '@sidekick/core'
import { TimerManager, type TimerManagerDeps } from '../daemon-timer-manager.js'
import {
  IDLE_CHECK_INTERVAL_MS,
  HEARTBEAT_INTERVAL_MS,
  EVICTION_INTERVAL_MS,
  HIDDEN_CHECK_INTERVAL_MS,
  REGISTRY_HEARTBEAT_INTERVAL_MS,
} from '../daemon-helpers.js'

function createMockDeps(overrides?: Partial<TimerManagerDeps>): TimerManagerDeps {
  return {
    configService: {
      core: { daemon: { idleTimeoutMs: 300_000, cleanup: { intervalHours: 4 } } },
    } as unknown as TimerManagerDeps['configService'],
    serviceFactory: {
      evictStaleSessions: vi.fn().mockResolvedValue(0),
    } as unknown as TimerManagerDeps['serviceFactory'],
    registryService: {
      register: vi.fn().mockResolvedValue(undefined),
    } as unknown as TimerManagerDeps['registryService'],
    logger: {
      info: vi.fn() as any,
      warn: vi.fn() as any,
      debug: vi.fn() as any,
      error: vi.fn() as any,
      fatal: vi.fn() as any,
      trace: vi.fn() as any,
      child: vi.fn().mockReturnThis() as any,
    } as unknown as TimerManagerDeps['logger'],
    projectDir: '/tmp/test-project',
    startTime: Date.now(),
    onIdle: vi.fn().mockResolvedValue(undefined),
    onHeartbeat: vi.fn().mockResolvedValue(undefined),
    onCleanup: vi.fn().mockResolvedValue(undefined),
    onHidden: vi.fn().mockResolvedValue(undefined),
    ...overrides,
  }
}

/** The verdict the first `onHidden` call carried. */
function firstVerdict(deps: TimerManagerDeps): HiddenProjectVerdict {
  return vi.mocked(deps.onHidden).mock.calls[0][0]
}

/** Run git hermetically — fixtures must not depend on the developer's ~/.gitconfig. */
function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env,
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_SYSTEM: '/dev/null',
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    },
  })
}

describe('TimerManager', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  // ── Idle check ─────────────────────────────────────────────────────────

  describe('idle check', () => {
    it('should fire onIdle after configured timeout', async () => {
      const deps = createMockDeps()
      const tm = new TimerManager(deps)

      tm.startIdleCheck()

      // Advance to just under idle timeout — should NOT fire
      // Idle timeout is 300s, checks every 30s. After 270s (9 checks), still under 300s.
      await vi.advanceTimersByTimeAsync(270_000)
      expect(deps.onIdle).not.toHaveBeenCalled()

      // Advance to 300s — the 10th check fires and sees idleTime >= 300s
      await vi.advanceTimersByTimeAsync(IDLE_CHECK_INTERVAL_MS)
      expect(deps.onIdle).toHaveBeenCalled()

      tm.stopIdleCheck()
    })

    it('should not fire when activity is recent', async () => {
      const deps = createMockDeps()
      const tm = new TimerManager(deps)

      tm.startIdleCheck()

      // Advance 4 minutes (under 5-minute default)
      await vi.advanceTimersByTimeAsync(4 * 60 * 1000)

      // Reset activity
      tm.lastActivityTime = Date.now()

      // Advance another 4 minutes — still within timeout of last activity
      await vi.advanceTimersByTimeAsync(4 * 60 * 1000)
      expect(deps.onIdle).not.toHaveBeenCalled()

      tm.stopIdleCheck()
    })

    it('should disable idle check when idleTimeoutMs = 0', () => {
      const deps = createMockDeps({
        configService: {
          core: { daemon: { idleTimeoutMs: 0 } },
        } as unknown as TimerManagerDeps['configService'],
      })
      const tm = new TimerManager(deps)

      tm.startIdleCheck()

      // Should have logged 'Idle timeout disabled'
      expect(deps.logger.info).toHaveBeenCalledWith('Idle timeout disabled')

      tm.stopIdleCheck()
    })
  })

  // ── Heartbeat ──────────────────────────────────────────────────────────

  describe('heartbeat', () => {
    it('should fire onHeartbeat immediately and then at HEARTBEAT_INTERVAL_MS', async () => {
      const deps = createMockDeps()
      const tm = new TimerManager(deps)

      tm.startHeartbeat()

      // Should fire immediately
      expect(deps.onHeartbeat).toHaveBeenCalledTimes(1)

      // Advance by one interval
      await vi.advanceTimersByTimeAsync(HEARTBEAT_INTERVAL_MS)
      expect(deps.onHeartbeat).toHaveBeenCalledTimes(2)

      // Advance by another interval
      await vi.advanceTimersByTimeAsync(HEARTBEAT_INTERVAL_MS)
      expect(deps.onHeartbeat).toHaveBeenCalledTimes(3)

      tm.stopHeartbeat()
    })
  })

  // ── Eviction timer ─────────────────────────────────────────────────────

  describe('eviction timer', () => {
    it('should call serviceFactory.evictStaleSessions at EVICTION_INTERVAL_MS', async () => {
      const deps = createMockDeps()
      const tm = new TimerManager(deps)

      tm.startEvictionTimer()

      // Not called immediately
      expect(deps.serviceFactory.evictStaleSessions).not.toHaveBeenCalled()

      // Advance to first interval
      await vi.advanceTimersByTimeAsync(EVICTION_INTERVAL_MS)
      expect(deps.serviceFactory.evictStaleSessions).toHaveBeenCalledTimes(1)

      // Advance to second interval
      await vi.advanceTimersByTimeAsync(EVICTION_INTERVAL_MS)
      expect(deps.serviceFactory.evictStaleSessions).toHaveBeenCalledTimes(2)

      tm.stopEvictionTimer()
    })
  })

  // ── Cleanup timer ──────────────────────────────────────────────────────

  describe('cleanup timer', () => {
    it('startCleanupTimer fires onCleanup on the configured interval', async () => {
      const deps = createMockDeps()
      const tm = new TimerManager(deps)

      tm.startCleanupTimer()
      expect(deps.onCleanup).not.toHaveBeenCalled()

      await vi.advanceTimersByTimeAsync(4 * 60 * 60 * 1000)
      expect(deps.onCleanup).toHaveBeenCalledTimes(1)

      tm.stopCleanupTimer()
      await vi.advanceTimersByTimeAsync(4 * 60 * 60 * 1000)
      expect(deps.onCleanup).toHaveBeenCalledTimes(1) // no further calls after stop
    })
  })

  // ── Registry heartbeat ─────────────────────────────────────────────────

  describe('registry heartbeat', () => {
    it('should call registryService.register at REGISTRY_HEARTBEAT_INTERVAL_MS', async () => {
      const deps = createMockDeps()
      const tm = new TimerManager(deps)

      tm.startRegistryHeartbeat()

      // Not called immediately by startRegistryHeartbeat (registerProject is separate)
      expect(deps.registryService.register).not.toHaveBeenCalled()

      // Advance one interval
      await vi.advanceTimersByTimeAsync(REGISTRY_HEARTBEAT_INTERVAL_MS)
      expect(deps.registryService.register).toHaveBeenCalledTimes(1)

      tm.stopRegistryHeartbeat()
    })
  })

  // ── registerProject ────────────────────────────────────────────────────

  describe('registerProject', () => {
    it('should register the project and log success', async () => {
      const deps = createMockDeps()
      const tm = new TimerManager(deps)

      await tm.registerProject()

      expect(deps.registryService.register).toHaveBeenCalledWith('/tmp/test-project')
      expect(deps.logger.info).toHaveBeenCalledWith('Project registered for UI discovery', {
        projectDir: '/tmp/test-project',
      })
    })

    it('should handle errors gracefully without throwing', async () => {
      const deps = createMockDeps({
        registryService: {
          register: vi.fn().mockRejectedValue(new Error('registry error')),
        } as unknown as TimerManagerDeps['registryService'],
      })
      const tm = new TimerManager(deps)

      await expect(tm.registerProject()).resolves.not.toThrow()
      expect(deps.logger.warn).toHaveBeenCalledWith(
        'Failed to register project',
        expect.objectContaining({ error: 'registry error' })
      )
    })
  })

  // ── stopAll ────────────────────────────────────────────────────────────

  describe('stopAll', () => {
    it('should clear all intervals', async () => {
      const deps = createMockDeps()
      const tm = new TimerManager(deps)

      tm.startIdleCheck()
      tm.startHeartbeat()
      tm.startEvictionTimer()
      tm.startRegistryHeartbeat()

      // Reset mock counts
      ;(deps.onHeartbeat as ReturnType<typeof vi.fn>).mockClear()
      ;(deps.serviceFactory.evictStaleSessions as ReturnType<typeof vi.fn>).mockClear()
      ;(deps.registryService.register as ReturnType<typeof vi.fn>).mockClear()

      tm.stopAll()

      // Advance well past all intervals — nothing should fire
      await vi.advanceTimersByTimeAsync(REGISTRY_HEARTBEAT_INTERVAL_MS * 2)
      expect(deps.onHeartbeat).not.toHaveBeenCalled()
      expect(deps.serviceFactory.evictStaleSessions).not.toHaveBeenCalled()
      expect(deps.registryService.register).not.toHaveBeenCalled()
    })
  })

  // ── startAll ───────────────────────────────────────────────────────────

  describe('startAll', () => {
    it('should start all timers and register the project', async () => {
      const deps = createMockDeps()
      const tm = new TimerManager(deps)

      await tm.startAll()

      // registerProject was called
      expect(deps.registryService.register).toHaveBeenCalledTimes(1)
      // heartbeat fires immediately
      expect(deps.onHeartbeat).toHaveBeenCalledTimes(1)

      tm.stopAll()
    })
  })

  // ── hidden-project self-check ─────────────────────────────────────────

  /**
   * These use a REAL hidden-projects file and REAL git worktrees, driven through
   * the real `isProjectHidden`. The whole point of the self-check is the case the
   * CLI cannot reach — a daemon running in a linked worktree of a repository that
   * was hidden by its main path — and that verdict is settled by asking git.
   * A stubbed predicate would test the wiring and miss the behaviour.
   */
  describe('hidden-project self-check', () => {
    let tmpRoot: string
    let homeDir: string
    let originalHome: string | undefined

    /** Write ~/.sidekick/hidden-projects.yaml for the injected HOME. */
    function writeHiddenList(entries: string[]): void {
      const dir = path.join(homeDir, '.sidekick')
      fs.mkdirSync(dir, { recursive: true })
      fs.writeFileSync(
        path.join(dir, 'hidden-projects.yaml'),
        `hidden:\n${entries.map((e) => `  - "${e}"`).join('\n')}\n`,
        'utf8'
      )
    }

    beforeEach(() => {
      // realpath: the matcher canonicalises, and on macOS /var is a symlink.
      tmpRoot = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'sk-daemon-hidden-')))
      homeDir = path.join(tmpRoot, 'home')
      fs.mkdirSync(homeDir, { recursive: true })
      // The daemon injects no home — it reads os.homedir(), which is $HOME.
      originalHome = process.env.HOME
      process.env.HOME = homeDir
    })

    afterEach(() => {
      if (originalHome === undefined) delete process.env.HOME
      else process.env.HOME = originalHome
      fs.rmSync(tmpRoot, { recursive: true, force: true })
    })

    it('does not fire for a project nobody has hidden', async () => {
      const projectDir = path.join(tmpRoot, 'visible')
      fs.mkdirSync(projectDir, { recursive: true })
      const deps = createMockDeps({ projectDir })
      const tm = new TimerManager(deps)

      tm.startHiddenCheck()
      await vi.advanceTimersByTimeAsync(HIDDEN_CHECK_INTERVAL_MS * 5)

      expect(deps.onHidden).not.toHaveBeenCalled()
      tm.stopHiddenCheck()
    })

    it('fires when the project is hidden while the daemon is running', async () => {
      const projectDir = path.join(tmpRoot, 'client-repo')
      fs.mkdirSync(projectDir, { recursive: true })
      const deps = createMockDeps({ projectDir })
      const tm = new TimerManager(deps)

      tm.startHiddenCheck()
      await vi.advanceTimersByTimeAsync(HIDDEN_CHECK_INTERVAL_MS)
      expect(deps.onHidden).not.toHaveBeenCalled()

      // The user hides the project mid-flight.
      writeHiddenList([projectDir])
      await vi.advanceTimersByTimeAsync(HIDDEN_CHECK_INTERVAL_MS)

      expect(deps.onHidden).toHaveBeenCalledTimes(1)
      expect(firstVerdict(deps)).toMatchObject({ hidden: true, matchedPath: projectDir, match: 'exact' })
    })

    it("terminates a WORKTREE's daemon when the MAIN repository is hidden", async () => {
      const mainRepo = path.join(tmpRoot, 'main')
      fs.mkdirSync(mainRepo, { recursive: true })
      git(mainRepo, 'init', '-q', '-b', 'main')
      git(mainRepo, 'commit', '-q', '--allow-empty', '-m', 'init')
      const worktree = path.join(tmpRoot, 'wt-a')
      git(mainRepo, 'worktree', 'add', '-q', '-b', 'a', worktree)

      // This daemon is keyed to the worktree. `project hide <main>` never
      // touches its PID file — it has to notice on its own.
      const deps = createMockDeps({ projectDir: worktree })
      const tm = new TimerManager(deps)

      tm.startHiddenCheck()
      writeHiddenList([mainRepo])
      await vi.advanceTimersByTimeAsync(HIDDEN_CHECK_INTERVAL_MS)

      expect(deps.onHidden).toHaveBeenCalledTimes(1)
      expect(firstVerdict(deps)).toMatchObject({ hidden: true, matchedPath: mainRepo, match: 'worktree' })
    })

    it('hands off exactly once — shutdown is async and must not be re-entered', async () => {
      const projectDir = path.join(tmpRoot, 'client-repo')
      fs.mkdirSync(projectDir, { recursive: true })
      writeHiddenList([projectDir])
      const deps = createMockDeps({ projectDir })
      const tm = new TimerManager(deps)

      tm.startHiddenCheck()
      await vi.advanceTimersByTimeAsync(HIDDEN_CHECK_INTERVAL_MS * 5)

      expect(deps.onHidden).toHaveBeenCalledTimes(1)
    })

    it('is wired into startAll, so a live daemon always has it', async () => {
      const projectDir = path.join(tmpRoot, 'client-repo')
      fs.mkdirSync(projectDir, { recursive: true })
      writeHiddenList([projectDir])
      const deps = createMockDeps({ projectDir })
      const tm = new TimerManager(deps)

      await tm.startAll()
      await vi.advanceTimersByTimeAsync(HIDDEN_CHECK_INTERVAL_MS)

      expect(deps.onHidden).toHaveBeenCalledTimes(1)
      tm.stopAll()
    })

    it('stopAll silences it', async () => {
      const projectDir = path.join(tmpRoot, 'client-repo')
      fs.mkdirSync(projectDir, { recursive: true })
      const deps = createMockDeps({ projectDir })
      const tm = new TimerManager(deps)

      await tm.startAll()
      tm.stopAll()
      writeHiddenList([projectDir])
      await vi.advanceTimersByTimeAsync(HIDDEN_CHECK_INTERVAL_MS * 5)

      expect(deps.onHidden).not.toHaveBeenCalled()
    })
  })

  // ── lastActivityTime ──────────────────────────────────────────────────

  describe('lastActivityTime', () => {
    it('should be writable', () => {
      const deps = createMockDeps()
      const tm = new TimerManager(deps)

      const before = tm.lastActivityTime
      tm.lastActivityTime = before + 1000
      expect(tm.lastActivityTime).toBe(before + 1000)
    })
  })
})
