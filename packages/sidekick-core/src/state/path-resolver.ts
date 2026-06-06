/**
 * PathResolver - Internal path construction for StateService.
 *
 * NOT exported from package - consumers use StateService path accessors instead.
 *
 * @see docs/plans/2026-01-12-state-service-design.md
 */

import { join } from 'node:path'
import { projectStateDir } from '../sidekick-paths.js'

/**
 * Internal path resolver for state file locations.
 * Single source of truth for all .sidekick/ path patterns.
 */
export class PathResolver {
  private readonly stateBase: string

  constructor(projectRoot: string, stateDir = '.sidekick') {
    // stateDir '' is the user-scope sentinel: projectRoot is already an absolute
    // state root (e.g. ~/.sidekick), so use it as-is. Otherwise (project scope)
    // runtime state lives under the user home, keyed by encoded project path.
    this.stateBase = stateDir === '' ? projectRoot : projectStateDir(projectRoot)
  }

  // === Directories ===

  /** Root state directory (.sidekick or user equivalent) */
  rootDir(): string {
    return this.stateBase
  }

  /** Sessions directory (.sidekick/sessions) */
  sessionsDir(): string {
    return join(this.stateBase, 'sessions')
  }

  globalStateDir(): string {
    return join(this.stateBase, 'state')
  }

  sessionRootDir(sessionId: string): string {
    return join(this.stateBase, 'sessions', sessionId)
  }

  sessionStateDir(sessionId: string): string {
    return join(this.sessionRootDir(sessionId), 'state')
  }

  sessionStagingDir(sessionId: string): string {
    return join(this.sessionRootDir(sessionId), 'stage')
  }

  sessionLogsDir(sessionId: string): string {
    return join(this.sessionRootDir(sessionId), 'logs')
  }

  hookStagingDir(sessionId: string, hookName: string): string {
    return join(this.sessionStagingDir(sessionId), hookName)
  }

  logsDir(): string {
    return join(this.stateBase, 'logs')
  }

  // === File Paths ===

  globalState(filename: string): string {
    return join(this.globalStateDir(), filename)
  }

  sessionState(sessionId: string, filename: string): string {
    return join(this.sessionStateDir(sessionId), filename)
  }

  stagedReminder(sessionId: string, hookName: string, reminderName: string): string {
    return join(this.hookStagingDir(sessionId, hookName), `${reminderName}.json`)
  }
}
