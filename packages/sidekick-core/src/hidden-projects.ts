/**
 * Hidden Projects
 *
 * A "hidden" project is one the user has opted out of Sidekick in. Hiding is a
 * USER-SCOPE decision recorded as a list of absolute paths in
 * `~/.sidekick/core.yaml` under `projects.hidden`.
 *
 * ```yaml
 * projects:
 *   hidden:
 *     - /Users/me/src/work/client-repo
 * ```
 *
 * ## Why user scope, and only user scope
 *
 * The whole point of hiding is often "I don't want Sidekick artefacts in this
 * repo" — or the repo isn't mine to write to. A project-level flag would be
 * self-defeating: you would have to create and commit Sidekick config *inside*
 * the repo you are keeping Sidekick out of.
 *
 * So this module deliberately does NOT go through the config cascade. It reads
 * `~/.sidekick/core.yaml` directly (`configGet` with `scope: 'user'`). If it
 * used the cascade, a project could ship a `.sidekick/core.yaml` that
 * un-hides itself, which inverts the trust direction: the thing being
 * suppressed would get a vote on its own suppression.
 *
 * The key is still declared in {@link CoreConfigSchema} — the schema is
 * `.strict()`, so an undeclared key in `~/.sidekick/core.yaml` would fail
 * cascade validation and break config loading everywhere. Declared-but-read-
 * out-of-band is intentional.
 *
 * ## Fail safe, not fail silent
 *
 * The failure modes are wildly asymmetric:
 * - Wrongly NOT hidden: Sidekick runs somewhere the user didn't want it. Noisy,
 *   obvious, self-correcting.
 * - Wrongly hidden: Sidekick silently does nothing, everywhere, with no error.
 *   That is an unfalsifiable bug report.
 *
 * Therefore every error path — missing file, unreadable file, malformed YAML,
 * wrong type, unresolvable path — resolves to `hidden: false` and logs a
 * warning. A hidden verdict is only ever returned on a positive, confident
 * match.
 *
 * @see docs/design/HIDDEN-PROJECTS.md
 */

import { realpathSync } from 'node:fs'
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'
import type { Logger } from '@sidekick/types'
import { configGet } from './config-writer.js'
import { toErrorMessage } from './error-utils.js'

/** Dot-path of the hidden-projects list within the `core` config domain. */
export const HIDDEN_PROJECTS_CONFIG_PATH = 'core.projects.hidden'

/** How a project path was matched against the hidden list. */
export type HiddenProjectMatchKind =
  /** The project path is exactly a hidden entry. */
  | 'exact'
  /** The project path is a descendant of a hidden entry. */
  | 'ancestor'
  /** The project is a git worktree whose main repository is hidden. */
  | 'worktree'

/**
 * Verdict from {@link isProjectHidden}. Never thrown, always answered.
 */
export interface HiddenProjectVerdict {
  /** True only on a confident, positive match against the hidden list. */
  hidden: boolean
  /** The configured entry that matched (as normalised), present when hidden. */
  matchedPath?: string
  /** How the match was reached, present when hidden. */
  match?: HiddenProjectMatchKind
  /**
   * Set when the hidden list could not be read or understood. The verdict is
   * still `hidden: false` — this field exists so callers can surface *why* they
   * are treating an unreadable list as "not hidden".
   */
  error?: string
}

export interface HiddenProjectOptions {
  /** Injected user home. Defaults to `os.homedir()`. */
  homeDir?: string
  /** Logger for the fail-safe warning path. */
  logger?: Logger
}

/** A verdict object reused for the (overwhelmingly common) not-hidden answer. */
const NOT_HIDDEN: HiddenProjectVerdict = Object.freeze({ hidden: false })

/**
 * macOS and Windows have case-insensitive filesystems by default; Linux does
 * not. Comparing `/Users/Me/repo` against `/users/me/repo` must succeed on the
 * former and fail on the latter, or hiding silently misses on one platform.
 */
