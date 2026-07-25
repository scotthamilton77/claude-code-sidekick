/**
 * Project CLI Command
 *
 * Manages the user-scope hidden-project list:
 *   - project hide [path]     Disable Sidekick in a project
 *   - project unhide [path]   Re-enable Sidekick in a project
 *   - project list            Show hidden projects and this project's status
 *   - project status          Report whether THIS project is hidden, and why
 *
 * Exists so nobody has to hand-edit `~/.sidekick/core.yaml`. Always writes user
 * scope: a hidden list stored in a project's own config would be both
 * self-defeating (it puts Sidekick files in the repo you are excluding) and
 * inert (`isProjectHidden` reads user scope only).
 *
 * @see packages/sidekick-core/src/hidden-projects.ts
 * @see docs/design/HIDDEN-PROJECTS.md
 */

import path from 'node:path'
import type { Writable } from 'node:stream'
import type { AssetResolver, Logger } from '@sidekick/core'
import { hideProject, isProjectHidden, readHiddenProjectPaths, toErrorMessage, unhideProject } from '@sidekick/core'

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
 * Resolve the target path for hide/unhide: an explicit argument, else the
 * current project root. Relative arguments resolve against the project root so
 * `sidekick project hide ../sibling` behaves as typed.
 */
function resolveTarget(arg: string | undefined, projectRoot: string): string {
  if (!arg) return projectRoot
  return path.isAbsolute(arg) ? path.normalize(arg) : path.resolve(projectRoot, arg)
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
  const target = resolveTarget(args[0] as string | undefined, projectRoot)

  try {
    const result = hideProject(target, { homeDir: options.homeDir, assets: options.assets, logger })

    if (!result.changed) {
      return emit(stdout, options, `Already hidden: ${target}`, { hidden: true, changed: false, path: target })
    }

    logger.info('Project hidden', { path: target, filePath: result.filePath })
    return emit(
      stdout,
      options,
      [
        `Hidden: ${target}`,
        '',
        'Sidekick is now disabled here: no daemon is started or contacted, hooks',
        'no-op, and the statusline drops its title, summary, persona and log tokens',
        '(everything it can compute locally still renders).',
        '',
        'Subdirectories and git worktrees of this path are hidden too.',
        `Undo with: sidekick project unhide ${target}`,
      ].join('\n'),
      { hidden: true, changed: true, path: target, hiddenPaths: result.paths, filePath: result.filePath }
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
  const target = resolveTarget(args[0] as string | undefined, projectRoot)

  try {
    const result = unhideProject(target, { homeDir: options.homeDir, assets: options.assets, logger })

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
        matchedPath: verdict.matchedPath,
        match: verdict.match,
      })
    }

    logger.info('Project unhidden', { path: target, filePath: result.filePath })
    return emit(stdout, options, `Unhidden: ${target}`, {
      hidden: false,
      changed: true,
      path: target,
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
  const { paths, error } = readHiddenProjectPaths({ homeDir: options.homeDir, logger })
  const verdict = isProjectHidden(projectRoot, { homeDir: options.homeDir, logger })

  const lines: string[] = []
  if (error) {
    lines.push(`⚠ ${error}`, '  Treating all projects as NOT hidden until this is fixed.', '')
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

Storage:
  Always user scope: ~/.sidekick/core.yaml under 'projects.hidden'.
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
