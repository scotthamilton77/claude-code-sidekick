/**
 * `--help` contract for every command the CLI dispatches.
 *
 * Enumerated over COMMAND_NAMES rather than written out one command at a time,
 * so a command that does not exist yet is covered the moment it is registered.
 *
 * NOTHING HERE IS MOCKED. The assertion is precisely that the real command never
 * does its work — a handler module may well be imported and entered on its help
 * path, and that is fine — so a mock standing in for it would make a broken
 * command look fixed.
 *
 * @see ../commands/help.ts — the roster and the help registry
 */
import { Writable } from 'node:stream'
import { mkdtempSync, rmSync, readdirSync, type Dirent } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { describe, expect, test, beforeEach, afterEach } from 'vitest'

import { runCli, parseArgs } from '../cli'
import { COMMAND_NAMES, resolveHelpRequest } from '../commands/help'
import type { DoctorCheckName } from '../commands/setup/doctor'

class CollectingWritable extends Writable {
  data = ''

  _write(chunk: Buffer, _encoding: BufferEncoding, callback: (error?: Error | null) => void): void {
    this.data += chunk.toString()
    callback()
  }
}

/** Every path under `root`, relative and sorted. Missing directories read as empty. */
function listTree(root: string): string[] {
  const found: string[] = []

  const visit = (dir: string, prefix: string): void => {
    let entries: Dirent[]
    try {
      entries = readdirSync(dir, { withFileTypes: true, encoding: 'utf8' })
    } catch {
      return
    }
    for (const entry of entries) {
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name
      found.push(rel)
      if (entry.isDirectory()) visit(join(dir, entry.name), rel)
    }
  }

  visit(root, '')
  return found.sort()
}

/**
 * A help request must answer well inside this budget. `ui --help` used to spawn
 * a Vite dev server and then block until the server exited, so "did it return
 * promptly" is a real signal here, not incidental timing.
 */
const HELP_TIMEOUT_MS = 10_000

