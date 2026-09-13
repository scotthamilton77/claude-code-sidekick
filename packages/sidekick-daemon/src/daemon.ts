import {
  createAssetResolver,
  createConfigService,
  createDeferredLogger,
  createLogManager,
  getDefaultAssetsDir,
  getSocketPath,
  HandlerRegistryImpl,
  updateDaemonHealth,
  ProjectRegistryService,
  IpcServer,
  Logger,
  LogManager,
  projectStateDir,
  reconstructTranscriptPath,
  ServiceFactoryImpl,
  ClaudeCodeStatuslineProbe,
  StateService,
  LogEvents,
  logEvent,
  SessionLogWriter,
  setSessionLogWriter,
  TaskTypes,
  toErrorMessage,
  type AssetResolver,
  type ConfigService,
  type HiddenProjectVerdict,
} from '@sidekick/core'
import {
  registerStagingHandlers,
  classifyCompletion,
  handleVCUnverifiedSet,
  handleVCUnverifiedClear,
  ReminderEvents,
  ReminderOrchestrator,
  stagePersonaRemindersForSession,
  restagePersonaRemindersForActiveSessions,
} from '@sidekick/feature-reminders'
import {
  registerHandlers as registerSessionSummaryHandlers,
  setSessionPersona,
  generateSnarkyMessageOnDemand,
  generateResumeMessageOnDemand,
  createSessionSummaryState,
  evaluateStatuslineGate,
  SessionSummaryEvents,
} from '@sidekick/feature-session-summary'
import type {
  HandlerRegistry,
  TranscriptService,
  TranscriptMetrics,
  StagingService,
  ServiceFactory,
  HookName,
  HookEvent,
  DaemonContext,
  RuntimePaths,
  ProfileProviderFactory as ProfileProviderFactoryInterface,
  CleanupReason,
  SessionType,
  StatuslineAvailabilityProbe,
} from '@sidekick/types'
import type { LLMProvider } from '@sidekick/shared-providers'
import { homedir } from 'os'
import path from 'path'
import { ConfigChangeEvent, ConfigWatcher } from './config-watcher.js'
import { PersonaChangeEvent, SessionPersonaWatcher } from './session-persona-watcher.js'
import { CavemanChangeEvent, SessionCavemanWatcher } from './session-caveman-watcher.js'
import { ContextMetricsService, createContextMetricsService } from './context-metrics/index.js'
import { registerStandardTaskHandlers } from './task-handlers.js'
import { TaskRegistry } from './task-registry.js'
import { TaskEngine } from './task-engine.js'
import { stagePersonaTransition } from './persona-transition.js'
import {
  VERSION,
  diffConfigs,
  resolveTranscriptPath,
  getCavemanConfigDefault,
  getPersonaInjectionEnabled,
  shouldRunStartupCleanup,
  nextStoredSessionType,
} from './daemon-helpers.js'
import { writePid, writeToken, cleanup, setupErrorHandlers } from './daemon-io.js'
import { TimerManager } from './daemon-timer-manager.js'
import { LogMetricsManager } from './daemon-log-metrics.js'
import { LLMProviderManager } from './daemon-llm-manager.js'

/**
 * Daemon Process Entrypoint
 *
 * The Daemon is a long-running background process responsible for:
 * 1. Single-writer state management (preventing race conditions)
 * 2. Background task execution (heavy compute offloading)
 * 3. IPC communication with the CLI
 *
 * @see docs/design/DAEMON.md
 */

export class Daemon {
  private projectDir: string
  private configService: ConfigService
  private logger: Logger
  private logManager: LogManager
  private stateService: StateService
  private userStateService: StateService
  /** Non-caching state service for staging files (cross-process access) */
  private stagingStateService: StateService
  private taskEngine: TaskEngine
  private taskRegistry: TaskRegistry
  private ipcServer: IpcServer
  private configWatcher: ConfigWatcher
  private personaWatcher: SessionPersonaWatcher
  private cavemanWatcher: SessionCavemanWatcher
  private handlerRegistry: HandlerRegistry
  private serviceFactory: ServiceFactory
  private assetResolver: AssetResolver
  private llmManager: LLMProviderManager
  private contextMetricsService: ContextMetricsService
  /** Reminder orchestrator for cross-reminder coordination rules */
  private orchestrator: ReminderOrchestrator
  private logMetrics: LogMetricsManager
  /** Transient cache for persona handoff across /clear boundaries */
  private lastClearedPersona: { personaId: string; timestamp: number } | null = null
  private token: string = ''
  private registryService: ProjectRegistryService
  private timerManager: TimerManager
  private sessionLogWriter: SessionLogWriter
  /**
   * Probe for whether a sidekick statusline is configured for this project.
   * Surfaced on DaemonContext so the session-summary gate can suppress the
   * snarky/resume LLM work nothing would render. Fails open.
   *
   * Session ANALYSIS is deliberately NOT gated: the UI session picker,
   * SummaryStrip and `sidekick sessions` all title from `session-summary.json`,
   * so suppressing it would leave those consumers untitled.
   *
   * @see packages/feature-session-summary/src/statusline-gate.ts
   */
  private statuslineAvailability: StatuslineAvailabilityProbe

  /**
   * Parent session type keyed by sessionId. Only updated by parent hooks
   * (interactive/non-interactive); subagent 'agent' hooks share the parent
   * sessionId and are ignored so they cannot flip the stored type. Surfaced onto
   * DaemonContext.sessionType to gate expensive session-summary work.
   */
  private readonly sessionTypes = new Map<string, SessionType>()

  /** Cache persona for handoff on clear. */
  private cachePersonaForClear(personaId: string): void {
    this.lastClearedPersona = { personaId, timestamp: Date.now() }
    this.logger.debug('Cached persona for clear handoff', { personaId })
  }

  /** Consume cached persona if fresh (< 5s). Returns null if stale/absent. */
  private consumeCachedPersona(): string | null {
    if (!this.lastClearedPersona) {
      this.logger.debug('consumeCachedPersona: no cached persona available')
      return null
    }
    const HANDOFF_TTL_MS = 5000
    const age = Date.now() - this.lastClearedPersona.timestamp
    if (age > HANDOFF_TTL_MS) {
      this.logger.debug('Stale persona handoff ignored', { age, personaId: this.lastClearedPersona.personaId })
      this.lastClearedPersona = null
      return null
    }
    const personaId = this.lastClearedPersona.personaId
    this.lastClearedPersona = null
    this.logger.debug('Consumed persona from clear handoff', { personaId, age })
    return personaId
  }

  private buildRuntimePaths(): RuntimePaths {
    return {
      projectDir: this.projectDir,
      userConfigDir: this.userStateService.rootDir(),
      projectConfigDir: path.join(this.projectDir, '.sidekick'),
      projectStateDir: this.stateService.rootDir(),
    }
  }

