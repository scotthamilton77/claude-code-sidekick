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
 * Single source of truth for all runtime-state path patterns.
 *
 * Every accessor below returns a path under `<stateRoot>`, the base computed in the
 * constructor. In project scope (the default) that base is
 * `~/.sidekick/projects/<encoded-project-path>/` — **not** `<projectRoot>/.sidekick/`,
 * which holds committable config only and never receives runtime state. In user scope
 * (`stateDir: ''`) the base is the absolute root passed in as `projectRoot`.
 */
export class PathResolver {
  private readonly stateBase: string

  /**
   * @param projectRoot Project root (project scope) or an absolute state root (user scope).
   * @param stateDir Scope selector, NOT a path segment. Only two values are
   *   meaningful: `''` selects user scope (use `projectRoot` as the absolute base,
   *   as-is); any other value (default `'.sidekick'`) selects project scope, where
   *   runtime state is redirected to `~/.sidekick/projects/<encoded-id>/` and the
   *   string content is ignored.
   * @param home Optional override for the user home that anchors the redirected
   *   project state dir. Only consulted in project scope; in user scope the base
   *   is already absolute. Defaults to `os.homedir()` when omitted. Thread this
   *   from an injected home (production: `$HOME` via env; tests: a programmatic
   *   override) so state, logs, and sessions all resolve under the same root.
   */
  constructor(projectRoot: string, stateDir = '.sidekick', home?: string) {
    this.stateBase = stateDir === '' ? projectRoot : projectStateDir(projectRoot, home)
  }

  // === Directories ===

  /**
   * Root state directory (`<stateRoot>`). In project scope this is
   * `~/.sidekick/projects/<encoded-project-path>/`; in user scope (`stateDir: ''`) it is
   * the absolute root passed in as `projectRoot`, which is the one case where the base
   * genuinely is the caller-supplied path.
   */
  rootDir(): string {
    return this.stateBase
  }

  /** Sessions directory (`<stateRoot>/sessions`) */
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
