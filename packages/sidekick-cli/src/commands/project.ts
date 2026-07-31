/**
 * Project CLI Command
 *
 * Manages the user-scope hidden-project list:
 *   - project hide [path]     Disable Sidekick in a project
 *   - project unhide [path]   Re-enable Sidekick in a project
 *   - project list            Show hidden projects and this project's status
 *   - project status          Report whether THIS project is hidden, and why
 *
 * Exists so nobody has to hand-edit `~/.sidekick/hidden-projects.yaml`. Always
 * writes user scope: a hidden list stored in a project's own config would be
 * both self-defeating (it puts Sidekick files in the repo you are excluding) and
 * inert (`isProjectHidden` reads user scope only).
 *
 * @see packages/sidekick-core/src/hidden-projects.ts
 * @see docs/design/HIDDEN-PROJECTS.md
 */

import path from 'node:path'
import type { Writable } from 'node:stream'
import type { AssetResolver, Logger } from '@sidekick/core'
import {
  hideProject,
  isProjectHidden,
  readHiddenProjectPaths,
  resolveHome,
  resolveMainWorktreeRoot,
  toErrorMessage,
  unhideProject,
} from '@sidekick/core'

export interface ProjectCommandOptions {
  format?: 'json' | 'text'
  assets?: AssetResolver
  homeDir?: string
}

export interface ProjectCommandResult {
  exitCode: number
  output: string
}

/** Write `text` (or `json` when --format=json) and return a result. */
function emit(
  stdout: Writable,
  options: ProjectCommandOptions,
  text: string,
  json: unknown,
  exitCode = 0
): ProjectCommandResult {
  const output = options.format === 'json' ? JSON.stringify(json, null, 2) : text
  stdout.write(output + '\n')
  return { exitCode, output }
}

function fail(stdout: Writable, options: ProjectCommandOptions, message: string): ProjectCommandResult {
  return emit(stdout, options, `Error: ${message}`, { error: message }, 1)
}

/**
 * Expand a leading `~` against `homeDir`.
 *
 * The matcher in `@sidekick/core` expands `~` when it *reads* the list, so a
 * literal `~/src/client` that reaches disk unexpanded is silently inert. But the
 * expansion has to happen before the absolute-path test below, not after: `~/x`
 * is not an absolute path, so an unexpanded tilde falls through to
 * `path.resolve(projectRoot, '~/x')` and gets stored as
 * `<projectRoot>/~/x` — a directory that does not exist, reported as a success.
 *
 * `~user` is deliberately NOT expanded: resolving another user's home needs the
 * password database, and `canonicalizePath` in core does not expand it either.
 * Leaving it alone keeps write and match agreeing on what the string means.
 */
function expandTilde(input: string, homeDir: string): string {
  if (input === '~') return homeDir
  if (input.startsWith('~/') || input.startsWith(`~${path.sep}`)) return path.join(homeDir, input.slice(2))
  return input
}

/**
 * Resolve the target path for hide/unhide: an explicit argument, else the
 * current project root. Relative arguments resolve against the project root so
 * `sidekick project hide ../sibling` behaves as typed.
 *
 * `arg` is typed `string | number` because that is what the CLI actually
 * delivers: yargs-parser converts numeric positionals, so `sidekick project hide
 * 0` arrives as the NUMBER 0 and `hide 123` as the number 123. A falsy test
 * (`if (!arg)`) treats the former as "no argument given" and hides the CURRENT
 * repository instead of the path the user named; a `as string` cast makes the
 * latter throw inside `path.isAbsolute`. Convert, never assert.
 */
function resolveTarget(arg: string | number | undefined, projectRoot: string, homeDir: string | undefined): string {
  if (arg === undefined || arg === null) return projectRoot
  const raw = String(arg).trim()
  if (raw === '') return projectRoot

  const expanded = expandTilde(raw, resolveHome(homeDir))
  return path.isAbsolute(expanded) ? path.normalize(expanded) : path.resolve(projectRoot, expanded)
}