  constructor(projectDir: string) {
    const startTime = Date.now()
    this.projectDir = projectDir

    // Initialize Asset Resolver first (needed for configService YAML defaults)
    this.assetResolver = createAssetResolver({
      defaultAssetsDir: getDefaultAssetsDir(),
      projectRoot: projectDir,
    })

    // Create ConfigService with assets to enable YAML feature defaults.
    // The real logger cannot exist yet — its level and rotation settings come
    // from the very config being loaded here. Record the loader's diagnostics
    // (legacy-filename warnings, override traces) in a deferred logger and
    // replay them the moment the real logger is up, so they are never dropped.
    const bootLogger = createDeferredLogger()
    this.configService = createConfigService({
      projectRoot: projectDir,
      assets: this.assetResolver,
      logger: bootLogger,
    })

    // Initialize Logger with counting wrapper for statusline {logs} indicator
    const logDir = path.join(projectStateDir(projectDir), 'logs')
    this.logManager = createLogManager({
      name: 'sidekickd',
      level: this.configService.core.logging.level,
      context: {},
      destinations: {
        file: {
          path: path.join(logDir, 'sidekickd.log'),
          maxSizeBytes: this.configService.core.logging.rotation?.maxSizeBytes ?? 2_097_152, // 2MB (ephemeral debug window)
          maxFiles: this.configService.core.logging.rotation?.maxFiles ?? 2,
        },
        console: { enabled: this.configService.core.logging.consoleEnabled },
      },
    })
    // Create log-metrics manager (owns counting logger, log counters, heartbeat writer)
    this.logMetrics = new LogMetricsManager({
      logManager: this.logManager,
      getStateService: () => this.stateService,
      getTaskEngine: () => this.taskEngine,
      getStartTime: () => this.timerManager.startTime,
    })
    this.logger = this.logMetrics.createCountingLogger()

    // Flush config-load diagnostics recorded before the logger existed.
    bootLogger.drainTo(this.logger)

    // Initialize per-session log writer for session-scoped log files
    const sessionsDir = path.join(projectStateDir(projectDir), 'sessions')
    this.sessionLogWriter = new SessionLogWriter({
      sessionsDir,
      maxHandles: 10,
      idleTimeoutMs: 30 * 60 * 1000,
    })
    setSessionLogWriter(this.sessionLogWriter)

    // Initialize Components
    // Pass config getter for hot-reload support - dev mode changes picked up dynamically
    this.stateService = new StateService(projectDir, {
      cache: true,
      logger: this.logger,
      config: () => this.configService.getAll(),
    })
    // User-level state service for ~/.sidekick/ (stateDir: '' means no .sidekick prefix)
    const userConfigDir = path.join(homedir(), '.sidekick')
    this.userStateService = new StateService(userConfigDir, {
      stateDir: '',
      cache: true,
      logger: this.logger,
      config: () => this.configService.getAll(),
    })
    // Project registry for UI discovery (~/.sidekick/projects/)
    const registryRoot = path.join(homedir(), '.sidekick', 'projects')
    this.registryService = new ProjectRegistryService(registryRoot, this.logger)

    // Statusline availability probe. Two independent signals behind a short
    // TTL cache: settings-file detection across ~/.claude/settings.json,
    // <project>/.claude/settings.json and <project>/.claude/settings.local.json;
    // and a render heartbeat, which independently permits generation for users
    // whose configured command renders sidekick without naming it.
    // ConfigWatcher is deliberately not used for invalidation: it watches
    // .sidekick/ and the assets dir, never .claude/settings*.json. The TTL
    // bounds how long a mid-session statusline addition goes unnoticed.
    this.statuslineAvailability = new ClaudeCodeStatuslineProbe({
      projectDir,
      homeDir: homedir(),
      logger: this.logger,
    })

    // Non-caching state service for staging files (cross-process access)
    // CLI writes/deletes staging files, daemon reads them - caching would cause staleness
    this.stagingStateService = new StateService(projectDir, {
      cache: false,
      logger: this.logger,
      config: () => this.configService.getAll(),
    })
    this.taskEngine = new TaskEngine(this.logger, this.getContextForTask.bind(this))
    this.taskRegistry = new TaskRegistry(this.stateService, this.logger)

    // Initialize Config Watcher for hot-reload (design/DAEMON.md §4.3)
    // In dev mode, also watch source assets directory for immediate feedback
    // ConfigWatcher handles depth separation internally:
    // - Config dirs (.sidekick/): depth 0, ignores daemon runtime files
    // - Assets dir: depth 2 for subdirectories (defaults/, prompts/, personas/)
    this.configWatcher = new ConfigWatcher(
      {
        projectDir: path.join(this.projectDir, '.sidekick'),
        devAssetsDir: this.configService.core.development.enabled ? getDefaultAssetsDir() : undefined,
      },
      this.logger,
      this.handleConfigChange.bind(this)
    )

    // Watch for session-persona.json changes (CLI writes directly for sandbox compatibility)
    this.personaWatcher = new SessionPersonaWatcher(
      { sidekickDir: this.stateService.rootDir() },
      this.logger,
      this.handlePersonaChange.bind(this)
    )

    // Watch for caveman-mode.json changes (CLI writes directly, bypassing daemon cache)
    this.cavemanWatcher = new SessionCavemanWatcher(
      { sidekickDir: this.stateService.rootDir() },
      this.logger,
      this.handleCavemanChange.bind(this)
    )

    // Initialize Handler Registry
    this.handlerRegistry = new HandlerRegistryImpl({
      logger: this.logger,
      sessionId: '', // Updated on SessionStart
    })

    // Initialize Service Factory for session-scoped services
    this.serviceFactory = new ServiceFactoryImpl({
      stateDir: this.stateService.rootDir(),
      logger: this.logger,
      handlers: this.handlerRegistry,
      stateService: this.stateService,
      stagingStateService: this.stagingStateService,
      watchDebounceMs: this.configService.transcript.watchDebounceMs,
      metricsPersistIntervalMs: this.configService.transcript.metricsPersistIntervalMs,
    })

    // Initialize Timer Manager (idle check, heartbeat, eviction, registry)
    this.timerManager = new TimerManager({
      configService: this.configService,
      serviceFactory: this.serviceFactory,
      registryService: this.registryService,
      logger: this.logger,
      projectDir: this.projectDir,
      startTime,
      onIdle: () => this.stop(),
      onHeartbeat: () => this.logMetrics.writeHeartbeat(),
      onCleanup: () => this.enqueueCleanup('timer'),
      onHidden: (verdict) => this.stopBecauseHidden(verdict),
    })

    // Initialize Context Metrics Service
    this.contextMetricsService = createContextMetricsService({
      projectDir,
      logger: this.logger,
      projectStateService: this.stateService,
      userStateService: this.userStateService,
      skipCliCapture: false,
    })

    this.llmManager = new LLMProviderManager({
      configService: this.configService,
      stateService: this.stateService,
      logger: this.logger,
    })

    // Initialize Reminder Orchestrator for cross-reminder coordination
    // Uses serviceFactory.getStagingService for session-scoped staging access
    this.orchestrator = new ReminderOrchestrator({
      getStagingService: (sessionId) => this.serviceFactory.getStagingService(sessionId),
      stateService: this.stateService,
      logger: this.logger,
    })

    // Register staging handlers (Reminders feature)
    // These handlers listen for SessionStart/transcript events and stage reminders
    // for CLI consumption. They need DaemonContext at invocation time.
    this.registerStagingHandlers()

    // Initialize IPC
    const socketPath = getSocketPath(projectDir)
    this.ipcServer = new IpcServer(socketPath, this.logger, this.handleIpcRequest.bind(this))
  }

