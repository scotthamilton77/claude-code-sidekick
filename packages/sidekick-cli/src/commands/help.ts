/**
 * Command Roster and `--help` Registry
 *
 * Two things live here because they must not be able to drift apart: the list
 * of commands {@link routeCommand} dispatches, and the help each one answers
 * with.
 *
 * Before this module, every command decided for itself what `--help` meant.
 * Most converted it into a `'--help'` subcommand or passed a `help` flag to
 * their handler; `ui` and `doctor` never looked at it at all, so
 * `sidekick ui --help` started a real Vite dev server on port 3000 and
 * `sidekick doctor --help` ran the full live health check — spawning hooks and
 * probing daemon liveness — to answer a question about usage. Per-command fixes
 * would have left the next command added to the router equally free to be
 * wrong, so the decision is made in one place instead.
 *
 * The chain that makes a new command hard to get wrong:
 *
 *  1. {@link routeCommand} rejects anything not in {@link COMMAND_NAMES} up
 *     front, so a new command must be registered here to run at all.
 *  2. {@link COMMAND_HELP} is a `Record<CommandName, …>`, so registering a name
 *     without help is a compile error.
 *  3. `cli-help.test.ts` enumerates {@link COMMAND_NAMES} and asserts each one
 *     answers `--help` with usage text and no side effects, so a registered but
 *     hollow entry fails the build.
 *
 * @see ../cli.ts routeCommand — the single caller
 */

import type { Writable } from 'node:stream'

import type { Logger } from '@sidekick/core'

/**
 * Every command `sidekick` dispatches.
 *
 * The router's source of truth, not a parallel copy of it: an unrecognized
 * command is rejected against this list before dispatch, which is what forces a
 * newly added command through the help registry below.
 */
export const COMMAND_NAMES = [
  'hook',
  'persona',
  'config',
  'project',
  'sessions',
  'paths',
  'daemon',
  'statusline',
  'dev-mode',
  'ui',
  'setup',
  'install',
  'doctor',
  'uninstall',
] as const

export type CommandName = (typeof COMMAND_NAMES)[number]

const COMMAND_NAME_SET: ReadonlySet<string> = new Set<string>(COMMAND_NAMES)

/** Narrow a raw argv token to a command this CLI actually dispatches. */
export function isCommandName(value: string | undefined): value is CommandName {
  return value !== undefined && COMMAND_NAME_SET.has(value)
}

/** What a help renderer is handed. Nothing here is read unless help is being rendered. */
export interface HelpContext {
  projectRoot: string
  logger: Logger
  stdout: Writable
  stderr: Writable
}

/**
 * Either the usage text itself, or a delegate for the commands whose handler
 * already owns hand-written usage text worth more than anything generated.
 *
 * Delegating rather than re-exporting those strings keeps this registry from
 * duplicating text it does not own — three of those handlers
 * (`config`, `dev-mode`, `statusline`) belong to other work in flight — and
 * guarantees the output is byte-for-byte what it was before the chokepoint
 * existed. A delegate must render help and nothing else.
 */
type HelpRenderer = string | ((ctx: HelpContext) => Promise<void>)

/**
 * `hook` renders this from two places: here for `sidekick hook --help`, and
 * from the router when the hook name is missing entirely.
 */
export const HOOK_HELP_TEXT = `Usage: sidekick hook <hook-name>

Execute a Claude Code hook and output the response in Claude Code format.

Hook Names (kebab-case or PascalCase):
  session-start       Session started (startup, resume, clear, compact)
  session-end         Session ended (notification only)
  user-prompt-submit  User submitted a prompt
  pre-tool-use        Before a tool is executed
  post-tool-use       After a tool is executed
  stop                Claude is about to stop
  pre-compact         Before transcript compaction

Examples:
  echo '{"session_id":"abc"}' | sidekick hook session-start
  npx @sidekick/cli hook user-prompt-submit
`

const UNINSTALL_HELP_TEXT = `Usage: sidekick uninstall [options]

Remove sidekick from user and/or project scope (plugin, hooks, settings, data).

Options:
  --force                  Skip confirmation prompts
  --dry-run                Show what would be removed without acting
  --scope=<user|project>   Limit uninstall to a specific scope
  --help, -h               Show this help message

Examples:
  sidekick uninstall
  sidekick uninstall --dry-run
  sidekick uninstall --force --scope=project
`

