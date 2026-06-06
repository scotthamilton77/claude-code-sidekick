/**
 * Cleanup Task Handler
 *
 * Prunes old session data based on configured max age.
 *
 * @see docs/design/DAEMON.md §4.3
 */

import { CleanupPayloadSchema, LogEvents, Logger, logEvent, toErrorMessage } from '@sidekick/core'
import type { MinimalStateService, TaskContext } from '@sidekick/types'
import fs from 'fs/promises'
import path from 'path'
import type { TaskHandler } from '../task-engine.js'
import { TaskRegistry } from '../task-registry.js'

/** Default max age for session cleanup: 7 days */
const DEFAULT_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000

/** Default max age for log file cleanup: 30 days */
const DEFAULT_LOG_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000

export interface CleanupHandlerDeps {
  taskRegistry: TaskRegistry
  stateService: MinimalStateService
  projectDir: string
  logger: Logger
}

export function createCleanupHandler(deps: CleanupHandlerDeps): TaskHandler {
  return async (payload, ctx: TaskContext) => {
    // Validate payload
    const result = CleanupPayloadSchema.safeParse(payload)
    if (!result.success) {
      ctx.logger.error('Invalid payload', { errors: result.error.issues })
      throw new Error('Invalid task payload')
    }
    const p = result.data

    const maxAgeMs = p.maxAgeMs ?? DEFAULT_MAX_AGE_MS
    const dryRun = p.dryRun ?? false

    ctx.logger.info('Cleanup task started', { maxAgeMs, dryRun })

    // Track task start
    await deps.taskRegistry.markTaskStarted(ctx.taskId)

    if (ctx.signal.aborted) {
      ctx.logger.info('Cleanup task cancelled')
      return
    }

    const sessionsDir = deps.stateService.sessionsDir()
    const now = Date.now()
    let cleaned = 0
    let skipped = 0

    // Log file pruning phase — runs after the session phase on both the normal
    // and session-ENOENT completion paths (but NOT when the session loop is
    // aborted mid-run); a missing logs directory is non-fatal. The active
    // daemon log is protected by the age check: this task logs "Cleanup task
    // started" to it immediately above, so its mtime is ~now and never crosses
    // the retention threshold.
    const pruneLogs = async (): Promise<void> => {
      const logMaxAgeMs = p.logMaxAgeMs ?? DEFAULT_LOG_MAX_AGE_MS
      const logsDir = deps.stateService.logsDir()
      let logsCleaned = 0
      let logsSkipped = 0

      try {
        const logEntries = await fs.readdir(logsDir, { withFileTypes: true })
        for (const entry of logEntries) {
          if (ctx.signal.aborted) {
            // Return (not break): a cancelled phase must not fall through to the
            // "Log cleanup completed" log line / cleanup:log-completed event below.
            ctx.logger.info('Log cleanup cancelled mid-execution')
            return
          }
          if (!entry.isFile()) continue

          const filePath = path.join(logsDir, entry.name)
          try {
            const stats = await fs.stat(filePath)
            const age = now - stats.mtimeMs
            if (age > logMaxAgeMs) {
              if (dryRun) {
                ctx.logger.debug('Would clean log file (dry-run)', { file: entry.name, ageMs: age })
              } else {
                await fs.rm(filePath, { force: true })
                ctx.logger.debug('Cleaned log file', { file: entry.name, ageMs: age })
              }
              logsCleaned++
            } else {
              logsSkipped++
            }
          } catch (statErr) {
            ctx.logger.warn('Failed to stat log file', {
              file: entry.name,
              error: toErrorMessage(statErr),
            })
          }
        }
        if (logsCleaned === 0 && logsSkipped === 0) {
          ctx.logger.debug('No log files eligible for cleanup')
        }
        ctx.logger.info('Log cleanup completed', { cleaned: logsCleaned, skipped: logsSkipped, dryRun })
        logEvent(ctx.logger, LogEvents.cleanupLogCompleted({ cleaned: logsCleaned, skipped: logsSkipped, dryRun }))
      } catch (logErr) {
        if ((logErr as NodeJS.ErrnoException).code === 'ENOENT') {
          ctx.logger.debug('Logs directory does not exist, nothing to clean')
        } else {
          ctx.logger.warn('Log cleanup phase failed', { error: toErrorMessage(logErr) })
        }
      }
    }

    try {
      const entries = await fs.readdir(sessionsDir, { withFileTypes: true })

      for (const entry of entries) {
        if (ctx.signal.aborted) {
          ctx.logger.info('Cleanup task cancelled mid-execution')
          break
        }

        if (!entry.isDirectory()) continue

        const sessionPath = path.join(sessionsDir, entry.name)
        try {
          const stats = await fs.stat(sessionPath)
          const age = now - stats.mtimeMs

          if (age > maxAgeMs) {
            if (dryRun) {
              ctx.logger.debug('Would clean session (dry-run)', {
                session: entry.name,
                ageMs: age,
              })
            } else {
              await fs.rm(sessionPath, { recursive: true, force: true })
              ctx.logger.debug('Cleaned session', { session: entry.name, ageMs: age })
            }
            cleaned++
          } else {
            skipped++
          }
        } catch (statErr) {
          ctx.logger.warn('Failed to stat session directory', {
            session: entry.name,
            error: toErrorMessage(statErr),
          })
        }
      }

      // Cancellation during the session loop: stop without recording completion.
      if (ctx.signal.aborted) {
        ctx.logger.info('Cleanup task cancelled mid-execution, not updating lastCleanup')
        return
      }

      // Prune logs BEFORE recording completion, so a cancellation during log
      // pruning records neither lastCleanupAt nor a "completed" claim.
      await pruneLogs()
      if (ctx.signal.aborted) {
        ctx.logger.info('Cleanup task cancelled mid-execution, not updating lastCleanup')
        return
      }

      await deps.taskRegistry.updateLastCleanup()
      ctx.logger.info('Cleanup task completed', { cleaned, skipped, dryRun })
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        // Sessions directory doesn't exist yet — nothing to prune there, but logs
        // still need pruning, and lastCleanupAt must be recorded so the daemon's
        // startup skip-when-recent check works on projects that have logs but no
        // sessions directory yet (otherwise startup cleanup re-runs every boot).
        ctx.logger.debug('Sessions directory does not exist, nothing to clean')
        await pruneLogs()
        if (ctx.signal.aborted) {
          ctx.logger.info('Cleanup task cancelled mid-execution, not updating lastCleanup')
          return
        }
        await deps.taskRegistry.updateLastCleanup()
        return
      }
      ctx.logger.error('Cleanup task failed', {
        error: toErrorMessage(err),
      })
      throw err
    }
  }
}
