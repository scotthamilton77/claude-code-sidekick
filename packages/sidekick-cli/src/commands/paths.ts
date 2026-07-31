/**
 * Paths CLI Command
 *
 * Prints the resolved Sidekick paths for the current project. Replaces the
 * fragile shell recipes (e.g. `$(pwd | tr '/' '-')` or
 * `$(git rev-parse --show-toplevel | tr '/' '-')`) that documentation used to
 * tell users to derive by hand — both are wrong, since the encoding is keyed
 * on the project root Claude Code passes as `$CLAUDE_PROJECT_DIR`, not on
 * `pwd` (fails from a subdirectory) or the git toplevel (resolves to the
 * worktree root inside a git worktree, not the parent project).
 *
 * This command is the single source of truth: it reuses the exact helpers
 * (`projectStateDir`, `userSidekickRoot`, `encodeProjectPath`) that the
 * daemon and CLI use internally, rather than re-deriving paths.
 *
 * Resolving the project directory is entirely owned by this module — a
 * caller (cli.ts) only supplies the raw ingredients (`--project-dir` flag,
 * environment, cwd); it never has to know or state which one won. This
 * command deliberately does not reuse `resolveProjectRoot`
 * (packages/sidekick-core/src/project-root.ts), whose flag-only contract
 * other callers (state-dir keying, log file placement) depend on. Run
 * interactively — no hook, no `--project-dir` flag, no `$CLAUDE_PROJECT_DIR`
 * — that resolver yields `undefined`, and this command would silently fall
 * back to `process.cwd()`, which inside a git worktree is a real directory
 * but not the one state is actually keyed on. Rather than repeat that
 * failure mode, `paths` resolves with an explicit fallback chain
 * (flag > env > cwd), reports which one it used, and flags when the
 * resulting state root does not exist so a wrong answer is never silent.
 *
 * CONTRACT: `stateRoot`, `stateRootExists`, `mainWorktreeStateRoot`, and
 * `resolvedFrom` are consumed by name by external documentation/scripts.
 * Adding keys is fine; renaming or removing any of those four is a breaking
 * change.
 *
 * Usage:
 *   sidekick paths [--json] [--format=json] [--field=<key>]
 */

import { spawn } from 'node:child_process'
import { existsSync, readdirSync } from 'node:fs'
import * as path from 'node:path'
import type { Writable } from 'node:stream'
import type { Logger } from '@sidekick/core'
import { encodeProjectPath, projectStateDir, userSidekickRoot } from '@sidekick/core'

/** How the project directory for this invocation was determined. */
export type ProjectDirSource = 'flag' | 'env' | 'cwd'

export interface ResolveProjectDirInput {
  /** Raw `--project-dir` flag value, if provided. */
  projectDirFlag?: string
  /** Process environment to consult for `CLAUDE_PROJECT_DIR`. Defaults to `process.env`. */
  env?: NodeJS.ProcessEnv
  /** Working directory to fall back to. Defaults to `process.cwd()`. */
  cwd?: string
}

export interface ProjectDirResolution {
  projectDir: string
  resolvedFrom: ProjectDirSource
}

/**
 * Resolve the project directory for the `paths` command: the `--project-dir`
 * flag (the same flag Claude Code passes as `$CLAUDE_PROJECT_DIR` in hooks)
 * takes precedence, then the `CLAUDE_PROJECT_DIR` environment variable
 * (covers a shell that inherited the env var but didn't pass the flag), then
 * `process.cwd()` as a last resort for a developer typing the command
 * directly in a terminal.
 */
export function resolveProjectDir(input: ResolveProjectDirInput = {}): ProjectDirResolution {
  if (input.projectDirFlag) {
    return { projectDir: path.resolve(input.projectDirFlag), resolvedFrom: 'flag' }
  }

  const env = input.env ?? process.env
  const envProjectDir = env.CLAUDE_PROJECT_DIR?.trim()
  if (envProjectDir) {
    return { projectDir: path.resolve(envProjectDir), resolvedFrom: 'env' }
  }

  return { projectDir: path.resolve(input.cwd ?? process.cwd()), resolvedFrom: 'cwd' }
}

export interface PathsCommandOptions extends ResolveProjectDirInput {
  /** Output format: 'json' or human-readable (default) */
  format?: 'json' | 'text'
  /** Show help */
  help?: boolean
  /** Injected user home so paths resolve under the same root as the daemon's. */
  homeDir?: string
  /** Print only this key's bare value (no label, no JSON) for scripting. Mutually exclusive with JSON output. */
  field?: string
}