  async start(): Promise<void> {
    try {
      this.logger.info('Daemon starting', { projectDir: this.projectDir, pid: process.pid })

      // Emit daemon:starting event (before any initialization)
      logEvent(this.logger, LogEvents.daemonStarting({ projectDir: this.projectDir, pid: process.pid }))

      // 0. Set up process-level error handlers (per design/DAEMON.md §5)
      setupErrorHandlers(this.logger, this.projectDir, () => cleanup(this.projectDir))

      // 1. Write PID file
      await writePid(this.projectDir)

      // 2. Generate and write Token
      this.token = await writeToken(this.projectDir)

      // 3. Preload StateService cache with existing global state files
      await this.stateService.preloadDirectory(this.stateService.globalStateDir())

      // 4. Initialize Context Metrics (writes defaults, triggers async CLI capture)
      await this.contextMetricsService.initialize()

      // 5. Clean up orphaned tasks from previous runs (orphan prevention)
      const orphanCount = await this.taskRegistry.cleanupOrphans()
      if (orphanCount > 0) {
        this.logger.info('Cleaned up orphaned tasks', { orphanCount })
      }

      // 6. Register standard task handlers
      registerStandardTaskHandlers(
        this.taskEngine,
        this.stateService,
        this.projectDir,
        this.logger,
        this.configService.getAll(),
        this.assetResolver
      )

      // 7. Start IPC Server
      await this.ipcServer.start()
      logEvent(this.logger, LogEvents.ipcServerStarted({ socketPath: getSocketPath(this.projectDir) }))

      // 8. Start config watcher for hot-reload
      this.configWatcher.start()
      const watchedFiles = [
        path.join(this.projectDir, '.sidekick'),
        path.join(homedir(), '.sidekick'),
        ...(this.configService.core.development.enabled ? [getDefaultAssetsDir()] : []),
      ]
      logEvent(this.logger, LogEvents.configWatcherStarted({ projectDir: this.projectDir, watchedFiles }))

      // 8b. Start persona watcher for CLI-written persona changes
      this.personaWatcher.start()
      this.cavemanWatcher.start()

      // Enqueue a startup cleanup unless one ran within the interval
      const cleanupCfg = this.configService.core.daemon.cleanup
      const cleanupIntervalMs = cleanupCfg.intervalHours * 60 * 60 * 1000
      const registryState = await this.taskRegistry.getState()
      const lastCleanupAt = registryState.lastCleanupAt
      if (shouldRunStartupCleanup(lastCleanupAt, cleanupIntervalMs, Date.now())) {
        await this.enqueueCleanup('startup')
      } else if (lastCleanupAt !== undefined) {
        // Only reachable when a prior cleanup ran, so lastCleanupAt is defined.
        this.logger.info('Cleanup skipped — ran recently', {
          lastCleanupAt,
          intervalMs: cleanupIntervalMs,
        })
        logEvent(this.logger, LogEvents.cleanupSkippedRecent({ lastCleanupAt, intervalMs: cleanupIntervalMs }))
      }

      // 9–12. Start all periodic timers (idle, heartbeat, eviction, registry, cleanup)
      await this.timerManager.startAll()

      this.logger.info('Daemon started successfully')

      // Emit daemon:started event (all initialization complete)
      logEvent(this.logger, LogEvents.daemonStarted({ startupDurationMs: Date.now() - this.timerManager.startTime }))

      // 12. Report healthy status (clears any previous failed state)
      await updateDaemonHealth(this.projectDir, 'healthy', this.logger)
    } catch (err) {
      this.logger.fatal('Failed to start daemon', { error: err })
      await cleanup(this.projectDir)
      process.exit(1)
    }
  }

  /**
   * Shut down because this project has been hidden while the daemon was running.
   *
   * `sidekick project hide` stops the daemon of the path it hid, but daemons are
   * keyed per project root: a hidden repository can have a live daemon in each of
   * its linked worktrees, and the hidden path's stop call reaches none of them.
   * Each daemon therefore has to notice for itself — otherwise it keeps its
   * heartbeat, keeps re-registering the project for UI discovery, and keeps
   * calling an LLM in a repository the user opted out of, until its idle timeout.
   *
   * Ordinary graceful shutdown: the state this leaves behind is identical to an
   * idle timeout, so nothing downstream has to learn a new shape.
   */
  private async stopBecauseHidden(verdict: HiddenProjectVerdict): Promise<void> {
    this.logger.info('Stopping: this project is now hidden', {
      projectDir: this.projectDir,
      matchedPath: verdict.matchedPath,
      match: verdict.match,
    })
    await this.stop()
  }

  async stop(): Promise<void> {
    this.logger.info('Daemon stopping')

    // Close all per-session log handles
    setSessionLogWriter(null)
    await this.sessionLogWriter.closeAll()

    // Stop all periodic timers (idle, heartbeat, eviction, registry)
    this.timerManager.stopAll()

    // Stop config watcher
    this.configWatcher.stop()

    // Stop persona and caveman watchers
    this.personaWatcher.stop()
    this.cavemanWatcher.stop()

    try {
      await this.llmManager.shutdownAll()
    } catch (err) {
      this.logger.error('Failed to shutdown instrumented LLM providers', { error: err })
    }

    // Shutdown all session services via factory
    // Per docs/design/DAEMON.md §2.2: Shutdown sequence must stop TranscriptService
    try {
      const count = await this.serviceFactory.shutdownAllSessions()
      if (count > 0) {
        this.logger.info('Session services shutdown complete', { count })
      }
    } catch (err) {
      this.logger.error('Failed to shutdown session services', { error: err })
    }

    try {
      // Stop accepting new IPC
      await this.ipcServer.stop()
    } catch (err) {
      this.logger.error('Failed to stop IPC server', { error: err })
    }

    try {
      // Shutdown Task Engine - wait for running tasks to complete
      await this.taskEngine.shutdown(this.configService.core.daemon.shutdownTimeoutMs)
    } catch (err) {
      this.logger.error('Failed to shutdown task engine', { error: err })
    }

    // Cleanup files
    await cleanup(this.projectDir)

    this.logger.info('Daemon stopped')
    process.exit(0)
  }

  /**
   * Handle configuration file changes for hot-reload.
   * Per design/DAEMON.md §4.3: Reload config in-memory on change.
   */
  private handleConfigChange(event: ConfigChangeEvent): void {
    this.logger.info('Configuration change detected', {
      file: event.file,
      eventType: event.eventType,
      scope: event.scope,
    })

    // Reload configuration
    try {
      const oldConfig = this.configService.getAll()
      const newConfigService = createConfigService({
        projectRoot: this.projectDir,
        assets: this.assetResolver,
        logger: this.logger,
      })
      const newConfig = newConfigService.getAll()

      // Log all config value changes
      const changes = diffConfigs(oldConfig, newConfig)
      if (changes.length > 0) {
        this.logger.info('Configuration values changed', { changes })
      }

      // Apply critical config changes immediately (per DAEMON.md §4.4)
      if (newConfig.core.logging.level !== oldConfig.core.logging.level) {
        this.logManager.setLevel(newConfig.core.logging.level)
        this.logger.info('Log level updated', {
          oldLevel: oldConfig.core.logging.level,
          newLevel: newConfig.core.logging.level,
        })
      }

      // Detect persona injection config change before reassigning configService
      const oldInjection = getPersonaInjectionEnabled(this.configService)
      const newInjection = getPersonaInjectionEnabled(newConfigService)
      const oldCavemanDefault = getCavemanConfigDefault(this.configService)
      const newCavemanDefault = getCavemanConfigDefault(newConfigService)

      // Update stored config service
      this.configService = newConfigService

      this.llmManager.onConfigChange(this.configService)

      // Restage persona reminders for active sessions if injection setting changed
      if (oldInjection !== newInjection) {
        // logMetrics tracks sessions that have sent at least one hook event
        // since daemon startup. Sessions that haven't interacted yet will
        // pick up the new config on their next hook invocation.
        const activeSessionIds = this.logMetrics.getActiveSessionIds()
        this.logger.info('Persona injection config changed, restaging reminders', {
          oldValue: oldInjection,
          newValue: newInjection,
          activeSessions: activeSessionIds.length,
        })
        void restagePersonaRemindersForActiveSessions(this.getContextForTask.bind(this), activeSessionIds, this.logger)
      }

      // Restage persona reminders when the persistent caveman default changes so
      // the new directive (or its absence) is injected on the next prompt.
      if (oldCavemanDefault !== newCavemanDefault) {
        const activeSessionIds = this.logMetrics.getActiveSessionIds()
        this.logger.info('[caveman] Caveman config default changed, restaging reminders', {
          oldValue: oldCavemanDefault,
          newValue: newCavemanDefault,
          activeSessions: activeSessionIds.length,
        })
        void restagePersonaRemindersForActiveSessions(this.getContextForTask.bind(this), activeSessionIds, this.logger)
      }

      this.logger.info('Configuration reloaded successfully')
    } catch (err) {
      this.logger.error('Failed to reload configuration', {
        error: toErrorMessage(err),
      })
    }
  }

