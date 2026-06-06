/**
 * Sidekick user-scoped path helpers.
 *
 * Project *config* lives in <projectRoot>/.sidekick/ (committable).
 * Project *runtime state* lives under the user home, keyed by encoded project path.
 */
import { homedir } from 'node:os'
import { join } from 'node:path'
import { encodeProjectPath } from './claude-paths.js'

/** User-scoped Sidekick root: ~/.sidekick */
export function userSidekickRoot(): string {
  return join(homedir(), '.sidekick')
}

/**
 * Per-project runtime-state root: ~/.sidekick/projects/<encoded-project-path>
 * Reuses the same path encoder Claude Code uses for ~/.claude/projects/.
 */
export function projectStateDir(projectRoot: string): string {
  return join(userSidekickRoot(), 'projects', encodeProjectPath(projectRoot))
}