const USAGE_TEXT = `Usage: sidekick paths [options]

Show resolved Sidekick paths for this project.

Options:
  --json              Output as JSON (shorthand for --format=json)
  --format=<format>   Output format: text (default) or json
  --field=<key>       Print only this key's bare value (no label, no JSON) - for
                      scripting. Exits non-zero and prints nothing on stdout for an
                      unknown key, or one not available in this context. Run with
                      --json to see the full set of keys.
  --project-dir=<dir> Project root to resolve paths for
  --help, -h          Show this help message

Project root precedence: --project-dir, then $CLAUDE_PROJECT_DIR, then the current
working directory. Which one was used is reported as resolvedFrom.

Key guide:
  stateRoot           Where state for the resolved project root WOULD go
  effectiveStateRoot  Where it actually IS (differs inside a worktree whose parent
                      session owns the state)
  effectiveLogsDir    The logs dir that actually holds rotated logs - prefer this
                      over composing a root with /logs
  stateRootHasState   Whether the root holds real state. Use this, not
                      stateRootExists, which any hook firing once makes true

Examples:
  sidekick paths
  sidekick paths --json
  sidekick paths --field=effectiveLogsDir
`

export interface PathsCommandResult {
  exitCode: number
  output: string
}

export interface SidekickPaths {
  projectDir: string
  /** How projectDir was determined: the --project-dir flag, $CLAUDE_PROJECT_DIR, or process.cwd(). */
  resolvedFrom: ProjectDirSource
  encodedId: string
  stateRoot: string
  /**
   * Whether stateRoot exists on disk.
   *
   * NOT a useful test for "is the state here". Any hook or CLI call firing once
   * in a project root creates `<stateRoot>/logs/` via the logging bootstrap, so
   * this is true for every worktree an agent has ever run in, including ones
   * holding nothing. Reported because it is an honest fact; use
   * {@link stateRootHasState} to decide anything.
   */
  stateRootExists: boolean
  /**
   * Whether stateRoot holds actual state: a non-empty `sessions/`, or a `logs/`
   * containing at least one rotated log file.
   *
   * This is the decision predicate. It exists because `stateRootExists` is
   * flipped true by the mere act of running a hook, which made every
   * existence-based resolution silently select an empty directory.
   */
  stateRootHasState: boolean
  /**
   * Where this project's state is actually written, right now. `stateRoot`
   * answers "where would state for the resolved project root go"; this
   * answers "where do I actually go to find it" — they differ exactly when
   * you're standing in a worktree whose parent session owns the state.
   *
   * Defined as: `stateRoot` when `stateRootHasState`; otherwise
   * `mainWorktreeStateRoot` when present AND `mainWorktreeStateRootHasState`;
   * otherwise `stateRoot` again. That last fallback means: when this project
   * root holds no state and there is no main-worktree candidate,
   * `effectiveStateRoot` equals a `stateRoot` that may not even exist — a
   * consumer that needs certainty must still check `stateRootHasState`, not
   * just read this value.
   */
  effectiveStateRoot: string
  /**
   * The aggregate logs directory that actually contains rotated logs. Prefer
   * this over composing `effectiveStateRoot + '/logs'`.
   *
   * Resolved independently of {@link effectiveStateRoot}, and deliberately so:
   * `stateRootHasState` is also true for a root holding only `sessions/`, so a
   * root can legitimately have state while having no aggregate logs. A consumer
   * that wants logs must ask about logs.
   *
   * Defined as: `<stateRoot>/logs` when it contains a rotated log file; else
   * `<mainWorktreeStateRoot>/logs` when that does; else `<stateRoot>/logs`.
   */
  effectiveLogsDir: string
  logsDir: string
  sessionsDir: string
  stateDir: string
  configDir: string
  userRoot: string
  /**
   * Present only when `<stateRoot>/logs` lacks a rotated log file (which is also
   * true whenever `stateRootHasState` is false — see the gate in
   * `resolveSidekickPaths`) AND projectDir is inside a linked git worktree: the
   * main worktree's root, as a candidate for where the session's real state
   * (and/or its logs specifically) actually lives.
   */
  mainWorktreeRoot?: string
  mainWorktreeStateRoot?: string
  mainWorktreeStateRootExists?: boolean
  /** Whether the main-worktree candidate holds actual state (same test as {@link stateRootHasState}). */
  mainWorktreeStateRootHasState?: boolean
}

/** Rotated log files are `sidekick.<n>.log` / `sidekickd.<n>.log` (pino-roll numeric infix). */
const ROTATED_LOG_RE = /^sidekickd?\.\d+\.log$/

