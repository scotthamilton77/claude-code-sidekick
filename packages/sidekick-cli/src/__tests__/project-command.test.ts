/**
 * End-to-end tests for `sidekick project hide|unhide`.
 *
 * These drive `runCli` rather than `handleProjectCommand`, on purpose. Two of
 * the defects covered here are invisible below that line:
 *
 * - `sidekick project hide 0` only produces the number `0` because yargs-parser
 *   coerces numeric positionals. A test that hands the handler the string `'0'`
 *   passes against the broken code.
 * - `~/src/client` only stays a literal tilde because nothing upstream expands
 *   it; a test that pre-expands the argument proves nothing.
 *
 * Real git repositories and real worktrees are used for the same reason the
 * core tests use them: worktree resolution asks git, so a fabricated `.git`
 * file would test a shape git never writes.
 */
import { Writable } from 'node:stream'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, test, beforeEach, afterEach } from 'vitest'
import {
  getPidPath,
  getSocketPath,
  hiddenProjectsFilePath,
  isProjectHidden,
  readHiddenProjectPaths,
} from '@sidekick/core'

import { runCli } from '../cli'

class CollectingWritable extends Writable {
  data = ''

  _write(chunk: Buffer, _encoding: BufferEncoding, callback: (error?: Error | null) => void): void {
    this.data += chunk.toString()
    callback()
  }
}

/** Run git hermetically — fixtures must not depend on the developer's ~/.gitconfig. */
function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env,
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_SYSTEM: '/dev/null',
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    },
  })
}