describe('--help contract', () => {
  let projectDir: string
  let homeDir: string

  beforeEach(() => {
    projectDir = mkdtempSync(join(tmpdir(), 'sidekick-help-project-'))
    homeDir = mkdtempSync(join(tmpdir(), 'sidekick-help-home-'))
  })

  afterEach(() => {
    rmSync(projectDir, { recursive: true, force: true })
    rmSync(homeDir, { recursive: true, force: true })
  })

  const runHelp = async (
    argv: string[],
    options: { enableFileLogging?: boolean } = {}
  ): Promise<{ exitCode: number; out: string }> => {
    const stdout = new CollectingWritable()
    const stderr = new CollectingWritable()
    const result = await runCli({
      argv,
      stdout,
      stderr,
      cwd: projectDir,
      homeDir,
      env: { HOME: homeDir },
      enableFileLogging: options.enableFileLogging ?? false,
    })
    return { exitCode: result.exitCode, out: stdout.data }
  }

  /**
   * Run with the three settings that let the state-directory defect ship
   * unnoticed: a real `--session-id`, file logging left on, and the user's state
   * directory — not just the project directory — inspected afterwards.
   */
  const runHelpForReal = (argv: string[], sessionId: string): Promise<{ exitCode: number; out: string }> =>
    runHelp([...argv, `--session-id=${sessionId}`], { enableFileLogging: true })

  describe.each(COMMAND_NAMES)('sidekick %s', (command) => {
    test(
      'answers --help with usage text and exits 0',
      async () => {
        const { exitCode, out } = await runHelp([command, '--help'])

        expect(exitCode).toBe(0)
        expect(out).toContain('Usage: sidekick')
      },
      HELP_TIMEOUT_MS
    )

    test(
      '-h is identical to --help',
      async () => {
        const long = await runHelp([command, '--help'])
        const short = await runHelp([command, '-h'])

        expect(short.exitCode).toBe(long.exitCode)
        expect(short.out).toBe(long.out)
      },
      HELP_TIMEOUT_MS
    )

    test(
      'names the command it is documenting',
      async () => {
        const { out } = await runHelp([command, '--help'])

        // `install` is an alias for `setup` and answers with setup's usage, so
        // it is the one command whose help legitimately names something else.
        const documented = command === 'install' ? 'setup' : command
        expect(out).toContain(`Usage: sidekick ${documented}`)
      },
      HELP_TIMEOUT_MS
    )

    test(
      'writes nothing into the project directory',
      async () => {
        const before = readdirSync(projectDir)
        await runHelp([command, '--help'])
        const after = readdirSync(projectDir)

        expect(after).toEqual(before)
      },
      HELP_TIMEOUT_MS
    )

    test(
      'help wins over flags that would otherwise do work, in any order',
      async () => {
        // Each of these drives a real, side-effecting mode of some command
        // (`--fix` repairs, `--force` skips confirmation, `--kill` SIGKILLs a
        // daemon). A help request must outrank all of them wherever it lands in
        // argv, so the orderings below put it first, last and interleaved, and
        // check `-h` in the same positions. Asserting equality with the plain
        // help output — rather than merely that some usage text appeared — is
        // what makes "outranks" mean the flags changed nothing at all.
        const baseline = await runHelp([command, '--help'])
        expect(baseline.exitCode).toBe(0)

        const orderings: string[][] = [
          ['--help', '--fix', '--force', '--kill'],
          ['--fix', '--help', '--force', '--kill'],
          ['--fix', '--force', '--help', '--kill'],
          ['--fix', '--force', '--kill', '--help'],
          ['-h', '--fix', '--force', '--kill'],
          ['--fix', '-h', '--force', '--kill'],
          ['--fix', '--force', '--kill', '-h'],
        ]

        for (const flags of orderings) {
          const argv = [command, ...flags]
          const { exitCode, out } = await runHelp(argv)
          expect(exitCode, `${argv.join(' ')} should exit 0`).toBe(0)
          expect(out, `${argv.join(' ')} should print the same help as ${command} --help`).toBe(baseline.out)
        }
      },
      HELP_TIMEOUT_MS
    )

    test(
      'answering help accrues no per-session state',
      async () => {
        // The defect this exists to catch: `--help` is answered inside
        // routeCommand, but runCli writes per-session state on both sides of it
        // — the session directory before, cli-log-metrics.json after — so
        // `sidekick doctor --help --session-id=X` used to leave sessions/X/
        // behind for a session that never ran.
        const sessionId = `help-probe-${command}`
        const { exitCode } = await runHelpForReal([command, '--help'], sessionId)
        expect(exitCode).toBe(0)

        const written = listTree(homeDir)
        expect(written.filter((p) => p.includes(sessionId))).toEqual([])
        expect(written.filter((p) => p.endsWith('cli-log-metrics.json'))).toEqual([])
      },
      HELP_TIMEOUT_MS
    )
  })

  test('every command in the roster is reachable through the router', async () => {
    // Guards the roster against holding a name the router does not dispatch:
    // such a name would answer help from the registry and then fail for real
    // use, which is a worse failure than never having been registered.
    for (const command of COMMAND_NAMES) {
      const { out } = await runHelp([command, '--help'])
      expect(out).not.toContain('Unknown command')
    }
  })

  test('a command outside the roster is rejected rather than silently helped', async () => {
    const { exitCode, out } = await runHelp(['not-a-command', '--help'])

    expect(exitCode).toBe(1)
    expect(out).toContain('Unknown command: not-a-command')
  })

  test('bare `sidekick --help` still shows the global help', async () => {
    const { exitCode, out } = await runHelp(['--help'])

    expect(exitCode).toBe(0)
    expect(out).toContain('Usage: sidekick <command> [options]')
  })

  test('-h parses to the same flag as --help for every command', () => {
    // Parity at the parse layer, which is what makes the per-command -h checks
    // above meaningful rather than coincidental.
    for (const command of COMMAND_NAMES) {
      expect(parseArgs([command, '-h']).help).toBe(true)
      expect(parseArgs([command, '--help']).help).toBe(true)
      expect(parseArgs([command]).help).toBe(false)
    }
  })

  test('doctor help lists every check --only accepts', async () => {
    // `doctor --help` spells the check names out rather than deriving them from
    // DOCTOR_CHECK_NAMES, because deriving would import the whole setup tree on
    // a path every CLI invocation reaches. This keeps the spelled-out list
    // honest: the Record is exhaustive over DoctorCheckName, so a check added
    // to doctor.ts fails to compile here until it is listed in the help too.
    const expectedChecks: Record<DoctorCheckName, true> = {
      'api-keys': true,
      statusline: true,
      gitignore: true,
      plugin: true,
      liveness: true,
      zombies: true,
      'auto-config': true,
      'shell-alias': true,
      'llm-config': true,
      'legacy-config': true,
      'legacy-state': true,
      'build-identity': true,
      'session-summary': true,
      hidden: true,
    }

    const { out } = await runHelp(['doctor', '--help'])

    for (const check of Object.keys(expectedChecks)) {
      expect(out, `doctor --help should document the '${check}' check`).toContain(check)
    }
  })

  test('setup help documents the reminders-only and scripting flags it parses', async () => {
    const { out } = await runHelp(['setup', '--help'])

    for (const flag of [
      '--no-statusline',
      '--session-summary',
      '--no-session-summary',
      '--user-profile-name=',
      '--user-profile-role=',
      '--user-profile-interests=',
      '--write-status',
    ]) {
      expect(out, `setup --help should document ${flag}`).toContain(flag)
    }
    expect(out).toContain('session-summary, hidden')
  })

  test('a subcommand does not run when help is requested alongside it', async () => {
    // `--help` after a real subcommand must document the command, not execute
    // the subcommand. These are the destructive ones, so getting this wrong is
    // expensive: `project hide` writes state, `dev-mode clean-all` deletes
    // directories, `config set` writes config, `daemon kill` SIGKILLs.
    const cases: string[][] = [
      ['project', 'hide', '--help'],
      ['dev-mode', 'clean-all', '--help'],
      ['config', 'set', 'core.logging.level', 'debug', '--help'],
      ['daemon', 'kill', '--help'],
      ['persona', 'set', 'marvin', '--help'],
      ['uninstall', '--force', '--help'],
    ]

    for (const argv of cases) {
      const { exitCode, out } = await runHelp(argv)
      expect(exitCode, `${argv.join(' ')} should exit 0`).toBe(0)
      expect(out, `${argv.join(' ')} should print usage`).toContain('Usage: sidekick')
    }
  })

  test(
    'the session-state probe can see state that a real command writes',
    async () => {
      // Positive control for 'answering help accrues no per-session state'.
      // Without this, those assertions would pass just as well if this harness
      // never routed session state under homeDir at all — which is precisely the
      // blind spot that let the defect ship: the previous suite disabled file
      // logging, never passed --session-id, and only ever looked at the project
      // directory.
      const sessionId = 'control-session'
      const { exitCode } = await runHelp(['sessions', `--session-id=${sessionId}`], { enableFileLogging: true })
      expect(exitCode).toBe(0)

      const written = listTree(homeDir)
      expect(
        written.some((p) => p.includes(sessionId)),
        'a real command should create its session directory'
      ).toBe(true)
      expect(
        written.some((p) => p.endsWith('cli-log-metrics.json')),
        'a real command should persist CLI log metrics'
      ).toBe(true)
    },
    HELP_TIMEOUT_MS
  )

  test('the help verdict the router answers is the one runCli suppresses state on', () => {
    // runCli must decide "this is a usage question" before it creates the
    // session directory, while the router decides it again in order to answer.
    // Both read resolveHelpRequest, so this pins the rule itself: anything it
    // calls help must be answered with usage, and anything it does not must be
    // free to run.
    expect(resolveHelpRequest(undefined, false)).toEqual({ scope: 'global' })
    expect(resolveHelpRequest(undefined, true)).toEqual({ scope: 'global' })
    expect(resolveHelpRequest('help', false)).toEqual({ scope: 'global' })

    for (const command of COMMAND_NAMES) {
      expect(resolveHelpRequest(command, true)).toEqual({ scope: 'command', command })
      expect(resolveHelpRequest(command, false)).toBeUndefined()
    }

    // An unrecognized command is an error, not a usage question — so it must not
    // be treated as help by either consumer.
    expect(resolveHelpRequest('not-a-command', true)).toBeUndefined()
  })

  describe('help text this registry owns', () => {
    // Pinned in full so an option line or usage line cannot go missing quietly.
    //
    // Only the texts help.ts holds as string literals are pinned. The delegating
    // commands are deliberately absent: their usage text lives with their
    // handler and is theirs to change, so asserting it byte-for-byte here would
    // claim an ownership this module does not have, and would fail on edits that
    // are entirely legitimate.
    const OWNED_HELP_TEXT: Partial<Record<(typeof COMMAND_NAMES)[number], string>> = {
      hook: `Usage: sidekick hook <hook-name>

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
`,
      uninstall: `Usage: sidekick uninstall [options]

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
`,
      ui: `Usage: sidekick ui [options]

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
`,
    }

    for (const [command, expected] of Object.entries(OWNED_HELP_TEXT)) {
      test(`${command} --help is exactly the registered text`, async () => {
        const { out } = await runHelp([command, '--help'])
        expect(out).toBe(expected)
      })
    }

    test('doctor --help documents every option doctor accepts', async () => {
      // doctor's text is pinned by option inventory rather than in full,
      // because the check list inside it tracks DoctorCheckName and is already
      // held exhaustive by 'doctor help lists every check --only accepts'.
      const { out } = await runHelp(['doctor', '--help'])

      expect(out.startsWith('Usage: sidekick doctor [options]')).toBe(true)
      for (const option of ['--fix', '--only=<checks>', '--help, -h']) {
        expect(out, `doctor --help should document ${option}`).toContain(option)
      }
    })
  })
})