/**
 * Does this directory contain at least one rotated log file?
 *
 * Matches the filename pattern rather than merely testing non-emptiness: an
 * empty `logs/` and a `logs/` holding something unrelated are both "no logs
 * here". An unreadable or absent directory is false, never an error — `sidekick
 * paths` must not fail because a directory could not be listed.
 */
function hasRotatedLog(logsDir: string): boolean {
  try {
    return readdirSync(logsDir).some((name) => ROTATED_LOG_RE.test(name))
  } catch {
    return false
  }
}

/**
 * Does this state root hold actual state — a non-empty `sessions/`, or a `logs/`
 * with at least one rotated log file?
 *
 * Deliberately NOT `existsSync(stateRoot)`: the logging bootstrap creates
 * `<stateRoot>/logs/` on the first hook that fires in a project root, so
 * existence is true for every worktree ever touched and tells you nothing about
 * whether anything is in it.
 */
function stateRootHoldsState(stateRoot: string): boolean {
  if (hasRotatedLog(path.join(stateRoot, 'logs'))) return true
  try {
    return readdirSync(path.join(stateRoot, 'sessions')).length > 0
  } catch {
    return false
  }
}

/** All keys `--field=<key>` may request, in the order they appear in human/JSON output. */
const FIELD_KEYS: (keyof SidekickPaths)[] = [
  'projectDir',
  'resolvedFrom',
  'encodedId',
  'stateRoot',
  'stateRootExists',
  'stateRootHasState',
  'effectiveStateRoot',
  'effectiveLogsDir',
  'logsDir',
  'sessionsDir',
  'stateDir',
  'configDir',
  'userRoot',
  'mainWorktreeRoot',
  'mainWorktreeStateRoot',
  'mainWorktreeStateRootExists',
  'mainWorktreeStateRootHasState',
]

/** Git env vars that could redirect `git rev-parse` away from `cwd` if inherited from a wrapping process. */
const GIT_ENV_VARS_TO_STRIP = ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_CEILING_DIRECTORIES']

function sanitizedGitEnv(): NodeJS.ProcessEnv {
  const sanitized = { ...process.env }
  for (const key of GIT_ENV_VARS_TO_STRIP) delete sanitized[key]
  return sanitized
}

/**
 * Run `git rev-parse` in `cwd` and return raw stdout, or `undefined` if git
 * is unavailable, times out, or exits non-zero (includes exit 128 — "not a
 * git repository"). Never throws or rejects: callers treat `undefined` as
 * "can't determine, omit the fields" rather than as an error — `sidekick
 * paths` must work even where git doesn't.
 */
function runGitRevParse(args: string[], cwd: string, timeoutMs = 500): Promise<string | undefined> {
  return new Promise((resolve) => {
    let settled = false
    let proc: ReturnType<typeof spawn>
    try {
      proc = spawn('git', args, { cwd, stdio: ['ignore', 'pipe', 'ignore'], env: sanitizedGitEnv() })
    } catch {
      // git binary missing or not spawnable — ambiguous, not an error for this command.
      resolve(undefined)
      return
    }

    const timeoutId = setTimeout(() => {
      settled = true
      proc.kill()
      resolve(undefined)
    }, timeoutMs)

    let stdout = ''
    proc.stdout?.on('data', (data: Buffer) => {
      stdout += data.toString()
    })

    proc.on('close', (code) => {
      clearTimeout(timeoutId)
      if (settled) return
      settled = true
      // Any non-zero exit (including 128, "not a git repository") is treated
      // identically: we can't determine a worktree, so omit the fields.
      resolve(code === 0 ? stdout : undefined)
    })

    proc.on('error', () => {
      clearTimeout(timeoutId)
      if (settled) return
      settled = true
      resolve(undefined)
    })
  })
}

/**
 * If `projectDir` is inside a LINKED git worktree (not the main one), resolve
 * the main worktree's root — via `git rev-parse`, never by hand-parsing the
 * `.git` gitdir-pointer file.
 *
 * `--git-dir` and `--git-common-dir` are equal in the main worktree (and in
 * any non-worktree repo) and differ in a linked worktree (`--git-dir` points
 * at `<main>/.git/worktrees/<name>`, `--git-common-dir` at `<main>/.git`).
 * That difference is the authoritative signal for "this is a linked
 * worktree" — resolving it any other way (e.g. comparing to `git toplevel`)
 * is exactly the fragile approach this command exists to replace.
 */
