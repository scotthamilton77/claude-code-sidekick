/**
 * Sidekick user-scoped path helpers.
 *
 * Project *config* lives in <projectRoot>/.sidekick/ (committable).
 * Project *runtime state* lives under the user home, keyed by encoded project path.
 */
import os from 'node:os'
import { join } from 'node:path'
import { encodeProjectPath } from './claude-paths.js'

/**
 * Resolve a user-home directory, coercing an absent OR blank value to the real
 * OS home.
 *
 * Empty/whitespace strings must be treated as "no home given": `join('',
 * '.sidekick')` evaluates to `'.sidekick'` — a path relative to the CURRENT
 * WORKING DIRECTORY. That silently points state (and, in the uninstall command,
 * file deletions) at the wrong place whenever HOME is unset (Windows uses
 * USERPROFILE) or explicitly empty. `??` alone does not catch `''`; this does.
 */
export function resolveHome(home?: string): string {
  return home && home.trim() ? home : os.homedir()
}

/**
 * User-scoped Sidekick root: ~/.sidekick (override the home for testing/injection).
 * The default resolves the home inside the body (not as a default-param binding)
 * so the live `os` binding stays redirectable when tests mock os.homedir().
 */
export function userSidekickRoot(home?: string): string {
  return join(resolveHome(home), '.sidekick')
}

/**
 * Per-project runtime-state root: ~/.sidekick/projects/<encoded-project-path>
 * Encoded via encodeProjectPath, which replaces only '/' with '-'. This resembles
 * but is NOT identical to Claude Code's ~/.claude/projects/ encoding, which also
 * replaces '.' — do not assume the two directory names match for a given project.
 * Accepts an explicit home so callers that thread an injected home (e.g.
 * SetupStatusService.homeDir) keep user- and project-scope paths under one root.
 */
export function projectStateDir(projectRoot: string, home?: string): string {
  return join(userSidekickRoot(home), 'projects', encodeProjectPath(projectRoot))
}