  /**
   * Handle session persona file changes.
   *
   * When CLI writes directly to session-persona.json (for sandbox compatibility),
   * this handler regenerates snarky and resume messages for the session.
   *
   * On 'unlink' (persona cleared), skips regeneration since there's no persona to voice.
   */
  private handlePersonaChange(event: PersonaChangeEvent): void {
    this.logger.info('[persona-lifecycle] PersonaWatcher: file change received by daemon handler', {
      sessionId: event.sessionId,
      eventType: event.eventType,
      timestamp: new Date().toISOString(),
    })

    // Invalidate cached persona state once, before both consumers read it
    const personaPath = this.stateService.sessionStatePath(event.sessionId, 'session-persona.json')
    this.stateService.invalidateCache(personaPath)

    // Stage/update persona reminders for injection (fire-and-forget)
    void this.stagePersonaRemindersOnChange(event)

    // Skip message regeneration if persona was cleared (unlink)
    if (event.eventType === 'unlink') {
      this.logger.debug('Persona cleared, skipping message regeneration', {
        sessionId: event.sessionId,
      })
      return
    }

    // Fire-and-forget regeneration (don't block the watcher callback)
    void this.regenerateMessagesForSession(event.sessionId)
  }

  /**
   * Handle caveman-mode.json file changes written directly by the CLI.
   *
   * Invalidates the daemon's cached state so the prose detector and staging
   * code read the fresh value from disk, then re-stages persona reminders so
   * the caveman directive takes effect on the next prompt.
   */
  private handleCavemanChange(event: CavemanChangeEvent): void {
    this.logger.info('[caveman] CavemanWatcher: file change received by daemon handler', {
      sessionId: event.sessionId,
      eventType: event.eventType,
    })

    // Invalidate cached caveman state so subsequent reads go to disk
    const cavemanPath = this.stateService.sessionStatePath(event.sessionId, 'caveman-mode.json')
    this.stateService.invalidateCache(cavemanPath)

    // Re-stage persona reminders so the caveman directive is injected next turn
    void this.stageCavemanRemindersOnChange(event.sessionId)
  }

  private async stageCavemanRemindersOnChange(sessionId: string): Promise<void> {
    try {
      const ctx = await this.getContextForTask(sessionId)
      await stagePersonaRemindersForSession(ctx, sessionId)
    } catch (err) {
      this.logger.error('[caveman] Failed to stage reminders after caveman change', {
        sessionId,
        error: toErrorMessage(err),
      })
    }
  }

  /**
   * Stage or remove persona reminders when persona changes mid-session.
   * On set/change: updates persistent reminder and stages one-shot "persona-changed".
   * On clear (unlink): removes any existing persona reminders.
   */
  private async stagePersonaRemindersOnChange(event: PersonaChangeEvent): Promise<void> {
    try {
      const ctx = await this.getContextForTask(event.sessionId)
      await stagePersonaRemindersForSession(ctx, event.sessionId, {
        includeChangedReminder: event.eventType !== 'unlink',
      })
    } catch (err) {
      this.logger.error('Failed to stage persona reminders on change', {
        sessionId: event.sessionId,
        error: toErrorMessage(err),
      })
    }
  }

  /**
   * Regenerate snarky and resume messages for a session after persona change.
   *
   * This is called asynchronously after the persona file changes.
   * Uses the same infrastructure as the IPC handlers for message generation.
   */
  private async regenerateMessagesForSession(sessionId: string): Promise<void> {
    // Snarky/resume regeneration is an expensive LLM op no human reads in a
    // non-interactive (claude -p) session — skip it, mirroring the performAnalysis gate.
    if (this.sessionTypes.get(sessionId) === 'non-interactive') {
      this.logger.debug('Non-interactive session; skipping message regeneration', { sessionId })
      return
    }
    this.logger.info('Regenerating messages after persona change', { sessionId })

    try {
      // Retire the outgoing persona's artifacts FIRST: stage the placeholder
      // snarky message and delete the stale resume message.
      //
      // This runs before the gate and before anything that can throw, and both
      // orderings are load-bearing:
      //
      //  - Before the gate, because the gate's remit is LLM SPEND. These are two
      //    local file writes. Suppressing them leaves the previous persona's
      //    snark and resume text on disk indefinitely, which the web UI State
      //    tab and timeline — precisely the consumers who have no statusline —
      //    then render forever.
      //  - Before `getContextForTask`, because that constructs an LLM provider
      //    and rejects on a missing or invalid API key. Building the gate's
      //    context first sent that rejection to the catch below with the old
      //    persona's artifacts still on disk, and a persona change is a
      //    one-shot event that is never retried.
      await stagePersonaTransition(this.stateService, sessionId)

      // Same one-shot argument applies to the cached availability verdict: a
      // user who configures a statusline and changes persona inside the probe's
      // TTL would otherwise be judged on the pre-change reading and never
      // reconsidered. Cost is one settings re-read per persona change, not per
      // render.
      this.statuslineAvailability.invalidate()

      // Build the task context ONCE. It constructs an instrumented provider, a
      // profile factory, a staging-service lookup and the runtime paths, so the
      // gate and generation share it rather than each paying for their own.
      const ctx = await this.getContextForTask(sessionId)

      // Statusline availability gate. Unlike performAnalysis this path
      // generates snarky + resume only, so both skips are reported. The gate
      // fails open — any detection error still regenerates.
      const gate = await evaluateStatuslineGate(ctx)
      if (gate.skip) {
        logEvent(this.logger, SessionSummaryEvents.snarkyMessageSkipped({ sessionId }, gate.reason))
        logEvent(this.logger, LogEvents.resumeSkipped({ sessionId }, {}, gate.reason))
        this.logger.debug('No statusline configured; skipping message regeneration', {
          sessionId,
          ...gate.detail,
        })
        return
      }

      // Prepare transcript service for the session
      const transcriptPath = reconstructTranscriptPath(this.projectDir, sessionId)
      const transcriptService = await this.serviceFactory.prepareTranscriptService(sessionId, transcriptPath)
      await transcriptService.start()
      await transcriptService.catchUp()

      const ctxWithTranscript = { ...ctx, transcript: transcriptService }

      // Regenerate both message types in parallel
      const [snarkyResult, resumeResult] = await Promise.all([
        generateSnarkyMessageOnDemand(ctxWithTranscript, sessionId),
        generateResumeMessageOnDemand(ctxWithTranscript, sessionId),
      ])

      this.logger.info('Messages regenerated after persona change', {
        sessionId,
        snarky: snarkyResult.success ? 'success' : snarkyResult.error,
        resume: resumeResult.success ? 'success' : resumeResult.error,
      })
    } catch (err) {
      this.logger.error('Failed to regenerate messages after persona change', {
        sessionId,
        error: toErrorMessage(err),
      })
    }
  }