const CASE_INSENSITIVE_FS = process.platform === 'darwin' || process.platform === 'win32'

/**
 * Canonicalise a filesystem path for comparison.
 *
 * Applies, in order: `~` expansion, absolute resolution (which also collapses
 * `.`/`..` and strips trailing separators), symlink resolution when the path
 * exists, and platform-appropriate case folding.
 *
 * Symlink resolution matters because Claude Code reports whatever path the user
 * launched from. If `~/work` symlinks to `/Volumes/ext/work`, hiding one must
 * hide the other — otherwise the suppression is a coin flip based on how the
 * user happened to `cd`.
 *
 * A non-existent path is resolved lexically rather than dropped: a hidden entry
 * for a repo that isn't currently checked out should still match if that path
 * later appears, and should never make the whole list unparseable.
 */
export function canonicalizePath(input: string, homeDir: string): string {
  let expanded = input.trim()

  if (expanded === '~') {
    expanded = homeDir
  } else if (expanded.startsWith('~/') || expanded.startsWith(`~${path.sep}`)) {
    expanded = path.join(homeDir, expanded.slice(2))
  }

  // `path.resolve` normalises separators, collapses `.`/`..`, and strips
  // trailing slashes — so `/a/b/` and `/a/b/./` both land on `/a/b`.
  let resolved = path.resolve(expanded)

  try {
    resolved = realpathSync.native(resolved)
  } catch {
    // Path does not exist (or is unreadable). Fall back to the lexical form.
  }

  return CASE_INSENSITIVE_FS ? resolved.toLowerCase() : resolved
}

/**
 * True when `candidate` is `base` or lives underneath it.
 *
 * The separator boundary is load-bearing: without it `/a/bc` would match a
 * hidden `/a/b` via a bare `startsWith`, partially disabling Sidekick in an
 * unrelated project. Both inputs must already be canonicalised.
 */
export function isSameOrDescendant(candidate: string, base: string): boolean {
  if (candidate === base) return true
  // path.sep, not '/', so Windows `C:\a\b` vs `C:\a\bc` is also guarded.
  return candidate.startsWith(base.endsWith(path.sep) ? base : base + path.sep)
}

/**
 * Resolve the main repository root for a linked git worktree, without shelling
 * out to git.
 *
 * In a linked worktree, `.git` is a FILE containing
 * `gitdir: /path/to/main/.git/worktrees/<name>`. The main repository root is
 * the path preceding `/.git/worktrees/`. In the main worktree `.git` is a
 * directory and this returns null.
 *
 * Returns null on any doubt. This is an *additional* way to match, never a way
 * to un-match.
 */
export function resolveMainWorktreeRoot(projectRoot: string): string | null {
  let contents: string
  try {
    contents = readFileSync(path.join(projectRoot, '.git'), 'utf8')
  } catch {
    // `.git` is a directory (main worktree), absent (not a repo), or unreadable.
    return null
  }

  const match = /^gitdir:\s*(.+?)\s*$/m.exec(contents)
  if (!match) return null

  const gitDir = match[1]
  const marker = `${path.sep}.git${path.sep}worktrees${path.sep}`
  const index = gitDir.indexOf(marker)
  if (index <= 0) return null

  return gitDir.slice(0, index)
}

/**
 * Read the raw hidden-project list from user scope.
 *
 * Returns `{ paths: [] }` when the key is absent (the normal case) and
 * `{ paths: [], error }` when the file exists but cannot be read or understood.
 * Non-string entries are dropped individually rather than poisoning the list —
 * one bad entry should not silently re-enable Sidekick in every other hidden
 * project.
 */