async function resolveMainWorktreeRoot(projectDir: string): Promise<string | undefined> {
  const output = await runGitRevParse(
    ['rev-parse', '--path-format=absolute', '--git-dir', '--git-common-dir'],
    projectDir
  )
  if (!output) return undefined

  const lines = output.trim().split('\n')
  if (lines.length < 2) return undefined
  const [gitDir, commonDir] = lines

  if (gitDir === commonDir) return undefined // main worktree itself, not linked
  if (path.basename(commonDir) !== '.git') return undefined // unexpected shape — don't guess

  return path.dirname(commonDir)
}

/**
 * Resolve the Sidekick paths for a given project directory.
 */
export async function resolveSidekickPaths(
  projectDir: string,
  resolvedFrom: ProjectDirSource,
  homeDir?: string
): Promise<SidekickPaths> {
  const stateRoot = projectStateDir(projectDir, homeDir)
  const stateRootExists = existsSync(stateRoot)
  const stateRootHasState = stateRootHoldsState(stateRoot)
  const logsDir = path.join(stateRoot, 'logs')

  const paths: SidekickPaths = {
    projectDir,
    resolvedFrom,
    encodedId: encodeProjectPath(projectDir),
    stateRoot,
    stateRootExists,
    stateRootHasState,
    effectiveStateRoot: stateRoot, // placeholder; finalized below once main-worktree candidate (if any) is known
    effectiveLogsDir: logsDir, // ditto
    logsDir,
    sessionsDir: path.join(stateRoot, 'sessions'),
    stateDir: path.join(stateRoot, 'state'),
    configDir: path.join(projectDir, '.sidekick'),
    userRoot: userSidekickRoot(homeDir),
  }

  // Gated on the LOCAL LOGS check specifically, not on stateRootHasState. The two
  // effective-fields below have different needs: effectiveStateRoot only needs a
  // candidate when !stateRootHasState, but effectiveLogsDir needs one whenever local
  // logs/ lacks a rotated file — which can be true even while stateRootHasState is
  // true (a non-empty sessions/ with an empty logs/). Since !stateRootHasState always
  // implies !hasRotatedLog(logsDir) (it's one of the two disjuncts), gating on the
  // logs check alone is the single condition that covers both consumers; gating on
  // stateRootHasState instead would silently skip the lookup in exactly the
  // sessions-only case effectiveLogsDir needs it for.
  if (!hasRotatedLog(logsDir)) {
    const mainWorktreeRoot = await resolveMainWorktreeRoot(projectDir)
    if (mainWorktreeRoot) {
      const mainWorktreeStateRoot = projectStateDir(mainWorktreeRoot, homeDir)
      paths.mainWorktreeRoot = mainWorktreeRoot
      paths.mainWorktreeStateRoot = mainWorktreeStateRoot
      paths.mainWorktreeStateRootExists = existsSync(mainWorktreeStateRoot)
      paths.mainWorktreeStateRootHasState = stateRootHoldsState(mainWorktreeStateRoot)
    }
  }

  paths.effectiveStateRoot =
    stateRootHasState || !paths.mainWorktreeStateRootHasState ? stateRoot : (paths.mainWorktreeStateRoot as string)

  // Resolved separately from effectiveStateRoot: a root can hold state (non-empty
  // sessions/) while having no aggregate logs, so asking about logs must test logs.
  paths.effectiveLogsDir = hasRotatedLog(logsDir)
    ? logsDir
    : paths.mainWorktreeStateRoot && hasRotatedLog(path.join(paths.mainWorktreeStateRoot, 'logs'))
      ? path.join(paths.mainWorktreeStateRoot, 'logs')
      : logsDir

  return paths
}

/**
 * Annotate a state-root value with its true status.
 *
 * Three outcomes, not two: "absent" and "present but empty" are different
 * diagnoses, and the second is the common one — the logging bootstrap creates
 * `<stateRoot>/logs/` on the first hook that fires in any project root, so a
 * worktree accumulates an empty state root without ever holding state.
 */
function annotateState(dir: string, exists: boolean, hasState: boolean): string {
  if (hasState) return dir
  if (!exists) return `${dir}    (DOES NOT EXIST — no state has been written for this project root)`
  return `${dir}    (EMPTY — no logs or sessions here; see effectiveStateRoot / effectiveLogsDir)`
}

const LEGEND = `
stateRoot is where state for the resolved project root WOULD go. effectiveStateRoot is
where state is actually written right now. They differ exactly when you are standing in
a worktree whose parent session owns the state.

Prefer effectiveLogsDir over composing a root with /logs: a root can hold state (a
non-empty sessions/) while having no aggregate logs, so a logs consumer must ask about
logs specifically.

stateRootExists is NOT a useful test - any hook firing once creates <stateRoot>/logs/,
so it is true for every worktree ever touched. Use stateRootHasState instead. When
nothing holds state and there is no main-worktree candidate, effectiveStateRoot falls
back to stateRoot even though it may be empty or absent, so check stateRootHasState
when you need certainty.
`