  private async handleIpcRequest(method: string, params: unknown): Promise<unknown> {
    // Reset idle timer on any activity
    this.timerManager.lastActivityTime = Date.now()

    this.logger.debug('IPC Request', { method })

    const p = params as Record<string, unknown> | undefined

    // Verify token for all requests except handshake (which validates it inside)
    if (method !== 'handshake') {
      const token = p?.token
      if (!token || token !== this.token) {
        this.logger.warn('Unauthorized IPC request', { method })
        throw new Error('Unauthorized')
      }
    }

    switch (method) {
      case 'handshake':
        return this.handleHandshake(p)
      case 'shutdown':
        // Return ack immediately, then self-terminate after response is sent
        // This prevents deadlock where client waits for response while server.close() waits for client
        setImmediate(() => void this.stop())
        return { status: 'stopping' }
      case 'task.enqueue':
        return this.taskEngine.enqueue(
          p?.type as string,
          p?.payload as Record<string, unknown>,
          p?.priority as number | undefined
        )
      case 'ping':
        return 'pong'
      case 'hook.invoke':
        return this.handleHookInvoke(p)
      case 'reminder.consumed':
        return this.handleReminderConsumedIPC(p)
      case 'completion.classify':
        return this.handleCompletionClassify(p)
      case 'vc-unverified.set':
        return this.handleVCUnverifiedSetIPC(p)
      case 'vc-unverified.clear':
        return this.handleVCUnverifiedClearIPC(p)
      case 'persona.set':
        return this.handlePersonaSetIPC(p)
      case 'snarky.generate':
        return this.handleSnarkyGenerateIPC(p)
      case 'resume.generate':
        return this.handleResumeGenerateIPC(p)
      default:
        throw new Error(`Method not found: ${method}`)
    }
  }

  private handleHandshake(params: Record<string, unknown> | undefined): { version: string; status: string } {
    if (params?.token !== this.token) {
      throw new Error('Invalid token')
    }
    return { version: VERSION, status: 'ok' }
  }

  /**
   * Handle hook event invocation from CLI.
   * Dispatches the event to registered handlers and returns aggregated response.
   *
   * @see docs/design/DAEMON.md §4.2 Handler System
   */
  private async handleHookInvoke(params: Record<string, unknown> | undefined): Promise<unknown> {
    const hook = params?.hook as HookName | undefined
    const event = params?.event as HookEvent | undefined

    if (!hook || !event) {
      throw new Error('hook.invoke requires hook and event parameters')
    }

    const { sessionId, correlationId } = event.context ?? {}

    // Track the parent session's invocation type. Subagent hooks ('agent') share
    // the parent sessionId, so nextStoredSessionType ignores them — only
    // interactive/non-interactive parent hooks define the session's type.
    if (sessionId) {
      const next = nextStoredSessionType(this.sessionTypes.get(sessionId), event.context?.sessionType)
      if (next !== undefined) this.sessionTypes.set(sessionId, next)
    }

    // Create request-scoped logger with session and correlation context
    // This logger is passed through the call chain for full request tracing
    const requestLogger = this.logger.child({
      context: { sessionId, correlationId },
    })

    requestLogger.debug('Hook invocation received', { hook, sessionId })

    // Log EventReceived event
    if (sessionId) {
      logEvent(requestLogger, LogEvents.eventReceived({ sessionId, correlationId, hook }, { eventKind: 'hook', hook }))
    }

    // Build context and start transcript service for non-SessionEnd hooks
    // Note: resolveTranscriptPath does NOT create the service - setContextForHook does,
    // AFTER setting initial context with config (to avoid race condition)
    if (sessionId && hook !== 'SessionEnd') {
      const payload = event.payload as { transcriptPath?: string } | undefined
      const transcriptPath = resolveTranscriptPath(this.projectDir, sessionId, payload?.transcriptPath, this.logger)
      await this.setContextForHook(sessionId, transcriptPath, { logger: requestLogger })
    }

    // Handle SessionStart: clear staging on startup/clear
    if (hook === 'SessionStart') {
      await this.handleSessionStart(event, { logger: requestLogger })
    }

    // Handle SessionEnd: shutdown session services
    if (hook === 'SessionEnd') {
      await this.handleSessionEnd(event, { logger: requestLogger })
    }

    // Handle UserPromptSubmit: clear staged reminders and P&R baseline
    if (hook === 'UserPromptSubmit') {
      await this.handleUserPromptSubmitCleanup(event, { logger: requestLogger })
    }

    // Handle PostCompact: signal compaction to transcript metrics
    if (hook === 'PostCompact') {
      await this.handlePostCompact(event, { logger: requestLogger })
    }

    // Ensure log counters exist for this session (daemon may have restarted)
    if (sessionId && !this.logMetrics.hasSession(sessionId)) {
      await this.logMetrics.initSessionCounters(sessionId, false)
      requestLogger.debug('Log counters initialized from file for hook', { hook })
    }

    // Dispatch to registered handlers
    return this.handlerRegistry.invokeHook(hook, event, { logger: requestLogger })
  }

  /**
   * Handle PostCompact: signal compaction to the session's TranscriptService.
   *
   * PostCompact does not re-inject session context: Claude Code's PostCompact hook-output
   * schema has no additionalContext variant, so any snapshot would be rejected. Persona and
   * user-profile context are re-established after compaction via the SessionStart:compact
   * staging path instead.
   */
  private async handlePostCompact(event: HookEvent, options?: { logger?: Logger }): Promise<void> {
    const log = options?.logger ?? this.logger
    const sessionId = event.context?.sessionId
    if (!sessionId) {
      log.warn('PostCompact event missing sessionId')
      return
    }

    // Signal compaction to transcript metrics (deduplicated with the transcript
    // compact_boundary fallback).
    const transcriptService = this.serviceFactory.getTranscriptService(sessionId)
    if (transcriptService) {
      await transcriptService.signalCompaction()
      log.info('PostCompact: compaction signaled to transcript service', { sessionId })
    } else {
      log.warn('PostCompact: no transcript service for session', { sessionId })
    }
  }

  /**
   * Handle SessionStart-specific logic: clear staging on startup/clear.
   *
   * Per docs/design/FEATURE-REMINDERS.md §4.1: Clear staging on startup/clear.
   */
  private async handleSessionStart(event: HookEvent, options?: { logger?: Logger }): Promise<void> {
    const log = options?.logger ?? this.logger
    const payload = event.payload as { startType?: string }
    const sessionId = event.context?.sessionId

    if (!sessionId) {
      log.warn('SessionStart event missing sessionId')
      return
    }

    // Clean staging on startup or clear
    const startType = payload.startType
    if (startType === 'startup' || startType === 'clear') {
      const stagingService = this.serviceFactory.getStagingService(sessionId)
      await stagingService.clearStaging(undefined, { logger: log })

      // Log RemindersCleared event
      const correlationId = event.context?.correlationId
      const clearEvent = ReminderEvents.remindersCleared(
        { sessionId, correlationId },
        { clearedCount: 0 }, // Count not tracked - acceptable for startup cleanup
        'session_start'
      )
      logEvent(log, clearEvent)

      // Initialize log counters for new/cleared session
      // For startup: load existing counts (daemon might have restarted mid-session)
      // For clear: reset to 0 (user wants a fresh start)
      await this.logMetrics.initSessionCounters(sessionId, startType === 'clear')
      log.debug('Log counters initialized for session start', { startType })

      log.info('Staging cleared on session start', { startType })
    } else {
      // For resume, load existing counts if not already tracking this session
      if (!this.logMetrics.hasSession(sessionId)) {
        await this.logMetrics.initSessionCounters(sessionId, false)
        log.debug('Log counters loaded from file for resumed session')
      }
    }
  }

