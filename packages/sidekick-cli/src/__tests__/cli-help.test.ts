/**
 * `--help` contract for every command the CLI dispatches.
 *
 * This suite is deliberately enumerated over COMMAND_NAMES rather than written
 * out one command at a time, because the defect it exists to prevent was drift:
 * `ui` and `doctor` ignored `--help` and ran for real — `ui` started a Vite dev
 * server on port 3000, `doctor` ran the full live health check — while eleven
 * other commands got it right. Fixing those two by hand would have left the
 * next command added to the router equally free to be wrong. Enumerating the
 * roster means a command that does not exist yet is already covered the moment
 * it is registered.
 *
 * NOTHING HERE IS MOCKED. Mocking the handlers would defeat the purpose: the
 * assertion is precisely that the real command never does its work — a handler
 * module may well be imported and entered on its help path, and that is fine —
 * so a mock standing in for it would make a broken command look fixed.
 *
 * @see ../commands/help.ts — the roster and the help registry
 */
import { Writable } from 'node:stream'
import { mkdtempSync, rmSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { describe, expect, test, beforeEach, afterEach } from 'vitest'

import { runCli, parseArgs } from '../cli'
import { COMMAND_NAMES } from '../commands/help'
import type { DoctorCheckName } from '../commands/setup/doctor'

class CollectingWritable extends Writable {
  data = ''

  _write(chunk: Buffer, _encoding: BufferEncoding, callback: (error?: Error | null) => void): void {
    this.data += chunk.toString()
    callback()
  }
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

  const runHelp = async (argv: string[]): Promise<{ exitCode: number; out: string }> => {
    const stdout = new CollectingWritable()
    const stderr = new CollectingWritable()
    const result = await runCli({
      argv,
      stdout,
      stderr,
      cwd: projectDir,
      homeDir,
      env: { HOME: homeDir },
      enableFileLogging: false,
    })
    return { exitCode: result.exitCode, out: stdout.data }
  }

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
      'help wins over flags that would otherwise do work',
      async () => {
        // Each of these drives a real, side-effecting mode of some command
        // (`--fix` repairs, `--force` skips confirmation, `--kill` SIGKILLs a
        // daemon). A help request must outrank all of them.
        const { exitCode, out } = await runHelp([command, '--fix', '--force', '--kill', '--help'])

        expect(exitCode).toBe(0)
        expect(out).toContain('Usage: sidekick')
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
})