/**
 * Render Sidekick paths as aligned human-readable `key: value` lines.
 */
function renderText(paths: SidekickPaths): string {
  const lines: [string, string][] = [
    ['projectDir', paths.projectDir],
    ['resolvedFrom', paths.resolvedFrom],
    ['encodedId', paths.encodedId],
    ['stateRoot', annotateState(paths.stateRoot, paths.stateRootExists, paths.stateRootHasState)],
    ['effectiveStateRoot', paths.effectiveStateRoot],
    ['effectiveLogsDir', paths.effectiveLogsDir],
    ['logsDir', paths.logsDir],
    ['sessionsDir', paths.sessionsDir],
    ['stateDir', paths.stateDir],
    ['configDir', paths.configDir],
    ['userRoot', paths.userRoot],
  ]

  if (paths.mainWorktreeRoot && paths.mainWorktreeStateRoot !== undefined) {
    lines.push(['mainWorktreeRoot', paths.mainWorktreeRoot])
    lines.push([
      'mainWorktreeStateRoot',
      annotateState(
        paths.mainWorktreeStateRoot,
        Boolean(paths.mainWorktreeStateRootExists),
        Boolean(paths.mainWorktreeStateRootHasState)
      ),
    ])
  }

  const maxKeyLength = Math.max(...lines.map(([key]) => key.length))
  const body = lines.map(([key, value]) => `${key.padEnd(maxKeyLength)}: ${value}`).join('\n')
  return body + '\n' + LEGEND
}

/**
 * Print a single field's bare value (no label, no JSON) for scripting, e.g.
 * `STATE_DIR=$(sidekick paths --field=effectiveStateRoot)`.
 *
 * An unknown key or a key that's omitted in the current context (the
 * `mainWorktree*` trio outside a linked worktree) exits non-zero with a
 * message on stderr and prints NOTHING to stdout — a silent empty value here
 * would become `STATE_DIR=""` downstream, exactly the silent-wrong-answer
 * failure this command exists to eliminate.
 */
function renderField(field: string, paths: SidekickPaths, stdout: Writable, stderr: Writable): PathsCommandResult {
  if (!FIELD_KEYS.includes(field as keyof SidekickPaths)) {
    stderr.write(`Error: unknown --field "${field}". Valid fields: ${FIELD_KEYS.join(', ')}.\n`)
    return { exitCode: 1, output: '' }
  }

  const value = paths[field as keyof SidekickPaths]
  if (value === undefined) {
    stderr.write(
      `Error: --field "${field}" is not available in this context (mainWorktree* fields only apply inside a linked git worktree whose own logs/ has no rotated log file).\n`
    )
    return { exitCode: 1, output: '' }
  }

  const text = `${value}\n`
  stdout.write(text)
  return { exitCode: 0, output: text }
}

/**
 * Handle the paths CLI command.
 *
 * Prints the resolved Sidekick paths (project dir, encoded id, state root,
 * effective state root, logs/sessions/state dirs, project config dir, and
 * user root) for the current project, plus enough diagnostic context
 * (resolvedFrom, stateRootExists, and a main-worktree candidate when
 * relevant) that a wrong answer is visibly wrong rather than silently
 * plausible. `--field=<key>` prints a single bare value for scripting.
 */
export async function handlePathsCommand(
  logger: Logger,
  stdout: Writable,
  stderr: Writable,
  options: PathsCommandOptions = {}
): Promise<PathsCommandResult> {
  if (options.help) {
    stdout.write(USAGE_TEXT)
    return { exitCode: 0, output: '' }
  }

  const format = options.format ?? 'text'

  if (options.field !== undefined && format === 'json') {
    stderr.write('Error: --field cannot be combined with --json / --format=json.\n')
    return { exitCode: 1, output: '' }
  }

  const { projectDir, resolvedFrom } = resolveProjectDir(options)
  const paths = await resolveSidekickPaths(projectDir, resolvedFrom, options.homeDir)

  logger.debug('Resolved Sidekick paths', { paths })

  if (options.field !== undefined) {
    return renderField(options.field, paths, stdout, stderr)
  }

  if (format === 'json') {
    const json = JSON.stringify(paths, null, 2)
    stdout.write(json + '\n')
    return { exitCode: 0, output: json }
  }

  const text = renderText(paths)
  stdout.write(text)
  return { exitCode: 0, output: text }
}