  /**
   * Shutdown session services on SessionEnd.
   * Uses ServiceFactory for proper cleanup.
   * Per docs/design/DAEMON.md §4.7.
   */
  private async handleSessionEnd(event: HookEvent, options?: { logger?: Logger }): Promise<void> {
    const log = options?.logger ?? this.logger
    const sessionId = event.context?.sessionId
    if (sessionId) {
      // Release the tracked session type (set lazily again if the session restarts).
      this.sessionTypes.delete(sessionId)
      // Capture persona for clear handoff before shutting down services
      const payload = event.payload as { endReason?: string }
      log.info('[persona-lifecycle] ClearHandoff: handleSessionEnd entered', {
        sessionId,
        endReason: payload.endReason,
      })
      if (payload.endReason === 'clear') {
        try {
          const summaryState = createSessionSummaryState(this.stateService)
          // Invalidate cache before reading to ensure fresh disk read
          const personaPath = this.stateService.sessionStatePath(sessionId, 'session-persona.json')
          this.stateService.invalidateCache(personaPath)
          log.info('[persona-lifecycle] ClearHandoff: invalidated StateService cache before persona read', {
            sessionId,
            personaPath,
          })
          const result = await summaryState.sessionPersona.read(sessionId)
          log.info('[persona-lifecycle] ClearHandoff: read persona from disk', {
            sessionId,
            personaId: result.data?.persona_id ?? null,
          })
          if (result.data?.persona_id) {
            log.info('[persona-lifecycle] ClearHandoff: caching persona for clear handoff', {
              sessionId,
              personaId: result.data.persona_id,
            })
            this.cachePersonaForClear(result.data.persona_id)
          }
        } catch (err) {
          log.warn('Failed to cache persona for clear handoff', {
            error: toErrorMessage(err),
          })
        }
      } else {
        log.info('[persona-lifecycle] ClearHandoff: SessionEnd reason is not clear, skipping persona cache', {
          sessionId,
          endReason: payload.endReason,
        })
      }

      await this.llmManager.shutdownSessionProvider(sessionId, log)

      // Clean up log counters for this session
      this.logMetrics.deleteSessionCounters(sessionId)

      await this.serviceFactory.shutdownSession(sessionId)

      // Close per-session log handles
      await this.sessionLogWriter.closeSession(sessionId)

      log.info('Session ended')
    }
  }

  /**
   * Handle reminder.consumed IPC from CLI.
   * Delegates to feature-reminders handler.
   */
  private async handleReminderConsumedIPC(params: Record<string, unknown> | undefined): Promise<void> {
    const sessionId = params?.sessionId as string | undefined
    const reminderName = params?.reminderName as string | undefined
    const metrics = params?.metrics as { turnCount: number; toolsThisTurn: number; toolCount?: number } | undefined

    if (!sessionId || !reminderName || !metrics) {
      throw new Error('reminder.consumed requires sessionId, reminderName, and metrics')
    }

    // Delegate to orchestrator for cross-reminder coordination
    await this.orchestrator.onReminderConsumed({ name: reminderName, hook: 'Stop' }, sessionId, {
      turnCount: metrics.turnCount,
      toolsThisTurn: metrics.toolsThisTurn,
      toolCount: metrics.toolCount ?? 0,
    })
  }

  /**
   * Handle vc-unverified.set IPC from CLI.
   * Delegates to feature-reminders handler.
   */
  private async handleVCUnverifiedSetIPC(params: Record<string, unknown> | undefined): Promise<void> {
    const sessionId = params?.sessionId as string | undefined
    const classification = params?.classification as { category: string; confidence: number } | undefined
    const metrics = params?.metrics as { turnCount: number; toolsThisTurn: number; toolCount: number } | undefined

    if (!sessionId || !classification || !metrics) {
      throw new Error('vc-unverified.set requires sessionId, classification, and metrics')
    }

    await handleVCUnverifiedSet(
      { sessionId, classification, metrics },
      { stateService: this.stateService, logger: this.logger }
    )
  }

  /**
   * Handle vc-unverified.clear IPC from CLI.
   * Delegates to feature-reminders handler.
   */
  private async handleVCUnverifiedClearIPC(params: Record<string, unknown> | undefined): Promise<void> {
    const sessionId = params?.sessionId as string | undefined

    if (!sessionId) {
      throw new Error('vc-unverified.clear requires sessionId')
    }

    await handleVCUnverifiedClear({ sessionId }, { stateService: this.stateService, logger: this.logger })
  }

  /**
   * Handle persona.set IPC from CLI.
   * Sets/overrides the persona for a session.
   */
  private async handlePersonaSetIPC(
    params: Record<string, unknown> | undefined
  ): Promise<{ success: boolean; previousPersonaId?: string; error?: string }> {
    const sessionId = params?.sessionId as string | undefined
    const personaId = params?.personaId as string | undefined

    if (!sessionId || !personaId) {
      throw new Error('persona.set requires sessionId and personaId')
    }

    this.logger.info('Setting session persona', { sessionId, personaId })

    const ctx = await this.getContextForTask(sessionId)
    return setSessionPersona(ctx, sessionId, personaId)
  }

  /**
   * Handle snarky.generate IPC from CLI.
   * Generates a snarky message on-demand for testing.
   */
  private async handleSnarkyGenerateIPC(
    params: Record<string, unknown> | undefined
  ): Promise<{ success: boolean; error?: string }> {
    const sessionId = params?.sessionId as string | undefined
    const transcriptPath = params?.transcriptPath as string | undefined

    if (!sessionId) {
      throw new Error('snarky.generate requires sessionId')
    }

    this.logger.info('On-demand snarky message generation requested', { sessionId })

    // Ensure transcript service is available
    const resolvedTranscriptPath = transcriptPath ?? reconstructTranscriptPath(this.projectDir, sessionId)
    const transcriptService = await this.serviceFactory.prepareTranscriptService(sessionId, resolvedTranscriptPath)
    await transcriptService.start()
    await transcriptService.catchUp()

    const ctx = await this.getContextForTask(sessionId)
    const ctxWithTranscript = { ...ctx, transcript: transcriptService }

    return generateSnarkyMessageOnDemand(ctxWithTranscript, sessionId)
  }

  /**
   * Handle resume.generate IPC from CLI.
   * Generates a resume message on-demand for testing.
   */
  private async handleResumeGenerateIPC(
    params: Record<string, unknown> | undefined
  ): Promise<{ success: boolean; error?: string }> {
    const sessionId = params?.sessionId as string | undefined
    const transcriptPath = params?.transcriptPath as string | undefined

    if (!sessionId) {
      throw new Error('resume.generate requires sessionId')
    }

    this.logger.info('On-demand resume message generation requested', { sessionId })

    // Ensure transcript service is available
    const resolvedTranscriptPath = transcriptPath ?? reconstructTranscriptPath(this.projectDir, sessionId)
    const transcriptService = await this.serviceFactory.prepareTranscriptService(sessionId, resolvedTranscriptPath)
    await transcriptService.start()
    await transcriptService.catchUp()

    const ctx = await this.getContextForTask(sessionId)
    const ctxWithTranscript = { ...ctx, transcript: transcriptService }

    return generateResumeMessageOnDemand(ctxWithTranscript, sessionId)
  }

