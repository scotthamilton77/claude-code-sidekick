/**
 * Sidekick user-scoped path helpers.
 *
 * Project *config* lives in <projectRoot>/.sidekick/ (committable).
 * Project *runtime state* lives under the user home, keyed by encoded project path.
 */
import { homedir } from 'node:os'
import { join } from 'node:path'
import { encodeProjectPath } from './claude-paths.js'

/** User-scoped Sidekick root: ~/.sidekick (override the home for testing/injection). */
export function userSidekickRoot(home: string = homedir()): string {
  return join(home, '.sidekick')
}

/**
 * Per-project runtime-state root: ~/.sidekick/projects/<encoded-project-path>
 * Reuses the same path encoder Claude Code uses for ~/.claude/projects/.
 * Accepts an explicit home so callers that thread an injected home (e.g.
 * SetupStatusService.homeDir) keep user- and project-scope paths under one root.
 */
export function projectStateDir(projectRoot: string, home: string = homedir()): string {
  return join(userSidekickRoot(home), 'projects', encodeProjectPath(projectRoot))
}