/**
 * What hide/unhide should actually operate on, once git has had its say.
 *
 * Worktree matching in `isProjectHidden` is one-directional: an entry for a main
 * repository covers its linked worktrees, but an entry for a worktree covers
 * neither the main checkout nor its siblings. So hiding from inside a worktree —
 * which this project's own AGENTS.md mandates as the normal way to work — would
 * record the one path that hides the least, while the success message promises
 * that "subdirectories and git worktrees of this path are hidden too".
 *
 * Storing the main repository root instead makes the promise true. Because that
 * is not the path the user typed, {@link TargetResolution.redirected} exists so
 * the caller can say so out loud; a silent rewrite of the user's argument is its
 * own surprise.
 */
interface TargetResolution {
  /** The path to store / remove — the main repository root for a linked worktree. */
  path: string
  /** The path the user actually named (or the project root). */
  requested: string
  /** True when `path` differs from `requested` and the user must be told. */
  redirected: boolean
  /** Set when git could not be asked; `path` falls back to `requested`. */
  warning?: string
}

/**
 * Redirect a linked worktree to its main repository root.
 *
 * On `unresolved` (git missing, wedged, or unreadable) we store what the user
 * asked for and warn. This is NOT the fail-closed case from ruling 1(i): that
 * governs the *verdict* for one project, where guessing "visible" runs Sidekick
 * in a repo the user opted out of. Here the user is explicitly hiding something,
 * so the recorded entry always hides at least the path they named; the only loss
 * is the extra coverage a redirect would have added, and the warning says so.
 */
function resolveStorageTarget(requested: string): TargetResolution {
  const resolution = resolveMainWorktreeRoot(requested)

  if (resolution.kind === 'linked-worktree' && resolution.mainWorktreeRoot !== requested) {
    return { path: resolution.mainWorktreeRoot, requested, redirected: true }
  }

  if (resolution.kind === 'unresolved') {
    return {
      path: requested,
      requested,
      redirected: false,
      warning:
        `Could not ask git whether this is a linked worktree (${resolution.error}). ` +
        `Recording the path as given; if it IS a worktree, its main repository and sibling ` +
        `worktrees are not covered.`,
    }
  }

  return { path: requested, requested, redirected: false }
}

/** The lines explaining a worktree redirect, for text output. */
function worktreeRedirectNote(resolved: TargetResolution): string[] {
  return [
    `Note: ${resolved.requested} is a linked git worktree.`,
    `      Recorded its main repository instead: ${resolved.path}`,
    '      (that covers the main checkout and every worktree of it — an entry for',
    '       the worktree alone would have covered neither.)',
    '',
  ]
}

// =============================================================================
// hide / unhide
// =============================================================================

function handleHide(
  args: (string | number)[],
  projectRoot: string,
  logger: Logger,
  stdout: Writable,
  options: ProjectCommandOptions
): ProjectCommandResult {
  const requested = resolveTarget(args[0], projectRoot, options.homeDir)
  const resolved = resolveStorageTarget(requested)
  const target = resolved.path

  try {
    const result = hideProject(target, { homeDir: options.homeDir, assets: options.assets, logger })

    const preamble: string[] = []
    if (resolved.warning) preamble.push(`⚠ ${resolved.warning}`, '')
    if (resolved.redirected) preamble.push(...worktreeRedirectNote(resolved))

    if (!result.changed) {
      return emit(stdout, options, [...preamble, `Already hidden: ${target}`].join('\n'), {
        hidden: true,
        changed: false,
        path: target,
        requestedPath: requested,
        redirected: resolved.redirected,
        warning: resolved.warning,
      })
    }

    logger.info('Project hidden', { path: target, requestedPath: requested, filePath: result.filePath })
    return emit(
      stdout,
      options,
      [
        ...preamble,
        `Hidden: ${target}`,
        '',
        'Sidekick is now disabled here: no daemon is started or contacted, hooks',
        'no-op, and the statusline drops its title, summary, persona and log tokens',
        '(everything it can compute locally still renders).',
        '',
        'Subdirectories and git worktrees of this path are hidden too.',
        `Undo with: sidekick project unhide ${target}`,
      ].join('\n'),
      {
        hidden: true,
        changed: true,
        path: target,
        requestedPath: requested,
        redirected: resolved.redirected,
        warning: resolved.warning,
        hiddenPaths: result.paths,
        filePath: result.filePath,
      }
    )
  } catch (err) {
    return fail(stdout, options, toErrorMessage(err))
  }
}