const UI_HELP_TEXT = `Usage: sidekick ui [options]

Launch the Sidekick web monitoring UI. Runs in the foreground until stopped
with Ctrl+C, and opens a browser window unless told not to.

Options:
  --port=<n>          Port to listen on (default: 3000)
  --host=<host>       Host to bind to (default: localhost)
  --no-open           Do not open a browser window
  --help, -h          Show this help message

Examples:
  sidekick ui
  sidekick ui --port=4000
  sidekick ui --host=0.0.0.0 --no-open
`

/**
 * The check names are spelled out rather than derived from `DOCTOR_CHECK_NAMES`
 * so that rendering help never imports the doctor module. That module pulls in
 * the whole setup tree, and this registry is reached on every CLI invocation —
 * including `statusline`, which Claude Code re-renders continuously.
 */
const DOCTOR_HELP_TEXT = `Usage: sidekick doctor [options]

Check Sidekick health and report what needs attention. Read-only unless --fix
is given.

Options:
  --fix               Auto-repair the issues that are safely fixable
  --only=<checks>     Run only specific checks (comma-separated)
                      Valid checks: api-keys, statusline, gitignore, plugin,
                                    liveness, zombies, auto-config, shell-alias,
                                    llm-config, legacy-config, legacy-state,
                                    build-identity, session-summary, hidden
  --help, -h          Show this help message

Examples:
  sidekick doctor
  sidekick doctor --fix
  sidekick doctor --only=liveness
  sidekick doctor --only=plugin,liveness
`

/**
 * Help for every command. Adding a name to {@link COMMAND_NAMES} without an
 * entry here does not compile.
 */
const COMMAND_HELP: Record<CommandName, HelpRenderer> = {
  hook: HOOK_HELP_TEXT,
  uninstall: UNINSTALL_HELP_TEXT,
  ui: UI_HELP_TEXT,
  doctor: DOCTOR_HELP_TEXT,

  persona: async ({ projectRoot, logger, stdout }) => {
    const { handlePersonaCommand } = await import('./persona.js')
    await handlePersonaCommand('--help', [], projectRoot, logger, stdout, {})
  },

  config: async ({ projectRoot, logger, stdout }) => {
    const { handleConfigCommand } = await import('./config.js')
    handleConfigCommand('--help', [], projectRoot, logger, stdout, {})
  },

  project: async ({ projectRoot, logger, stdout }) => {
    const { handleProjectCommand } = await import('./project.js')
    handleProjectCommand('--help', [], projectRoot, logger, stdout, {})
  },

  sessions: async ({ projectRoot, logger, stdout }) => {
    const { handleSessionsCommand } = await import('./sessions.js')
    await handleSessionsCommand(projectRoot, logger, stdout, { help: true })
  },

  paths: async ({ logger, stdout, stderr }) => {
    const { handlePathsCommand } = await import('./paths.js')
    await handlePathsCommand(logger, stdout, stderr, { help: true })
  },

  daemon: async ({ projectRoot, logger, stdout }) => {
    const { handleDaemonCommand } = await import('./daemon.js')
    await handleDaemonCommand('--help', projectRoot, logger, stdout, {})
  },

  statusline: async ({ projectRoot, logger, stdout }) => {
    const { handleStatuslineCommand } = await import('./statusline.js')
    await handleStatuslineCommand(projectRoot, logger, stdout, { help: true })
  },

  'dev-mode': async ({ projectRoot, logger, stdout }) => {
    const { handleDevModeCommand } = await import('./dev-mode.js')
    await handleDevModeCommand('--help', projectRoot, logger, stdout, {})
  },

  setup: async ({ projectRoot, logger, stdout }) => {
    const { handleSetupCommand } = await import('./setup.js')
    await handleSetupCommand(projectRoot, logger, stdout, { help: true })
  },

  // `install` is an alias for `setup`, so it answers with setup's usage.
  install: async (ctx) => {
    const { handleSetupCommand } = await import('./setup.js')
    await handleSetupCommand(ctx.projectRoot, ctx.logger, ctx.stdout, { help: true })
  },
}

/**
 * Write `command`'s usage text to `ctx.stdout`.
 *
 * Returns the text when this registry holds it, and an empty string when a
 * handler wrote it — matching the existing router convention that a branch
 * whose handler writes directly reports an empty `stdout`.
 */
export async function renderCommandHelp(command: CommandName, ctx: HelpContext): Promise<string> {
  const renderer = COMMAND_HELP[command]

  if (typeof renderer === 'string') {
    ctx.stdout.write(renderer)
    return renderer
  }

  await renderer(ctx)
  return ''
}