describe('sidekick project hide/unhide (end to end)', () => {
  let tmpRoot: string
  let homeDir: string
  let projectDir: string
  let stdout: CollectingWritable
  let stderr: CollectingWritable

  beforeEach(() => {
    // realpath: on macOS /var is a symlink to /private/var and the matcher
    // canonicalises, so an un-resolved root would make every assertion
    // accidentally exercise symlink resolution instead of what it claims to.
    tmpRoot = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'sk-project-cmd-')))
    homeDir = path.join(tmpRoot, 'home')
    projectDir = path.join(tmpRoot, 'proj')
    fs.mkdirSync(homeDir, { recursive: true })
    fs.mkdirSync(projectDir, { recursive: true })
    stdout = new CollectingWritable()
    stderr = new CollectingWritable()
  })

  afterEach(() => {
    fs.rmSync(tmpRoot, { recursive: true, force: true })
  })

  /** Invoke the real CLI, returning the parsed --format=json payload. */
  async function cli(
    argv: string[],
    cwd = projectDir
  ): Promise<{ exitCode: number; json: Record<string, unknown>; text: string }> {
    const result = await runCli({
      argv: [...argv, `--project-dir=${cwd}`, '--format=json'],
      stdout,
      stderr,
      cwd,
      homeDir,
      enableFileLogging: false,
    })
    return {
      exitCode: result.exitCode,
      json: JSON.parse(result.stdout) as Record<string, unknown>,
      text: stdout.data,
    }
  }

  /** The entries actually on disk, as stored. */
  function storedPaths(): string[] {
    return readHiddenProjectPaths({ homeDir }).paths
  }

  function writeHiddenList(entries: string[]): void {
    const file = hiddenProjectsFilePath(homeDir)
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, `hidden:\n${entries.map((e) => `  - "${e}"`).join('\n')}\n`, 'utf8')
  }

  // ==========================================================================
  // F4 — '~' is advertised in the help text, so it has to survive the write
  // ==========================================================================

  describe("a literal '~' argument", () => {
    test('is expanded before it is stored, and the expanded path is then hidden', async () => {
      const clientRepo = path.join(homeDir, 'src', 'client')
      fs.mkdirSync(clientRepo, { recursive: true })

      // A LITERAL tilde: no shell has expanded this. Asserting on exit code or
      // stdout here reproduces the bug — both said "success" while the stored
      // entry was <projectDir>/~/src/client.
      const { exitCode, json } = await cli(['project', 'hide', '~/src/client'])

      expect(exitCode).toBe(0)
      expect(storedPaths()).toEqual([clientRepo])
      expect(json.path).toBe(clientRepo)
      expect(isProjectHidden(clientRepo, { homeDir }).hidden).toBe(true)
    })

    test('a bare ~ resolves to the home directory itself', async () => {
      const { json } = await cli(['project', 'hide', '~'])

      expect(storedPaths()).toEqual([homeDir])
      expect(json.path).toBe(homeDir)
    })

    test('unhide expands it too, so the entry hide created is removable', async () => {
      const clientRepo = path.join(homeDir, 'src', 'client')
      fs.mkdirSync(clientRepo, { recursive: true })

      await cli(['project', 'hide', '~/src/client'])
      expect(storedPaths()).toEqual([clientRepo])

      const { json } = await cli(['project', 'unhide', '~/src/client'])
      expect(json.changed).toBe(true)
      expect(storedPaths()).toEqual([])
    })
  })

  // ==========================================================================
  // F5 — yargs-parser hands numeric positionals over as numbers
  // ==========================================================================

  describe('a numeric path argument', () => {
    test("'0' does not fall through to the current repository", async () => {
      const { exitCode, json } = await cli(['project', 'hide', '0'])

      expect(exitCode).toBe(0)
      // The argument was given, so the current repo must NOT be what got hidden.
      expect(json.path).toBe(path.join(projectDir, '0'))
      expect(storedPaths()).toEqual([path.join(projectDir, '0')])
      expect(isProjectHidden(projectDir, { homeDir }).hidden).toBe(false)
    })

    test("'123' is converted, not asserted, so it does not throw", async () => {
      const { exitCode, json } = await cli(['project', 'hide', '123'])

      expect(exitCode).toBe(0)
      expect(json.path).toBe(path.join(projectDir, '123'))
      expect(storedPaths()).toEqual([path.join(projectDir, '123')])
    })

    test('no argument at all still means "this project"', async () => {
      const { json } = await cli(['project', 'hide'])

      expect(json.path).toBe(projectDir)
      expect(storedPaths()).toEqual([projectDir])
    })
  })

  // ==========================================================================
  // F7 — hiding from inside a linked worktree
  // ==========================================================================

  describe('inside a linked git worktree', () => {
    let mainRepo: string
    let worktreeA: string
    let worktreeB: string

    beforeEach(() => {
      mainRepo = path.join(tmpRoot, 'main')
      fs.mkdirSync(mainRepo, { recursive: true })
      git(mainRepo, 'init', '-q', '-b', 'main')
      git(mainRepo, 'commit', '-q', '--allow-empty', '-m', 'init')

      worktreeA = path.join(tmpRoot, 'wt-a')
      worktreeB = path.join(tmpRoot, 'wt-b')
      git(mainRepo, 'worktree', 'add', '-q', '-b', 'a', worktreeA)
      git(mainRepo, 'worktree', 'add', '-q', '-b', 'b', worktreeB)
    })

    test('stores the MAIN repository, and a sibling worktree is then hidden', async () => {
      const { json } = await cli(['project', 'hide'], worktreeA)

      // What got stored — not what the user was standing in.
      expect(storedPaths()).toEqual([mainRepo])
      expect(json.path).toBe(mainRepo)
      expect(json.requestedPath).toBe(worktreeA)
      expect(json.redirected).toBe(true)

      // The coverage the success message promises is now real.
      expect(isProjectHidden(worktreeA, { homeDir }).hidden).toBe(true)
      expect(isProjectHidden(mainRepo, { homeDir }).hidden).toBe(true)
      const sibling = isProjectHidden(worktreeB, { homeDir })
      expect(sibling.hidden).toBe(true)
      expect(sibling.match).toBe('worktree')
    })

    test('says out loud that it stored something other than what was asked for', async () => {
      const result = await runCli({
        argv: ['project', 'hide', `--project-dir=${worktreeA}`],
        stdout,
        stderr,
        cwd: worktreeA,
        homeDir,
        enableFileLogging: false,
      })

      expect(result.exitCode).toBe(0)
      expect(result.stdout).toContain('linked git worktree')
      expect(result.stdout).toContain(mainRepo)
    })

    test('unhide run from the same worktree removes the entry hide created', async () => {
      await cli(['project', 'hide'], worktreeA)
      expect(storedPaths()).toEqual([mainRepo])

      const { json } = await cli(['project', 'unhide'], worktreeA)

      expect(json.changed).toBe(true)
      expect(json.hidden).toBe(false)
      expect(storedPaths()).toEqual([])
    })

    test('an entry naming the worktree itself is still removable by name', async () => {
      writeHiddenList([worktreeA])

      const { json } = await cli(['project', 'unhide', worktreeA], worktreeA)

      expect(json.changed).toBe(true)
      expect(json.path).toBe(worktreeA)
      expect(storedPaths()).toEqual([])
    })

    test('the main repository is left alone when it is not a worktree', async () => {
      const { json } = await cli(['project', 'hide'], mainRepo)

      expect(json.redirected).toBe(false)
      expect(storedPaths()).toEqual([mainRepo])
    })
  })

  // ==========================================================================
  // F8 — hiding must actually stop the daemon that is running there
  // ==========================================================================

  describe('a daemon running in the project being hidden', () => {
    const spawned: number[] = []

    afterEach(() => {
      for (const pid of spawned) {
        try {
          process.kill(pid, 'SIGKILL')
        } catch {
          // Already gone — which is the point of most of these tests.
        }
      }
      spawned.length = 0
    })

    /**
     * Stand in for a live daemon: a real long-lived process with a real PID file
     * and a real socket file where the daemon would put them. Nothing here needs
     * the daemon's behaviour — only that `project hide` finds the PID it
     * advertises, signals it, and leaves no trace claiming it is still up.
     *
     * Spawned as a GRANDCHILD, via a shell that exits immediately, so it is
     * reparented to init. A direct child would linger as an unreaped zombie for
     * as long as the CLI blocks — `kill(pid, 0)` succeeds on a zombie — which is
     * an artefact of running the CLI in-process, not of the code under test: a
     * real daemon is never a child of the process that hides its project.
     */
    function fakeRunningDaemon(dir: string): { pid: number; pidPath: string; socketPath: string } {
      const printed = execFileSync(
        '/bin/sh',
        ['-c', `${process.execPath} -e 'setInterval(() => {}, 1000)' >/dev/null 2>&1 & echo $!`],
        { encoding: 'utf8' }
      )
      const pid = Number.parseInt(printed.trim(), 10)
      expect(Number.isInteger(pid)).toBe(true)
      spawned.push(pid)

      const pidPath = getPidPath(dir, homeDir)
      fs.mkdirSync(path.dirname(pidPath), { recursive: true })
      fs.writeFileSync(pidPath, String(pid), 'utf8')

      const socketPath = getSocketPath(dir)
      fs.writeFileSync(socketPath, '', 'utf8')

      return { pid, pidPath, socketPath }
    }

    function isAlive(pid: number): boolean {
      try {
        process.kill(pid, 0)
        return true
      } catch {
        return false
      }
    }

    test('is stopped, and stops advertising itself, before the command returns', async () => {
      const daemon = fakeRunningDaemon(projectDir)
      expect(isAlive(daemon.pid)).toBe(true)

      const { json } = await cli(['project', 'hide'])

      // The process itself, not just the message about it.
      expect(isAlive(daemon.pid)).toBe(false)
      expect(fs.existsSync(daemon.pidPath)).toBe(false)
      expect(fs.existsSync(daemon.socketPath)).toBe(false)
      expect(json.daemonsStopped).toEqual([{ path: projectDir, pid: daemon.pid, outcome: 'stopped' }])
    })

    test('says so in the human-readable output', async () => {
      const daemon = fakeRunningDaemon(projectDir)

      await runCli({
        argv: ['project', 'hide', `--project-dir=${projectDir}`],
        stdout,
        stderr,
        cwd: projectDir,
        homeDir,
        enableFileLogging: false,
      })

      expect(stdout.data).toContain(`Stopped the daemon that was running for ${projectDir}`)
      expect(stdout.data).toContain(String(daemon.pid))
      expect(isAlive(daemon.pid)).toBe(false)
    })

    test('reports nothing when no daemon was running', async () => {
      const { json } = await cli(['project', 'hide'])
      expect(json.daemonsStopped).toEqual([])
    })
  })

  // ==========================================================================
  // F11 — unhide reporting a verdict it did not check
  // ==========================================================================

  describe('unhiding a descendant of a hidden ancestor', () => {
    test('reports that the project is STILL hidden, and names the ancestor', async () => {
      const ancestor = path.join(tmpRoot, 'work')
      const descendant = path.join(ancestor, 'repo')
      fs.mkdirSync(descendant, { recursive: true })
      writeHiddenList([ancestor, descendant])

      const { json } = await cli(['project', 'unhide', descendant])

      // The exact entry did come out...
      expect(json.changed).toBe(true)
      expect(storedPaths()).toEqual([ancestor])

      // ...but `hidden` is the field a script trusts, and the project is still
      // hidden by the surviving ancestor.
      expect(json.hidden).toBe(true)
      expect(json.matchedPath).toBe(ancestor)
      expect(json.match).toBe('ancestor')
    })

    test('the human-readable output says so too, and names what to unhide next', async () => {
      const ancestor = path.join(tmpRoot, 'work')
      const descendant = path.join(ancestor, 'repo')
      fs.mkdirSync(descendant, { recursive: true })
      writeHiddenList([ancestor, descendant])

      await runCli({
        argv: ['project', 'unhide', descendant, `--project-dir=${projectDir}`],
        stdout,
        stderr,
        cwd: projectDir,
        homeDir,
        enableFileLogging: false,
      })

      expect(stdout.data).toContain('Still hidden')
      expect(stdout.data).toContain(ancestor)
    })

    test('reports hidden: false when nothing is left covering the project', async () => {
      const repo = path.join(tmpRoot, 'solo')
      fs.mkdirSync(repo, { recursive: true })
      writeHiddenList([repo])

      const { json } = await cli(['project', 'unhide', repo])

      expect(json.changed).toBe(true)
      expect(json.hidden).toBe(false)
      expect(json.matchedPath).toBeUndefined()
    })
  })

  // ==========================================================================
  // A fail-CLOSED verdict has no matchedPath and no match
  //
  // `isProjectHidden` answers `hidden: true` with NEITHER field when the list
  // is non-empty and git cannot say whether this directory is a linked worktree
  // of something hidden. Every command that branched on `verdict.hidden` alone
  // and then interpolated those two fields printed "hidden via undefined match
  // on: undefined" and told the user to run `sidekick project unhide undefined`.
  //
  // Driven through `runCli` with a real broken `git` on PATH, because the
  // verdict is produced by a subprocess: a hand-built verdict handed to the
  // handler would test the message and not the condition that reaches it.
  // ==========================================================================

  describe('when git cannot resolve the project and something is hidden', () => {
    let savedPath: string | undefined

    /**
     * A `git` that fails for a reason OTHER than "not a git repository" — the
     * one shape that is an absence of information rather than a definitive
     * negative, and therefore the only one that fails closed.
     */
    function breakGit(): void {
      const bin = path.join(tmpRoot, 'fakebin')
      fs.mkdirSync(bin, { recursive: true })
      fs.writeFileSync(path.join(bin, 'git'), '#!/bin/sh\necho "fatal: dubious ownership" >&2\nexit 128\n', {
        mode: 0o755,
      })
      savedPath = process.env.PATH
      process.env.PATH = bin
    }

    /**
     * The human-readable output. `cli()` above forces `--format=json`, and
     * `JSON.stringify` DROPS undefined properties — so the JSON payload cannot
     * show this defect at all. The rendered text is where it appears.
     */
    async function cliText(argv: string[]): Promise<string> {
      await runCli({
        argv: [...argv, `--project-dir=${projectDir}`],
        stdout,
        stderr,
        cwd: projectDir,
        homeDir,
        enableFileLogging: false,
      })
      return stdout.data
    }

    beforeEach(() => {
      // Non-empty, and matching nothing: with an empty list the matcher never
      // consults git at all and the verdict cannot fail closed.
      writeHiddenList([path.join(tmpRoot, 'some-other-repo')])
      breakGit()
    })

    afterEach(() => {
      if (savedPath !== undefined) process.env.PATH = savedPath
      savedPath = undefined
    })

    test('project status still says HIDDEN, and names no undefined entry', async () => {
      const text = await cliText(['project', 'status'])

      // Still hidden — suppressing the message would hide the safe-by-default
      // behaviour that failing closed exists to provide.
      expect(text).toContain('HIDDEN')
      // The defect, stated directly.
      expect(text).not.toContain('undefined')
      // ...and the user is told why there is no entry to name.
      expect(text).toContain('dubious ownership')
      expect(text).toContain('Nothing to unhide')
    })

    test('project list still says HIDDEN, and names no undefined entry', async () => {
      const text = await cliText(['project', 'list'])

      expect(text).toContain('HIDDEN')
      expect(text).not.toContain('undefined')
    })

    test('unhide on a path that is not an entry does not offer `unhide undefined`', async () => {
      // The verified instance: the no-change branch of handleUnhide. Its
      // SUCCESS branch was already guarded, which is how a round-1 review
      // certified the whole function as correct.
      const text = await cliText(['project', 'unhide', projectDir])

      expect(text).toContain('still hidden')
      expect(text).not.toContain('undefined')
      expect(text).toContain('Nothing to unhide')
    })

    test('unhide of a real entry reports the leftover fail-closed verdict without inventing one', async () => {
      // The success branch. Two entries so the list is still non-empty after
      // the removal — an empty list short-circuits before git is consulted, and
      // the verdict could not fail closed.
      writeHiddenList([projectDir, path.join(tmpRoot, 'some-other-repo')])

      const text = await cliText(['project', 'unhide', projectDir])

      expect(text).toContain('Unhidden:')
      expect(text).toContain('Still hidden')
      expect(text).not.toContain('undefined')
    })

    test('the JSON payload carries the error instead of a fabricated match', async () => {
      const { json } = await cli(['project', 'status'])

      expect(json.hidden).toBe(true)
      expect(json.matchedPath).toBeUndefined()
      expect(json.match).toBeUndefined()
      expect(json.error).toContain('dubious ownership')
    })
  })

  // ==========================================================================
  // The help text documents the storage location; it must be the real one
  // ==========================================================================

  test('help names the file the list actually lives in', async () => {
    const result = await runCli({
      argv: ['project', 'help', `--project-dir=${projectDir}`],
      stdout,
      stderr,
      cwd: projectDir,
      homeDir,
      enableFileLogging: false,
    })

    expect(stdout.data).toContain('~/.sidekick/hidden-projects.yaml')
    expect(stdout.data).not.toContain("projects.hidden'")
    expect(result.exitCode).toBe(0)
  })
})