function handleUnhide(
  args: (string | number)[],
  projectRoot: string,
  logger: Logger,
  stdout: Writable,
  options: ProjectCommandOptions
): ProjectCommandResult {
  const requested = resolveTarget(args[0], projectRoot, options.homeDir)
  const writeOptions = { homeDir: options.homeDir, assets: options.assets, logger }

  try {
    let target = requested
    let result = unhideProject(target, writeOptions)
    let redirected = false

    // Hide redirects a linked worktree to its main repository, so unhide has to
    // follow — otherwise `hide` and `unhide` run from the same directory are not
    // inverses. Tried only AFTER the literal path failed to match, so a
    // hand-written entry for the worktree itself is still removable by name.
    if (!result.changed) {
      const resolution = resolveMainWorktreeRoot(requested)
      if (resolution.kind === 'linked-worktree' && resolution.mainWorktreeRoot !== requested) {
        const retry = unhideProject(resolution.mainWorktreeRoot, writeOptions)
        if (retry.changed) {
          target = resolution.mainWorktreeRoot
          result = retry
          redirected = true
        }
      }
    }

    if (!result.changed) {
      // Distinguish "wasn't in the list" from "still hidden via a parent entry"
      // — otherwise unhide looks broken when a parent directory is the entry.
      const verdict = isProjectHidden(target, { homeDir: options.homeDir, logger })
      const text = verdict.hidden
        ? [
            `Not an entry in the hidden list: ${target}`,
            `But it is still hidden via ${verdict.match} match on: ${verdict.matchedPath}`,
            `Unhide that instead: sidekick project unhide ${verdict.matchedPath}`,
          ].join('\n')
        : `Not hidden: ${target}`
      return emit(stdout, options, text, {
        hidden: verdict.hidden,
        changed: false,
        path: target,
        requestedPath: requested,
        matchedPath: verdict.matchedPath,
        match: verdict.match,
      })
    }

    // Removing an entry is not the same as becoming visible. The list is a list
    // of roots, so unhiding `/a/b/c` leaves a hidden `/a/b` in force — and
    // `hidden: false` is the machine-readable field a script trusts. Ask, do not
    // assume; the no-change branch above already goes to this trouble.
    const verdict = isProjectHidden(requested, { homeDir: options.homeDir, logger })

    const lines: string[] = []
    if (redirected) {
      lines.push(`Note: ${requested} is a linked git worktree; its main repository held the entry.`, '')
    }
    lines.push(`Unhidden: ${target}`)
    if (verdict.hidden && verdict.matchedPath) {
      lines.push(
        `⚠ Still hidden via ${verdict.match} match on: ${verdict.matchedPath}`,
        `  Unhide that too: sidekick project unhide ${verdict.matchedPath}`
      )
    } else if (verdict.hidden) {
      lines.push(`⚠ Still treated as hidden: ${verdict.error ?? 'reason unknown'}`)
    }

    logger.info('Project unhidden', {
      path: target,
      requestedPath: requested,
      filePath: result.filePath,
      stillHidden: verdict.hidden,
    })
    return emit(stdout, options, lines.join('\n'), {
      hidden: verdict.hidden,
      changed: true,
      path: target,
      requestedPath: requested,
      redirected,
      matchedPath: verdict.matchedPath,
      match: verdict.match,
      hiddenPaths: result.paths,
      filePath: result.filePath,
    })
  } catch (err) {
    return fail(stdout, options, toErrorMessage(err))
  }
}

// =============================================================================
// list / status
// =============================================================================

function handleList(
  projectRoot: string,
  logger: Logger,
  stdout: Writable,
  options: ProjectCommandOptions
): ProjectCommandResult {
  const { paths, intact, error } = readHiddenProjectPaths({ homeDir: options.homeDir, logger })
  const verdict = isProjectHidden(projectRoot, { homeDir: options.homeDir, logger })

  const lines: string[] = []
  if (error) {
    // The two failure modes fall in OPPOSITE directions and must not share a
    // sentence: an unreadable list disables hiding machine-wide, whereas a
    // dropped entry leaves every surviving entry in force — which this command
    // then prints two lines further down. Announcing "nothing is hidden" above a
    // list of hidden projects is a contradiction on one screen.
    lines.push(
      `⚠ ${error}`,
      intact
        ? '  The entries below are unaffected and still apply.'
        : '  Treating all projects as NOT hidden until this is fixed.',
      ''
    )
  }

  if (paths.length === 0) {
    lines.push('No hidden projects.')
  } else {
    lines.push('Hidden projects:')
    for (const p of paths) {
      lines.push(`  ${p}`)
    }
  }

  lines.push('')
  lines.push(
    verdict.hidden
      ? `This project (${projectRoot}) is HIDDEN — ${verdict.match} match on ${verdict.matchedPath}`
      : `This project (${projectRoot}) is not hidden.`
  )

  return emit(stdout, options, lines.join('\n'), {
    hiddenPaths: paths,
    error,
    current: { path: projectRoot, hidden: verdict.hidden, matchedPath: verdict.matchedPath, match: verdict.match },
  })
}