  /**
   * Handle completion.classify IPC from CLI.
   * Classifies the assistant's stopping intent using LLM.
   */
  private async handleCompletionClassify(
    params: Record<string, unknown> | undefined
  ): Promise<{ category: string; confidence: number; shouldBlock: boolean; userMessage?: string; reasoning?: string }> {
    const sessionId = params?.sessionId as string | undefined
    const transcriptPath = params?.transcriptPath as string | undefined

    if (!sessionId) {
      throw new Error('completion.classify requires sessionId')
    }

    this.logger.info('Completion classification requested', { sessionId })

    const resolvedTranscriptPath = transcriptPath ?? reconstructTranscriptPath(this.projectDir, sessionId)
    this.logger.debug('Resolved transcript path for classification', { transcriptPath: resolvedTranscriptPath })
    const paths = this.buildRuntimePaths()

    const sessionDir = this.stateService.sessionRootDir(sessionId)
    const instrumentedProfileFactory = this.llmManager.createInstrumentedProfileFactory(sessionId, sessionDir)

    const stagingService = this.serviceFactory.getStagingService(sessionId)
    const transcriptService = await this.serviceFactory.prepareTranscriptService(sessionId, resolvedTranscriptPath)
    await transcriptService.start()
    await transcriptService.catchUp()

    const featureConfig = this.configService.getFeature<{ settings?: { completion_detection?: unknown } }>('reminders')
    const settings = featureConfig.settings?.completion_detection as
      | import('@sidekick/feature-reminders').CompletionDetectionSettings
      | undefined

    const ctx: DaemonContext = {
      role: 'daemon',
      config: {
        core: {
          logging: {
            level: this.configService.core.logging.level,
            components: this.configService.core.logging.components,
          },
          development: { enabled: this.configService.core.development.enabled },
        },
        llm: {
          defaultProfile: this.configService.llm.defaultProfile,
          defaultFallbackProfileId: this.configService.llm.defaultFallbackProfileId,
          profiles: this.configService.llm.profiles,
          fallbackProfiles: this.configService.llm.fallbackProfiles,
        },
        getAll: () => this.configService.getAll(),
        getFeature: <T = Record<string, unknown>>(name: string) => this.configService.getFeature<T>(name),
      },
      logger: this.logger,
      assets: this.assetResolver,
      paths,
      handlers: this.handlerRegistry,
      llm: this.llmManager.getBaseProvider(),
      profileFactory: instrumentedProfileFactory,
      staging: stagingService,
      transcript: transcriptService,
      stateService: this.stateService,
      orchestrator: this.orchestrator,
    }

    const result = await classifyCompletion({ ctx, settings })

    this.logger.info('Completion classification complete', {
      sessionId,
      category: result.classification.category,
      shouldBlock: result.shouldBlock,
    })
    this.logger.debug('Completion classification details', {
      confidence: result.classification.confidence,
      reasoning: result.classification.reasoning?.slice(0, 1000),
      userMessage: result.userMessage,
    })

    return {
      category: result.classification.category,
      confidence: result.classification.confidence,
      shouldBlock: result.shouldBlock,
      userMessage: result.userMessage,
      reasoning: result.classification.reasoning,
    }
  }

  /**
   * Get DaemonContext for task execution.
   *
   * Used by TaskEngine to provide context to task handlers.
   * If sessionId is provided, uses session-specific instrumented provider.
   * If no sessionId, uses base provider (for global tasks like cleanup).
   *
   * @param sessionId - Optional session ID for session-specific context
   */
  private async getContextForTask(sessionId?: string): Promise<DaemonContext> {
    // Build runtime paths
    const paths = this.buildRuntimePaths()

    let llmProvider: LLMProvider = this.llmManager.getBaseProvider()
    let profileFactory: ProfileProviderFactoryInterface = this.llmManager.getProfileFactory()
    if (sessionId) {
      const sessionDir = this.stateService.sessionRootDir(sessionId)
      llmProvider = await this.llmManager.getOrCreateInstrumentedProvider(sessionId, sessionDir)
      profileFactory = this.llmManager.createInstrumentedProfileFactory(sessionId, sessionDir)
    }

    // Get staging service if sessionId provided, otherwise use a no-op stub
    const stagingService: StagingService = sessionId
      ? this.serviceFactory.getStagingService(sessionId)
      : {
          stageReminder: async () => {},
          readReminder: () => Promise.resolve(null),
          clearStaging: async () => {},
          listReminders: () => Promise.resolve([]),
          deleteReminder: () => Promise.resolve(false),
          listConsumedReminders: () => Promise.resolve([]),
          getLastConsumed: () => Promise.resolve(null),
        }

    // For tasks, we don't always have a transcript service - use a stub
    const defaultMetrics: TranscriptMetrics = {
      turnCount: 0,
      toolCount: 0,
      toolsThisTurn: 0,
      messageCount: 0,
      tokenUsage: {
        inputTokens: 0,
        outputTokens: 0,
        totalTokens: 0,
        cacheCreationInputTokens: 0,
        cacheReadInputTokens: 0,
        cacheTiers: {
          ephemeral5mInputTokens: 0,
          ephemeral1hInputTokens: 0,
        },
        serviceTierCounts: {},
        byModel: {},
      },
      currentContextTokens: 0,
      isPostCompactIndeterminate: false,
      toolsPerTurn: 0,
      lastProcessedLine: 0,
      lastUpdatedAt: 0,
    }
    const transcriptService: TranscriptService = {
      prepare: async () => {},
      start: async () => {},
      catchUp: async () => {},
      shutdown: async () => {},
      getTranscript: () => ({
        entries: [],
        metadata: { sessionId: '', transcriptPath: '', lineCount: 0, lastModified: 0 },
        toString: () => '',
      }),
      getExcerpt: () => ({ content: '', lineCount: 0, startLine: 0, endLine: 0, bookmarkApplied: false }),
      getRecentEntries: () => [],
      getRecentTextEntries: () => [],
      getMetrics: () => defaultMetrics,
      getMetric: <K extends keyof TranscriptMetrics>(key: K) => defaultMetrics[key],
      onMetricsChange: () => () => {},
      onThreshold: () => () => {},
      signalCompaction: async () => {},
      capturePreCompactState: async () => {},
      getCompactionHistory: () => [],
    }

    return {
      role: 'daemon',
      config: {
        core: {
          logging: {
            level: this.configService.core.logging.level,
            components: this.configService.core.logging.components,
          },
          development: { enabled: this.configService.core.development.enabled },
        },
        llm: {
          defaultProfile: this.configService.llm.defaultProfile,
          defaultFallbackProfileId: this.configService.llm.defaultFallbackProfileId,
          profiles: this.configService.llm.profiles,
          fallbackProfiles: this.configService.llm.fallbackProfiles,
        },
        getAll: () => this.configService.getAll(),
        getFeature: <T = Record<string, unknown>>(name: string) => {
          return this.configService.getFeature<T>(name)
        },
      },
      logger: this.logger,
      assets: this.assetResolver,
      paths,
      handlers: this.handlerRegistry,
      llm: llmProvider,
      profileFactory,
      staging: stagingService,
      transcript: transcriptService,
      stateService: this.stateService,
      orchestrator: this.orchestrator,
      statuslineAvailability: this.statuslineAvailability,
    }
  }

