/**
 * Manages all periodic daemon timers: idle check, heartbeat, eviction,
 * and project registry heartbeat.
 */
import type { ConfigService, HiddenProjectVerdict, Logger, ProjectRegistryService } from '@sidekick/core'
import type { ServiceFactory } from '@sidekick/types'
import {
  IDLE_CHECK_INTERVAL_MS,
  HEARTBEAT_INTERVAL_MS,
  EVICTION_INTERVAL_MS,
  HIDDEN_CHECK_INTERVAL_MS,
  REGISTRY_HEARTBEAT_INTERVAL_MS,
} from './daemon-helpers.js'
import { LogEvents, isProjectHidden, logEvent, toErrorMessage } from '@sidekick/core'

export interface TimerManagerDeps {
  configService: ConfigService
  serviceFactory: ServiceFactory
  registryService: ProjectRegistryService
  logger: Logger
  projectDir: string
  /** Injected from Daemon — captured at process start, before constructor work. */
  startTime: number
  /** Called when idle timeout fires (daemon should self-terminate). */
  onIdle: () => Promise<void>
  /** Called on each heartbeat tick (write daemon status). */
  onHeartbeat: () => Promise<void>
  /** Called when the cleanup timer fires (daemon should enqueue a cleanup task). */
  onCleanup: () => Promise<void>
  /** Called when this daemon's own project turns out to be hidden (should self-terminate). */
  onHidden: (verdict: HiddenProjectVerdict) => Promise<void>
}

export class TimerManager {
  lastActivityTime = Date.now()
  readonly startTime: number

  private idleCheckInterval: ReturnType<typeof setInterval> | null = null
  private heartbeatInterval: ReturnType<typeof setInterval> | null = null
  private evictionTimer: ReturnType<typeof setInterval> | null = null
  private registryHeartbeatInterval: ReturnType<typeof setInterval> | null = null
  private cleanupTimer: ReturnType<typeof setInterval> | null = null
  private hiddenCheckInterval: ReturnType<typeof setInterval> | null = null

  constructor(private deps: TimerManagerDeps) {
    this.startTime = deps.startTime
  }

  /** Start idle timeout checker. Set daemon.idleTimeoutMs to 0 to disable. */
  startIdleCheck(): void {
    const idleTimeoutMs = this.deps.configService.core.daemon.idleTimeoutMs

    if (idleTimeoutMs === 0) {
      this.deps.logger.info('Idle timeout disabled')
      return
    }

    this.lastActivityTime = Date.now()
    this.idleCheckInterval = setInterval(() => {
      const idleTime = Date.now() - this.lastActivityTime
      if (idleTime >= idleTimeoutMs) {
        this.deps.logger.info('Idle timeout reached, shutting down', {
          idleTimeMs: idleTime,
          idleTimeoutMs,
        })
        void this.deps.onIdle()
      }
    }, IDLE_CHECK_INTERVAL_MS)
    this.idleCheckInterval.unref()
  }

  stopIdleCheck(): void {
    this.clearTimer('idleCheckInterval')
  }

  /** Start heartbeat: write daemon status every 5s for Monitoring UI. */
  startHeartbeat(): void {
    void this.deps.onHeartbeat()

    this.heartbeatInterval = setInterval(() => {
      void this.deps.onHeartbeat()
    }, HEARTBEAT_INTERVAL_MS)
    this.heartbeatInterval.unref()

    this.deps.logger.debug('Heartbeat started', { intervalMs: HEARTBEAT_INTERVAL_MS })
  }

  stopHeartbeat(): void {
    this.clearTimer('heartbeatInterval')
  }

  /**
   * Re-ask whether this daemon's project has become hidden, and stand down if so.
   *
   * The daemon is keyed to one project root and knows nothing about the hidden
   * list at startup — which was the gap: `sidekick project hide` reaches the
   * daemon of the path it hid, but a hidden repository can have a live daemon in
   * every one of its linked worktrees, and none of those is that path. Each
   * daemon has to notice for itself.
   *
   * Uses the same `isProjectHidden` the hook chokepoint uses, deliberately
   * including its fail-closed direction: if git cannot say whether this project
   * is a worktree of something hidden, the hooks are already no-opping, and a
   * daemon nobody will talk to has no business staying up.
   *
   * Public so tests can drive one tick without waiting a minute.
   */
  checkHidden(): void {
    let verdict: HiddenProjectVerdict
    try {
      verdict = isProjectHidden(this.deps.projectDir, { logger: this.deps.logger })
    } catch (err) {
      // isProjectHidden does not throw, but a self-check must never be the
      // reason a daemon dies, so an unexpected failure leaves it running.
      this.deps.logger.warn('Hidden-project self-check failed; daemon staying up', {
        projectDir: this.deps.projectDir,
        error: toErrorMessage(err),
      })
      return
    }

    if (!verdict.hidden) return

    // Stop the timer before handing off: shutdown is asynchronous and this
    // interval would otherwise fire again into a daemon already stopping.
    this.stopHiddenCheck()
    this.deps.logger.info('Project is hidden; daemon shutting itself down', {
      projectDir: this.deps.projectDir,
      matchedPath: verdict.matchedPath,
      match: verdict.match,
      error: verdict.error,
    })
    void this.deps.onHidden(verdict)
  }

