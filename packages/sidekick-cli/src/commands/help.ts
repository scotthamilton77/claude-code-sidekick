/**
 * Command Roster and `--help` Registry
 *
 * Two things live here because they must not be able to drift apart: the list
 * of commands {@link routeCommand} dispatches, and the help each one answers
 * with.
 *
 * Left to decide individually, commands did not agree: `sidekick ui --help`
 * started a real Vite dev server and `sidekick doctor --help` ran the full live
 * health check, because neither looked at the flag at all. Deciding it once
 * here is what stops the next command added to the router being wrong the same
 * way.
 *
 * What holds a new command to it:
 *
 *  1. {@link routeCommand} rejects anything not in {@link COMMAND_NAMES} before
 *     dispatch, so a new command must be registered here to run at all.
 *  2. {@link COMMAND_HELP} is a `Record<CommandName, …>`, so registering a name
 *     without help does not compile.
 *  3. `cli-help.test.ts` enumerates {@link COMMAND_NAMES} and asserts each entry
 *     answers with real usage text and writes no session state. The compiler
 *     accepts a hollow entry; that suite does not.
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

/**
 * An invocation that only asks how to use something: global usage, or one
 * command's usage. `undefined` means the invocation is real work.
 */
export type HelpRequest = { scope: 'global' } | { scope: 'command'; command: CommandName }

/**
 * Decide whether an invocation is a usage question, before anything acts on it.
 *
 * Two callers need this verdict and must not disagree about it. `routeCommand`
 * needs it to answer; `runCli` needs it *earlier*, because it writes per-session
 * state on both sides of the router — the session directory before, the CLI log
 * metrics after — and a usage question must not fabricate a session that never
 * ran. Deriving both from this one function is what keeps the state a help
 * request declines to write in step with the help it actually answers.
 *
 * An unrecognized command is deliberately not a help request even with `--help`
 * on it: `sidekick not-a-command --help` is an error, not usage.
 */
export function resolveHelpRequest(command: string | undefined, help: boolean | undefined): HelpRequest | undefined {
  if (!command || command === 'help') {
    return { scope: 'global' }
  }
  return help && isCommandName(command) ? { scope: 'command', command } : undefined
}

/** What a help renderer is handed. Nothing here is read unless help is being rendered. */
export interface HelpContext {
  projectRoot: string
  logger: Logger
  stdout: Writable
  stderr: Writable
}

/**
 * Either the usage text itself, or a delegate to the handler that already owns
 * hand-written usage for that command.
 *
 * Delegating rather than copying keeps this registry from duplicating text it
 * does not own, and keeps the output identical to what the handler prints on its
 * own help path. A delegate must render help and nothing else.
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
  post-compact        After transcript compaction
  subagent-start      A subagent started
  subagent-stop       A subagent is about to stop

Examples:
  echo '{"session_id":"abc"}' | sidekick hook session-start
  npx --yes @scotthamilton77/sidekick hook user-prompt-submit --project-dir=$CLAUDE_PROJECT_DIR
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