  /**
   * Build and set DaemonContext for the current hook invocation.
   * Called per-request to ensure handlers receive correct session-scoped services.
   *
   * Uses the prepare/start pattern to avoid race condition:
   * 1. Prepare transcript service (no events yet)
   * 2. Wire up full context with all services
   * 3. Start transcript service (events fire with full context available)
   *
   * @param sessionId - Session ID from event context
   * @param transcriptPath - Transcript path for this session
   */
  private async setContextForHook(
    sessionId: string,
    transcriptPath: string,
    options?: { logger?: Logger }
  ): Promise<void> {
    const log = options?.logger ?? this.logger

    if (!(this.handlerRegistry instanceof HandlerRegistryImpl)) {
      return
    }

    // Build runtime paths
    const paths = this.buildRuntimePaths()

    const sessionDir = this.stateService.sessionRootDir(sessionId)
    const instrumentedProvider = await this.llmManager.getOrCreateInstrumentedProvider(sessionId, sessionDir, log)
    const instrumentedProfileFactory = this.llmManager.createInstrumentedProfileFactory(sessionId, sessionDir)

    // Get staging service (doesn't trigger transcript events)
    const stagingService = this.serviceFactory.getStagingService(sessionId)

    // STEP 1: Prepare transcript service WITHOUT starting (no events yet)
    const transcriptService = await this.serviceFactory.prepareTranscriptService(sessionId, transcriptPath)

    // STEP 2: Wire up full context with all services
    // Handlers will receive this context when events fire
    // Note: We pass the request-scoped logger so handlers can log with correlationId
    const daemonContext: DaemonContext = {
      role: 'daemon',
      config: {
        core: {
          logging: {
            level: this.configService.core.logging.level,
            components: this.configService.core.logging.components,
          },
          development: { enabled: this.configService.core.development.enabled },
        },
        llm: {
          defaultProfile: this.configService.llm.defaultProfile,
          defaultFallbackProfileId: this.configService.llm.defaultFallbackProfileId,
          profiles: this.configService.llm.profiles,
          fallbackProfiles: this.configService.llm.fallbackProfiles,
        },
        getAll: () => this.configService.getAll(),
        getFeature: <T = Record<string, unknown>>(name: string) => this.configService.getFeature<T>(name),
      },
      logger: log,
      assets: this.assetResolver,
      paths,
      handlers: this.handlerRegistry,
      llm: instrumentedProvider,
      profileFactory: instrumentedProfileFactory,
      staging: stagingService,
      transcript: transcriptService,
      stateService: this.stateService,
      orchestrator: this.orchestrator,
      personaClearCache: {
        consume: () => this.consumeCachedPersona(),
      },
      sessionType: this.sessionTypes.get(sessionId) ?? 'interactive',
      statuslineAvailability: this.statuslineAvailability,
    }

    // Update handler registry with session info and providers
    this.handlerRegistry.updateSession({ sessionId, transcriptPath })
    this.handlerRegistry.setStagingProvider(() => stagingService)
    this.handlerRegistry.setMetricsProvider(() => transcriptService.getMetrics())

    // Set context BEFORE starting transcript service
    this.handlerRegistry.setContext(daemonContext as unknown as Record<string, unknown>)

    // STEP 3: Start transcript service - NOW events can fire with full context
    await transcriptService.start()

    // STEP 4: Force-read any transcript data the file watcher hasn't consumed yet
    await transcriptService.catchUp()

    log.debug('DaemonContext set for handler invocation')
  }

  /**
   * Handle UserPromptSubmit cleanup: clear staged reminders and P&R baseline.
   *
   * User submitting a new prompt resets the context:
   * - Stale reminders should not fire
   * - P&R baseline resets for new turn threshold
   */
  private async handleUserPromptSubmitCleanup(event: HookEvent, options?: { logger?: Logger }): Promise<void> {
    const log = options?.logger ?? this.logger
    const sessionId = event.context?.sessionId

    if (!sessionId) {
      log.warn('UserPromptSubmit event missing sessionId')
      return
    }

    // Clear any pending reminders staged for tool-use and stop hooks
    // User submitting a prompt resets the context - stale reminders should not fire
    const stagingService = this.serviceFactory.getStagingService(sessionId)
    const hooksToClear: Array<'PreToolUse' | 'PostToolUse' | 'Stop'> = ['PreToolUse', 'PostToolUse', 'Stop']
    for (const hook of hooksToClear) {
      await stagingService.clearStaging(hook, { logger: log })
    }
    log.debug('Cleared staged reminders on UserPromptSubmit', { hooks: hooksToClear })

    // Delegate P&R baseline cleanup to orchestrator (centralizes coordination logic)
    await this.orchestrator.onUserPromptSubmit(sessionId)
  }

  /** Build the cleanup payload from config and enqueue a cleanup task. */
  private enqueueCleanup(reason: CleanupReason): Promise<void> {
    const cleanup = this.configService.core.daemon.cleanup
    const payload = {
      maxAgeMs: cleanup.sessionMaxAgeDays * 24 * 60 * 60 * 1000,
      logMaxAgeMs: cleanup.logMaxAgeDays * 24 * 60 * 60 * 1000,
      dryRun: false,
    }
    this.taskEngine.enqueue(TaskTypes.CLEANUP, payload)
    this.logger.info('Cleanup task enqueued', { reason })
    logEvent(this.logger, LogEvents.cleanupTaskEnqueued({ reason }))
    return Promise.resolve()
  }

  // ── Delegation shims — existing tests type-cast to call these ─────────

  private startEvictionTimer(): void {
    this.timerManager.startEvictionTimer()
  }

  private stopEvictionTimer(): void {
    this.timerManager.stopEvictionTimer()
  }

  // Field shims: eviction-timer.test.ts and daemon-heartbeat.test.ts read these via type-cast
  private get evictionTimer(): ReturnType<typeof setInterval> | null {
    // eslint-disable-next-line @typescript-eslint/no-unsafe-return, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-explicit-any
    return (this.timerManager as any).evictionTimer
  }

  private get startTime(): number {
    return this.timerManager.startTime
  }

  private set startTime(v: number) {
    // eslint-disable-next-line @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-explicit-any
    ;(this.timerManager as any).startTime = v
  }

  // Log-metrics delegation shims — daemon-heartbeat.test.ts type-casts to access these
  private get logCounters(): Map<string, { warnings: number; errors: number }> {
    return this.logMetrics.logCounters
  }

  private get globalLogCounters(): { warnings: number; errors: number } {
    return this.logMetrics.globalLogCounters
  }

  private writeHeartbeat(): Promise<void> {
    return this.logMetrics.writeHeartbeat()
  }

  private loadExistingLogCounts(sessionId: string): Promise<{ warnings: number; errors: number }> {
    return this.logMetrics.loadExistingLogCounts(sessionId)
  }

  /**
   * Register staging handlers for the Reminders feature.
   *
   * Staging handlers listen for SessionStart and transcript events,
   * then stage reminders for CLI consumption. They require DaemonContext
   * at invocation time (not registration time), which is set in handleSessionStart.
   *
   * @see docs/design/FEATURE-REMINDERS.md §3.1 Staging Handlers
   */
  private registerStagingHandlers(): void {
    // Build RuntimePaths for the context
    const paths = this.buildRuntimePaths()

    // Create a registration context with role='daemon' for type guards.
    // Services (staging, transcript, llm) aren't available yet - they're created
    // per-session in handleSessionStart. The handlers access them via the
    // HandlerContext passed at invocation time.
    const registrationContext: DaemonContext = {
      role: 'daemon',
      config: {
        core: {
          logging: {
            level: this.configService.core.logging.level,
            components: this.configService.core.logging.components,
          },
          development: { enabled: this.configService.core.development.enabled },
        },
        llm: {
          defaultProfile: this.configService.llm.defaultProfile,
          defaultFallbackProfileId: this.configService.llm.defaultFallbackProfileId,
          profiles: this.configService.llm.profiles,
          fallbackProfiles: this.configService.llm.fallbackProfiles,
        },
        getAll: () => this.configService.getAll(),
        getFeature: <T = Record<string, unknown>>(name: string) => this.configService.getFeature<T>(name),
      },
      logger: this.logger,
      assets: this.assetResolver,
      paths,
      handlers: this.handlerRegistry,
      // Placeholder services - will be replaced via setContext() in handleSessionStart
      llm: null as unknown as LLMProvider,
      profileFactory: this.llmManager.getProfileFactory(),
      staging: null as unknown as StagingService,
      transcript: null as unknown as TranscriptService,
      stateService: this.stateService,
      orchestrator: this.orchestrator,
    }

    // Register handlers - they'll receive full context at invocation time
    registerStagingHandlers(registrationContext)
    registerSessionSummaryHandlers(registrationContext)
    this.contextMetricsService.registerHandlers(this.handlerRegistry)

    this.logger.debug('Feature handlers registered (Reminders, Session Summary, Context Metrics)')
  }
}

// Re-export DaemonStatus from @sidekick/types for backward compatibility with tests
export type { DaemonStatus } from '@sidekick/types'
