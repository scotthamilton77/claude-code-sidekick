/**
 * Hidden Projects
 *
 * A "hidden" project is one the user has opted out of Sidekick in. Hiding is a
 * USER-SCOPE decision recorded as a list of absolute paths in a dedicated file,
 * `~/.sidekick/hidden-projects.yaml`:
 *
 * ```yaml
 * hidden:
 *   - /Users/me/src/work/client-repo
 * ```
 *
 * ## Why user scope, and only user scope
 *
 * The whole point of hiding is often "I don't want Sidekick artefacts in this
 * repo" — or the repo isn't mine to write to. A project-level flag would be
 * self-defeating: you would have to create and commit Sidekick config *inside*
 * the repo you are keeping Sidekick out of. It would also invert the trust
 * direction: the thing being suppressed would get a vote on its own
 * suppression, because a project could ship a config that un-hides itself.
 *
 * ## Why its own file, and not `core.yaml`
 *
 * This list used to live in the config cascade at `core.projects.hidden`.
 * That coupling was a machine-wide crash: `CoreConfigSchema` is `.strict()`,
 * so a malformed hidden list (`hidden: /not/a/list`) failed Zod validation
 * inside `loadConfig()`, which every command calls during bootstrap. One
 * mistyped line in one user file broke `sidekick hook` in EVERY project on the
 * machine — and it broke it *upstream* of every fail-safe in this module, so
 * none of the warnings below could ever be reached.
 *
 * Moving the list out of the cascade kills that bug class by construction: a
 * file this module reads directly cannot participate in config validation, so
 * it cannot take config validation down with it. It also removes the awkward
 * "declared in the schema but deliberately not read through the cascade"
 * exception the old design needed.
 *
 * ## Fail safe, not fail silent
 *
 * 1. **The hidden list itself is unreadable or malformed** → fail **OPEN**
 *    (nothing is hidden) but LOUDLY. The blast radius is the whole machine:
 *    one bad file would otherwise silently disable Sidekick everywhere, which
 *    is an unfalsifiable bug report.
 * 2. **A single entry is malformed** (a number, a null, an empty string) →
 *    drop that entry and warn. One bad entry must not re-enable Sidekick in
 *    every other hidden project.
 *
 * The write path (see {@link hideProject}) refuses to write over a list it
 * could not read, so case 1 never degrades into silent data loss.
 *
 * @see docs/design/HIDDEN-PROJECTS.md
 */

import { mkdirSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import YAML from 'yaml'
import type { Logger } from '@sidekick/types'
import type { AssetResolver } from './assets'
import { toErrorMessage } from './error-utils.js'
import { userSidekickRoot } from './sidekick-paths.js'

/** Basename of the user-scope hidden-projects file. */
export const HIDDEN_PROJECTS_FILENAME = 'hidden-projects.yaml'

/** The single YAML key inside {@link HIDDEN_PROJECTS_FILENAME}. */
const HIDDEN_KEY = 'hidden'

/**
 * Absolute path of the user-scope hidden-projects file.
 *
 * Always user scope. There is deliberately no project-scope equivalent — see
 * the module docblock.
 */
export function hiddenProjectsFilePath(homeDir?: string): string {
  return path.join(userSidekickRoot(homeDir), HIDDEN_PROJECTS_FILENAME)
}

/**
 * Home directory used for `~` expansion during matching.
 *
 * Derived from {@link userSidekickRoot} so it inherits that helper's coercion
 * of a blank injected home — `join('', '.sidekick')` is cwd-relative, which
 * would make `~/x` expand somewhere arbitrary.
 */
function resolveHomeForMatching(homeDir?: string): string {
  return path.dirname(userSidekickRoot(homeDir))
}

/** How a project path was matched against the hidden list. */
export type HiddenProjectMatchKind =
  /** The project path is exactly a hidden entry. */
  | 'exact'
  /** The project path is a descendant of a hidden entry. */
  | 'ancestor'
  /** The project is a git worktree whose main repository is hidden. */
  | 'worktree'

/**
 * Which ambiguity produced {@link HiddenProjectVerdict.error}.
 */
export type HiddenProjectErrorKind =
  /** The hidden list could not be read or understood. Fail OPEN, loudly. */
  'list-unreadable'

/**
 * Verdict from {@link isProjectHidden}. Never thrown, always answered.
 */
export interface HiddenProjectVerdict {
  /** True only on a confident, positive match against the hidden list. */
  hidden: boolean
  /** The configured entry that matched (as the user wrote it), when matched. */
  matchedPath?: string
  /** How the match was reached, present on a positive match. */
  match?: HiddenProjectMatchKind
  /** Which ambiguity produced {@link HiddenProjectVerdict.error}. */
  errorKind?: HiddenProjectErrorKind
  /** Human-readable detail for {@link HiddenProjectVerdict.errorKind}. */
  error?: string
}

export interface HiddenProjectOptions {
  /** Injected user home. Defaults to `os.homedir()`. */
  homeDir?: string
  /** Logger for the fail-safe warning paths. */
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

// =============================================================================
// Worktree resolution
// =============================================================================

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

// =============================================================================
// Reading the list
// =============================================================================

/** Result of {@link readHiddenProjectPaths}. */
export interface HiddenProjectListResult {
  /** Entries that parsed as non-empty strings, verbatim as the user wrote them. */
  paths: string[]
  /**
   * True when the file was read and understood — including "the file does not
   * exist", which is a well-formed empty list.
   *
   * False means `paths` is empty BUT NOT AUTHORITATIVE: the file exists and
   * holds something we could not interpret. Read paths fail open on that; write
   * paths must refuse, or they persist an empty list over entries they never
   * saw.
   */
  intact: boolean
  /** Set when anything was wrong: unreadable file, wrong shape, or dropped entries. */
  error?: string
}

/**
 * Read the raw hidden-project list from `~/.sidekick/hidden-projects.yaml`.
 *
 * Never throws. Distinguishes "nothing is hidden" (`intact: true`) from "I
 * cannot tell you what is hidden" (`intact: false`) — see
 * {@link HiddenProjectListResult.intact}. Non-string entries are dropped
 * individually rather than poisoning the list.
 */
export function readHiddenProjectPaths(options: HiddenProjectOptions = {}): HiddenProjectListResult {
  const file = hiddenProjectsFilePath(options.homeDir)

  let text: string
  try {
    text = readFileSync(file, 'utf8')
  } catch (err) {
    // ENOENT is the normal case: nobody has hidden anything.
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return { paths: [], intact: true }
    return { paths: [], intact: false, error: `Could not read ${file}: ${toErrorMessage(err)}` }
  }

  let doc: unknown
  try {
    doc = YAML.parse(text)
  } catch (err) {
    return { paths: [], intact: false, error: `Could not parse ${file}: ${toErrorMessage(err)}` }
  }

  // An empty (or comment-only) file parses to null — a well-formed empty list.
  if (doc === null || doc === undefined) return { paths: [], intact: true }

  if (typeof doc !== 'object' || Array.isArray(doc)) {
    return { paths: [], intact: false, error: `${file} must be a mapping with a '${HIDDEN_KEY}:' key` }
  }

  const raw = (doc as Record<string, unknown>)[HIDDEN_KEY]
  if (raw === undefined || raw === null) return { paths: [], intact: true }

  if (!Array.isArray(raw)) {
    return {
      paths: [],
      intact: false,
      error: `'${HIDDEN_KEY}' in ${file} must be a list of absolute paths, got ${typeof raw}`,
    }
  }

  const paths: string[] = []
  let dropped = 0
  for (const entry of raw) {
    if (typeof entry === 'string' && entry.trim() !== '') {
      paths.push(entry)
    } else {
      dropped++
    }
  }

  if (dropped > 0) {
    // Still intact: the list was read successfully, some entries were merely
    // unusable. Every surviving entry applies, and a rewrite is safe — the
    // dropped values were never valid paths and protected nothing.
    return {
      paths,
      intact: true,
      error: `'${HIDDEN_KEY}' in ${file} contains ${dropped} non-path entr${dropped === 1 ? 'y' : 'ies'}; ignoring them`,
    }
  }

  return { paths, intact: true }
}

// =============================================================================
// Writing the list
// =============================================================================

/**
 * Thrown by {@link hideProject}/{@link unhideProject} when the existing list
 * could not be read.
 *
 * Rewriting the file at that point would persist a list derived from an empty
 * `paths` — silently un-hiding every project the user had hidden, with no error
 * and no trace. A privacy control that fails silently open is worse than one
 * that fails loudly shut.
 */
export class HiddenProjectListUnreadableError extends Error {
  override readonly name = 'HiddenProjectListUnreadableError'
  constructor(
    message: string,
    /** The file that could not be read. */
    readonly filePath: string
  ) {
    super(message)
  }
}

export interface HideProjectOptions extends HiddenProjectOptions {
  /**
   * Accepted for call-site symmetry with the rest of the config API. The
   * hidden-projects file is not asset-seeded — its header is written inline
   * below — so this is unused.
   */
  assets?: AssetResolver
}

/** Outcome of a hide/unhide mutation. */
export interface HiddenProjectMutationResult {
  /** False when the list already had (or lacked) the entry — a no-op. */
  changed: boolean
  /** The hidden list after the operation, as stored. */
  paths: string[]
  /** The file that was written, when `changed`. */
  filePath?: string
}

const FILE_HEADER = `# Sidekick — hidden projects (user scope)
#
# Projects listed here have Sidekick disabled entirely: no daemon is started or
# contacted, hooks no-op, and the statusline drops its LLM/daemon-derived tokens
# (title, summary, persona, logs) while still rendering everything it can
# compute locally.
#
# Deliberately NOT part of the config cascade (~/.sidekick/core.yaml): a mistake
# in this file must never be able to break config loading, and a project must
# never be able to un-hide itself.
#
# Matching: '~' is expanded, symlinks resolved, trailing slashes ignored, case
# folded on macOS/Windows. Hiding a directory also hides its subdirectories and
# any git worktree of the hidden repository.
#
# Manage with 'sidekick project hide|unhide|list' rather than editing by hand.
`

/**
 * Refuse to proceed when the on-disk list could not be read.
 *
 * Called before ANY mutation computes its next state, because every mutation
 * derives that state from `paths` — and on a read failure `paths` is empty.
 */
function assertListIntact(list: HiddenProjectListResult, filePath: string): void {
  if (list.intact) return
  throw new HiddenProjectListUnreadableError(
    `Refusing to modify the hidden-project list: ${list.error ?? `${filePath} could not be read`}. ` +
      `Writing now would drop every entry the file already contains. ` +
      `Fix (or delete) ${filePath}, then try again.`,
    filePath
  )
}

/**
 * Write the hidden list to `~/.sidekick/hidden-projects.yaml`.
 *
 * Atomic (temp file + rename) so a crash or a concurrent reader can never
 * observe a truncated list — a half-written file reads as "nothing hidden",
 * which is exactly the failure this module exists to prevent.
 *
 * The codebase's other atomic writers (`daemon-health.ts`, `state-service.ts`,
 * `project-registry.ts`) are all `fs/promises` JSON writers. This path must stay
 * synchronous — `isProjectHidden` runs on the hook fast path and the hide/unhide
 * CLI handlers are synchronous — so an async writer would force an API change
 * across packages for no benefit.
 */
function writeHiddenProjectPaths(paths: string[], options: HideProjectOptions): { filePath: string } {
  const filePath = hiddenProjectsFilePath(options.homeDir)
  mkdirSync(path.dirname(filePath), { recursive: true })

  const body = FILE_HEADER + YAML.stringify({ [HIDDEN_KEY]: paths })
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`

  try {
    writeFileSync(tmpPath, body, { encoding: 'utf8', mode: 0o600 })
    renameSync(tmpPath, filePath)
  } catch (err) {
    try {
      unlinkSync(tmpPath)
    } catch {
      // Best effort — the temp file may never have been created.
    }
    throw new Error(`Could not write ${filePath}: ${toErrorMessage(err)}`, { cause: err })
  }

  options.logger?.debug('Wrote hidden-project list', { filePath, count: paths.length })
  return { filePath }
}

/**
 * Add a project to the user-scope hidden list.
 *
 * The path is stored resolved-but-not-realpath'd (`path.resolve`), i.e. exactly
 * the absolute path the user meant, so the YAML stays readable and portable.
 * Canonicalisation happens at *match* time, not at write time — baking a
 * realpath into config would silently rewrite the user's intent and break if
 * the symlink is ever repointed.
 *
 * Idempotent: hiding an already-hidden path reports `changed: false` rather
 * than duplicating the entry.
 *
 * @throws {HiddenProjectListUnreadableError} when the existing list could not be read.
 */
export function hideProject(projectRoot: string, options: HideProjectOptions = {}): HiddenProjectMutationResult {
  const list = readHiddenProjectPaths(options)
  assertListIntact(list, hiddenProjectsFilePath(options.homeDir))

  const home = resolveHomeForMatching(options.homeDir)
  const target = path.resolve(projectRoot)

  // Compare canonically so `~/x`, `/x/`, and `/x` are recognised as duplicates.
  const canonicalTarget = canonicalizePath(target, home)
  if (list.paths.some((p) => canonicalizePath(p, home) === canonicalTarget)) {
    return { changed: false, paths: list.paths }
  }

  const next = [...list.paths, target]
  const result = writeHiddenProjectPaths(next, options)
  return { changed: true, paths: next, filePath: result.filePath }
}

/**
 * Remove a project from the user-scope hidden list.
 *
 * Removes every entry that canonically matches, so an unhide always fully
 * un-hides even if the list accumulated `/x` and `/x/` separately. Only exact
 * (canonical) entries are removed — unhiding `/a/b/c` does NOT punch a hole in
 * a hidden `/a/b`, because the file is a list of roots, not a rule set.
 *
 * @throws {HiddenProjectListUnreadableError} when the existing list could not be read.
 */
export function unhideProject(projectRoot: string, options: HideProjectOptions = {}): HiddenProjectMutationResult {
  const list = readHiddenProjectPaths(options)
  assertListIntact(list, hiddenProjectsFilePath(options.homeDir))

  const home = resolveHomeForMatching(options.homeDir)
  const canonicalTarget = canonicalizePath(projectRoot, home)

  const next = list.paths.filter((p) => canonicalizePath(p, home) !== canonicalTarget)
  if (next.length === list.paths.length) {
    return { changed: false, paths: list.paths }
  }

  const result = writeHiddenProjectPaths(next, options)
  return { changed: true, paths: next, filePath: result.filePath }
}

// =============================================================================
// The verdict
// =============================================================================

/**
 * Decide whether Sidekick is hidden in `projectRoot`.
 *
 * Synchronous by design: this runs on the hook fast path and inside the
 * statusline render, both of which are latency-sensitive and already do
 * synchronous config I/O. It is one small YAML read, plus — only when the list
 * is non-empty and nothing matched by path — one `git rev-parse`.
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
 * Never throws. See the module docblock for which way each ambiguity falls.
 */
export function isProjectHidden(projectRoot: string, options: HiddenProjectOptions = {}): HiddenProjectVerdict {
  const { logger } = options

  try {
    const { paths, intact, error } = readHiddenProjectPaths(options)

    if (error) {
      // Two different warnings, because they mean different things to whoever
      // reads the log: one says "nothing is hidden anywhere right now", the
      // other says "these specific entries were skipped".
      logger?.warn(
        intact
          ? 'Hidden-project list contains unusable entries; ignoring them'
          : 'Hidden-project list unreadable; treating project as NOT hidden',
        { projectRoot, error }
      )
    }

    // Only an unreadable list poisons the verdict. Dropped entries are warned
    // about but leave the verdict clean — every surviving entry is still
    // authoritative, and callers that print `error` would otherwise raise a
    // machine-wide banner over a one-line typo.
    const listError = intact ? undefined : ({ errorKind: 'list-unreadable', error } as const)

    // Fast path: nobody has hidden anything (or we cannot tell, which fails
    // open). No realpath, no git, no further I/O.
    if (paths.length === 0) {
      return listError ? { hidden: false, ...listError } : NOT_HIDDEN
    }

    const home = resolveHomeForMatching(options.homeDir)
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

    return NOT_HIDDEN
  } catch (err) {
    // Belt and braces: nothing above should throw, but a hidden-project check
    // must never be the reason a hook fails. This is a list-level failure, so
    // it fails open like one.
    const message = toErrorMessage(err)
    logger?.warn('Hidden-project check failed; treating project as NOT hidden', {
      projectRoot,
      error: message,
    })
    return { hidden: false, errorKind: 'list-unreadable', error: message }
  }
}
