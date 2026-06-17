/**
 * SessionCavemanWatcher - Watches for caveman-mode.json changes.
 *
 * When the CLI writes `caveman-mode.json` directly (bypassing IPC for sandbox
 * compatibility), the daemon cache is stale and reminders are not restaged.
 * This watcher detects the file change so the daemon can invalidate its cache
 * and re-stage persona reminders with the correct caveman directive.
 *
 * Mirrors the SessionPersonaWatcher pattern exactly.
 *
 * @see sidekick-3brc
 */

import { Logger, toErrorMessage } from '@sidekick/core'
import { watch, type FSWatcher } from 'chokidar'
import path from 'path'

const CAVEMAN_FILENAME = 'caveman-mode.json'

export interface CavemanChangeEvent {
  sessionId: string
  eventType: 'add' | 'change' | 'unlink'
  fullPath: string
}

export type CavemanChangeHandler = (event: CavemanChangeEvent) => void

export interface SessionCavemanWatcherOptions {
  sidekickDir: string
}

/**
 * Extract session ID from a caveman-mode.json file path.
 * Parses paths like `.sidekick/sessions/abc123/state/caveman-mode.json`.
 */
export function extractSessionIdFromCavemanPath(filePath: string): string | null {
  const normalizedPath = filePath.replace(/\\/g, '/')
  const sessionsIndex = normalizedPath.lastIndexOf('/sessions/')
  if (sessionsIndex === -1) return null

  const afterSessions = normalizedPath.substring(sessionsIndex + '/sessions/'.length)
  const slashIndex = afterSessions.indexOf('/')
  if (slashIndex === -1) return null

  return afterSessions.substring(0, slashIndex)
}

/**
 * Watches sessions/ directory for caveman-mode.json file changes.
 * On detection, calls the onChange handler with the session ID and event type.
 */
export class SessionCavemanWatcher {
  private sidekickDir: string
  private logger: Logger
  private watcher: FSWatcher | null = null
  private onChange: CavemanChangeHandler
  private debounceTimers = new Map<string, ReturnType<typeof setTimeout>>()
  private readyPromise: Promise<void> | null = null
  private readyResolve: (() => void) | null = null

  private readonly debounceMs = 100

  constructor(options: SessionCavemanWatcherOptions, logger: Logger, onChange: CavemanChangeHandler) {
    this.sidekickDir = options.sidekickDir
    this.logger = logger
    this.onChange = onChange
  }

  start(): void {
    this.readyPromise = new Promise((resolve) => {
      this.readyResolve = resolve
    })

    const sessionsDir = path.join(this.sidekickDir, 'sessions')

    this.watcher = watch(sessionsDir, {
      ignoreInitial: true,
      ignored: (filePath: string, stats) => {
        if (!stats) return false
        if (stats.isDirectory()) return false
        return path.basename(filePath) !== CAVEMAN_FILENAME
      },
    })

    this.watcher
      .on('add', (filePath) => this.handleEvent('add', filePath))
      .on('change', (filePath) => this.handleEvent('change', filePath))
      .on('unlink', (filePath) => this.handleEvent('unlink', filePath))
      .on('error', (err) => {
        this.logger.error('SessionCavemanWatcher error', { error: err })
      })
      .on('ready', () => {
        this.logger.debug('SessionCavemanWatcher ready')
        this.readyResolve?.()
      })

    this.logger.info('SessionCavemanWatcher started', {
      sidekickDir: this.sidekickDir,
      sessionsDir,
    })
  }

  async ready(): Promise<void> {
    if (this.readyPromise) {
      await this.readyPromise
    }
  }

  stop(): void {
    if (this.watcher) {
      void this.watcher.close()
      this.watcher = null
    }
    for (const timer of this.debounceTimers.values()) {
      clearTimeout(timer)
    }
    this.debounceTimers.clear()
    this.logger.info('SessionCavemanWatcher stopped')
  }

  private handleEvent(eventType: 'add' | 'change' | 'unlink', filePath: string): void {
    if (path.basename(filePath) !== CAVEMAN_FILENAME) return
    const sessionId = extractSessionIdFromCavemanPath(filePath)
    if (!sessionId) {
      this.logger.warn('Could not extract session ID from caveman file path', { filePath })
      return
    }

    const existing = this.debounceTimers.get(filePath)
    if (existing) clearTimeout(existing)

    const timer = setTimeout(() => {
      this.debounceTimers.delete(filePath)
      try {
        this.onChange({ sessionId, eventType, fullPath: filePath })
      } catch (err) {
        this.logger.error('Error in caveman change handler', {
          sessionId,
          error: toErrorMessage(err),
        })
      }
    }, this.debounceMs)

    this.debounceTimers.set(filePath, timer)
  }
}