function handleStatus(
  projectRoot: string,
  logger: Logger,
  stdout: Writable,
  options: ProjectCommandOptions
): ProjectCommandResult {
  const verdict = isProjectHidden(projectRoot, { homeDir: options.homeDir, logger })

  const text = verdict.hidden
    ? [
        `HIDDEN: ${projectRoot}`,
        `  matched: ${verdict.matchedPath} (${verdict.match})`,
        '  Sidekick starts no daemon here and hooks no-op.',
        `  Undo with: sidekick project unhide ${verdict.matchedPath}`,
      ].join('\n')
    : `Not hidden: ${projectRoot}`

  return emit(stdout, options, text, {
    path: projectRoot,
    hidden: verdict.hidden,
    matchedPath: verdict.matchedPath,
    match: verdict.match,
    error: verdict.error,
  })
}

// =============================================================================
// help + router
// =============================================================================

function showProjectHelp(stdout: Writable): ProjectCommandResult {
  const helpText = `Usage: sidekick project <subcommand> [path] [options]

Manage the projects where Sidekick is disabled ("hidden").

Subcommands:
  hide [path]     Disable Sidekick in a project (default: this project)
  unhide [path]   Re-enable Sidekick in a project (default: this project)
  list            List all hidden projects and this project's status
  status          Report whether this project is hidden, and why

Options:
  --format=json   Machine-readable output

What hiding does:
  - No daemon is started or contacted — no spawn, no socket, no IPC
  - Hooks no-op immediately and return "nothing to say"
  - The statusline still renders, minus title, summary, persona and logs
  - Explicit commands (config, doctor, sessions, persona list) keep working

Matching:
  Subdirectories of a hidden path are hidden. Git worktrees of a hidden
  repository are hidden. '~' is expanded, symlinks are resolved, trailing
  slashes are ignored, and case is folded on macOS/Windows.

  Hiding from inside a linked git worktree records the worktree's MAIN
  repository, so every worktree of it is covered. You are told when that
  happens.

Storage:
  Always user scope: ~/.sidekick/hidden-projects.yaml, a file of its own.
  Nothing is written into the hidden repository itself.

Examples:
  sidekick project hide
  sidekick project hide ~/src/work/client-repo
  sidekick project unhide ~/src/work/client-repo
  sidekick project list
  sidekick project status --format=json
`
  stdout.write(helpText)
  return { exitCode: 0, output: '' }
}

/**
 * Handle the `sidekick project` command.
 *
 * Explicitly invoked, so it works normally even inside a hidden project —
 * hiding governs Sidekick's automatic behaviour, not the user's deliberate
 * commands. Unhiding from inside a hidden project would otherwise be
 * impossible.
 */
export function handleProjectCommand(
  subcommand: string | undefined,
  args: (string | number)[],
  projectRoot: string,
  logger: Logger,
  stdout: Writable,
  options: ProjectCommandOptions
): ProjectCommandResult {
  switch (subcommand) {
    case 'hide':
      return handleHide(args, projectRoot, logger, stdout, options)

    case 'unhide':
      return handleUnhide(args, projectRoot, logger, stdout, options)

    case 'list':
      return handleList(projectRoot, logger, stdout, options)

    case 'status':
      return handleStatus(projectRoot, logger, stdout, options)

    case 'help':
    case '--help':
    case '-h':
      return showProjectHelp(stdout)

    case undefined:
      stdout.write('Error: project command requires a subcommand\n\n')
      showProjectHelp(stdout)
      return { exitCode: 1, output: '' }

    default:
      stdout.write(`Error: Unknown project subcommand: ${subcommand}\n\n`)
      showProjectHelp(stdout)
      return { exitCode: 1, output: '' }
  }
}