export function readHiddenProjectPaths(options: HiddenProjectOptions = {}): { paths: string[]; error?: string } {
  const home = options.homeDir ?? homedir()

  let raw: unknown
  try {
    raw = configGet(HIDDEN_PROJECTS_CONFIG_PATH, { scope: 'user', homeDir: home })?.value
  } catch (err) {
    return { paths: [], error: `Could not read ${HIDDEN_PROJECTS_CONFIG_PATH}: ${toErrorMessage(err)}` }
  }

  if (raw === undefined || raw === null) return { paths: [] }

  if (!Array.isArray(raw)) {
    return {
      paths: [],
      error: `${HIDDEN_PROJECTS_CONFIG_PATH} must be a list of absolute paths, got ${typeof raw}`,
    }
  }

  const paths: string[] = []
  const dropped: unknown[] = []
  for (const entry of raw) {
    if (typeof entry === 'string' && entry.trim() !== '') {
      paths.push(entry)
    } else {
      dropped.push(entry)
    }
  }

  if (dropped.length > 0) {
    return {
      paths,
      error: `${HIDDEN_PROJECTS_CONFIG_PATH} contains ${dropped.length} non-path entr${
        dropped.length === 1 ? 'y' : 'ies'
      }; ignoring them`,
    }
  }

  return { paths }
}

/**
 * Decide whether Sidekick is hidden in `projectRoot`.
 *
 * Synchronous by design: this runs on the hook fast path and inside the
 * statusline render, both of which are latency-sensitive and already do
 * synchronous config I/O. It is at most one small YAML read plus, on a
 * non-empty list, a handful of `realpath` calls.
 *
 * Matching semantics:
 * - Exact path match, after `~` expansion, `path.resolve`, trailing-slash
 *   stripping, symlink resolution, and platform case folding.
 * - **Subdirectory containment**: hiding `/a/b` hides `/a/b/c`. Claude Code
 *   reports whichever directory the user launched from, so without containment
 *   `cd src && claude` would silently un-hide the project. A hiding mechanism
 *   that depends on your working directory is not a hiding mechanism.
 * - **Git worktrees**: a linked worktree of a hidden repository is hidden.
 *   Worktrees are the same codebase under a different path; the user's intent
 *   ("keep Sidekick out of this client's code") does not stop at the checkout
 *   boundary. Worktrees nested inside the hidden root are already covered by
 *   containment; this handles the out-of-tree case.
 *
 * Never throws. See the module docblock for the fail-safe rationale.
 */
export function isProjectHidden(projectRoot: string, options: HiddenProjectOptions = {}): HiddenProjectVerdict {
  const { logger } = options

  try {
    const { paths, error } = readHiddenProjectPaths(options)

    if (error) {
      logger?.warn('Hidden-project list unreadable; treating project as NOT hidden', {
        projectRoot,
        error,
      })
    }

    // Fast path: nobody has hidden anything. No realpath, no further I/O.
    if (paths.length === 0) {
      return error ? { hidden: false, error } : NOT_HIDDEN
    }

    const home = options.homeDir ?? homedir()
    const candidate = canonicalizePath(projectRoot, home)
    const hidden = paths.map((p) => canonicalizePath(p, home))

    for (let i = 0; i < hidden.length; i++) {
      if (candidate === hidden[i]) {
        return { hidden: true, matchedPath: paths[i], match: 'exact' }
      }
    }

    for (let i = 0; i < hidden.length; i++) {
      if (isSameOrDescendant(candidate, hidden[i])) {
        return { hidden: true, matchedPath: paths[i], match: 'ancestor' }
      }
    }

    const mainRoot = resolveMainWorktreeRoot(projectRoot)
    if (mainRoot) {
      const canonicalMain = canonicalizePath(mainRoot, home)
      for (let i = 0; i < hidden.length; i++) {
        if (isSameOrDescendant(canonicalMain, hidden[i])) {
          return { hidden: true, matchedPath: paths[i], match: 'worktree' }
        }
      }
    }

    return error ? { hidden: false, error } : NOT_HIDDEN
  } catch (err) {
    // Belt and braces: nothing above should throw, but a hidden-project check
    // must never be the reason a hook fails.
    const message = toErrorMessage(err)
    logger?.warn('Hidden-project check failed; treating project as NOT hidden', {
      projectRoot,
      error: message,
    })
    return { hidden: false, error: message }
  }
}