  /** Start the periodic hidden-project self-check. */
  startHiddenCheck(): void {
    this.hiddenCheckInterval = setInterval(() => {
      this.checkHidden()
    }, HIDDEN_CHECK_INTERVAL_MS)
    this.hiddenCheckInterval.unref()

    this.deps.logger.debug('Hidden-project self-check started', { intervalMs: HIDDEN_CHECK_INTERVAL_MS })
  }

  stopHiddenCheck(): void {
    this.clearTimer('hiddenCheckInterval')
  }

  /** Start periodic eviction of orphaned sessions (every 5 minutes). */
  startEvictionTimer(): void {
    this.evictionTimer = setInterval(() => {
      void this.deps.serviceFactory.evictStaleSessions()
    }, EVICTION_INTERVAL_MS)
    this.evictionTimer.unref()

    this.deps.logger.info('Session eviction timer started', { intervalMs: EVICTION_INTERVAL_MS })
    logEvent(this.deps.logger, LogEvents.sessionEvictionStarted({ intervalMs: EVICTION_INTERVAL_MS }))
  }

  stopEvictionTimer(): void {
    this.clearTimer('evictionTimer')
  }

  /** Start periodic cleanup timer (runs every config.core.daemon.cleanup.intervalHours hours). */
  startCleanupTimer(): void {
    const intervalMs = this.deps.configService.core.daemon.cleanup.intervalHours * 60 * 60 * 1000
    this.cleanupTimer = setInterval(() => {
      void this.deps.onCleanup()
    }, intervalMs)
    this.cleanupTimer.unref()

    this.deps.logger.info('Cleanup timer started', { intervalMs })
    logEvent(this.deps.logger, LogEvents.cleanupTimerStarted({ intervalMs }))
  }

  stopCleanupTimer(): void {
    this.clearTimer('cleanupTimer')
  }

  /** Register this project in the user-level registry for UI discovery. */
  async registerProject(): Promise<void> {
    try {
      await this.deps.registryService.register(this.deps.projectDir)
      this.deps.logger.info('Project registered for UI discovery', { projectDir: this.deps.projectDir })
    } catch (err) {
      this.deps.logger.warn('Failed to register project', {
        error: toErrorMessage(err),
      })
    }
  }

  startRegistryHeartbeat(): void {
    this.registryHeartbeatInterval = setInterval(() => {
      void this.registerProject()
    }, REGISTRY_HEARTBEAT_INTERVAL_MS)
    this.registryHeartbeatInterval.unref()

    this.deps.logger.debug('Registry heartbeat started', { intervalMs: REGISTRY_HEARTBEAT_INTERVAL_MS })
  }

  stopRegistryHeartbeat(): void {
    this.clearTimer('registryHeartbeatInterval')
  }

  async startAll(): Promise<void> {
    this.startIdleCheck()
    this.startHeartbeat()
    this.startEvictionTimer()
    this.startCleanupTimer()
    await this.registerProject()
    this.startRegistryHeartbeat()
    this.startHiddenCheck()
  }

  stopAll(): void {
    this.stopIdleCheck()
    this.stopHeartbeat()
    this.stopEvictionTimer()
    this.stopCleanupTimer()
    this.stopRegistryHeartbeat()
    this.stopHiddenCheck()
  }

  private clearTimer(
    field:
      | 'idleCheckInterval'
      | 'heartbeatInterval'
      | 'evictionTimer'
      | 'registryHeartbeatInterval'
      | 'cleanupTimer'
      | 'hiddenCheckInterval'
  ): void {
    if (this[field]) {
      clearInterval(this[field])
      this[field] = null
    }
  }
}
