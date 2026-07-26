/**
 * Tests for paths command handler.
 *
 * Verifies BEHAVIOR of resolveProjectDir / handlePathsCommand / resolveSidekickPaths:
 * - --project-dir flag > $CLAUDE_PROJECT_DIR env > process.cwd() precedence
 * - Human-readable output includes every resolved path key
 * - --json output is parseable and matches projectStateDir computed independently
 * - An injected homeDir is honoured over os.homedir()
 * - stateRootExists is existence-only and is true even for an empty state root
 *   (what a single hook firing leaves behind); stateRootHasState is
 *   content-based and is false in exactly that case - THE regression this
 *   predicate exists to fix
 * - effectiveStateRoot and effectiveLogsDir are resolved INDEPENDENTLY: a root
 *   can hold state via a non-empty sessions/ while its logs/ is empty, so the
 *   main-worktree lookup must not be gated on stateRootHasState alone
 * - A linked git worktree whose own logs/ lacks a rotated file yields a
 *   main-worktree candidate; the main worktree itself (or a plain non-git dir)
 *   yields none
 * - --field=<key> prints a bare scalar, rejects unknown/omitted keys and
 *   --json combination, all via stderr with nothing on stdout
 * - --help documents --project-dir/$CLAUDE_PROJECT_DIR precedence, --field,
 *   and the effective* fields, and exits 0
 *
 * Uses real temp directories and real git (via child_process), matching this
 * package's existing "no mocks needed" convention (see sessions.test.ts) —
 * mocking git rev-parse's worktree-detection semantics would just re-encode
 * assumptions about git's behavior rather than verify them.
 *
 * @see paths.ts handlePathsCommand, resolveSidekickPaths, resolveProjectDir
 */
import { execFileSync } from 'node:child_process'
import * as fs from 'node:fs/promises'
import os from 'node:os'
import * as path from 'node:path'
import { Writable } from 'node:stream'
import { describe, expect, test, vi, beforeEach, afterEach } from 'vitest'
import { projectStateDir } from '@sidekick/core'
import { createFakeLogger } from '@sidekick/testing-fixtures'
import { handlePathsCommand, resolveSidekickPaths, resolveProjectDir, type SidekickPaths } from '../paths'

/**
 * Give a state root REAL state: a rotated log file under `logs/`.
 *
 * Tests must not fake state with a bare `mkdir`. Resolution keys on content, not
 * existence, precisely because the logging bootstrap creates an empty
 * `<stateRoot>/logs/` on the first hook that fires in any project root — so an
 * empty-but-present state root is the common case, and treating it as "has
 * state" is the defect these tests guard.
 */
async function seedState(stateRoot: string, name = 'sidekick.1.log'): Promise<void> {
  const logsDir = path.join(stateRoot, 'logs')
  await fs.mkdir(logsDir, { recursive: true })
  await fs.writeFile(path.join(logsDir, name), '{"level":30,"msg":"seeded"}\n')
}

/** Create a state root that EXISTS but holds nothing — what a single hook firing leaves behind. */
async function seedEmptyStateRoot(stateRoot: string): Promise<void> {
  await fs.mkdir(path.join(stateRoot, 'logs'), { recursive: true })
}

// CollectingWritable to capture stdout/stderr output
class CollectingWritable extends Writable {
  data = ''

  _write(chunk: Buffer | string, _encoding: BufferEncoding, callback: (error?: Error | null) => void): void {
    this.data += chunk.toString()
    callback()
  }
}

/** Create a fresh git repo with an initial commit and a linked worktree under it. */
function createGitRepoWithLinkedWorktree(baseDir: string): { mainRepoDir: string; linkedWorktreeDir: string } {
  const mainRepoDir = path.join(baseDir, 'main-repo')
  const linkedWorktreeDir = path.join(baseDir, 'linked-worktree')
  const gitOpts = { cwd: mainRepoDir, stdio: 'ignore' as const }

  execFileSync('git', ['init', '-q', mainRepoDir])
  execFileSync('git', ['config', 'user.email', 'paths-test@example.com'], gitOpts)
  execFileSync('git', ['config', 'user.name', 'Paths Test'], gitOpts)
  execFileSync('git', ['commit', '--allow-empty', '-q', '-m', 'init'], gitOpts)
  execFileSync('git', ['worktree', 'add', '-q', linkedWorktreeDir, '-b', 'test-worktree-branch'], gitOpts)

  return { mainRepoDir, linkedWorktreeDir }
}

describe('resolveProjectDir', () => {
  test('uses the --project-dir flag when provided, even with env and cwd also set', () => {
    const result = resolveProjectDir({
      projectDirFlag: '/from/flag',
      env: { CLAUDE_PROJECT_DIR: '/from/env' },
      cwd: '/from/cwd',
    })

    expect(result.resolvedFrom).toBe('flag')
    expect(result.projectDir).toBe(path.resolve('/from/flag'))
  })

  test('falls back to CLAUDE_PROJECT_DIR env when no flag is given', () => {
    const result = resolveProjectDir({
      env: { CLAUDE_PROJECT_DIR: '/from/env' },
      cwd: '/from/cwd',
    })

    expect(result.resolvedFrom).toBe('env')
    expect(result.projectDir).toBe(path.resolve('/from/env'))
  })

  test('falls back to cwd when neither flag nor env is set', () => {
    const result = resolveProjectDir({ env: {}, cwd: '/from/cwd' })

    expect(result.resolvedFrom).toBe('cwd')
    expect(result.projectDir).toBe(path.resolve('/from/cwd'))
  })

  test('treats a blank CLAUDE_PROJECT_DIR as absent and falls back to cwd', () => {
    const result = resolveProjectDir({ env: { CLAUDE_PROJECT_DIR: '   ' }, cwd: '/from/cwd' })

    expect(result.resolvedFrom).toBe('cwd')
    expect(result.projectDir).toBe(path.resolve('/from/cwd'))
  })
})

describe('handlePathsCommand', () => {
  let tempDir: string
  let tmpHome: string
  let stdout: CollectingWritable
  let stderr: CollectingWritable
  let logger: ReturnType<typeof createFakeLogger>

  beforeEach(async () => {
    const tmpBase = process.env.TMPDIR ?? '/tmp/claude'
    await fs.mkdir(tmpBase, { recursive: true })
    tempDir = await fs.realpath(await fs.mkdtemp(path.join(tmpBase, 'paths-test-')))
    tmpHome = await fs.realpath(await fs.mkdtemp(path.join(tmpBase, 'paths-home-')))
    stdout = new CollectingWritable()
    stderr = new CollectingWritable()
    logger = createFakeLogger()
  })

  afterEach(async () => {
    vi.restoreAllMocks()
    await fs.rm(tempDir, { recursive: true, force: true })
    await fs.rm(tmpHome, { recursive: true, force: true })
  })

  describe('human-readable output', () => {
    test('contains every mandatory key', async () => {
      const result = await handlePathsCommand(logger, stdout, stderr, { cwd: tempDir, homeDir: tmpHome })

      expect(result.exitCode).toBe(0)

      const keys = [
        'projectDir',
        'resolvedFrom',
        'encodedId',
        'stateRoot',
        'effectiveStateRoot',
        'logsDir',
        'sessionsDir',
        'stateDir',
        'configDir',
        'userRoot',
      ]
      for (const key of keys) {
        // Keys are aligned with padEnd, so match the key name followed by
        // optional padding and a colon rather than an exact "key:" substring.
        expect(stdout.data).toMatch(new RegExp(`^${key}\\s*:`, 'm'))
      }
    })

    test('is not valid JSON by default', async () => {
      await handlePathsCommand(logger, stdout, stderr, { cwd: tempDir, homeDir: tmpHome })

      expect(() => JSON.parse(stdout.data)).toThrow()
    })

    test('visibly annotates stateRoot when it does not exist', async () => {
      await handlePathsCommand(logger, stdout, stderr, { cwd: tempDir, homeDir: tmpHome })

      expect(stdout.data).toMatch(/stateRoot\s*:.*DOES NOT EXIST/)
    })

    test('annotates stateRoot as EMPTY (not "no annotation") when it exists but holds nothing', async () => {
      // A bare mkdir - what a single hook firing leaves behind - must read as
      // EMPTY, not as "has state". This is the regression itself.
      await fs.mkdir(projectStateDir(tempDir, tmpHome), { recursive: true })

      await handlePathsCommand(logger, stdout, stderr, { cwd: tempDir, homeDir: tmpHome })

      expect(stdout.data).not.toMatch(/DOES NOT EXIST/)
      expect(stdout.data).toMatch(/stateRoot\s*:.*EMPTY/)
    })

    test('does not annotate stateRoot when it actually holds state', async () => {
      await seedState(projectStateDir(tempDir, tmpHome))

      await handlePathsCommand(logger, stdout, stderr, { cwd: tempDir, homeDir: tmpHome })

      expect(stdout.data).not.toMatch(/DOES NOT EXIST/)
      expect(stdout.data).not.toMatch(/stateRoot\s*:.*EMPTY/)
    })

    test('includes the effectiveStateRoot / effectiveLogsDir / stateRootHasState legend', async () => {
      await handlePathsCommand(logger, stdout, stderr, { cwd: tempDir, homeDir: tmpHome })

      expect(stdout.data).toContain('effectiveStateRoot')
      expect(stdout.data).toContain('effectiveLogsDir')
      expect(stdout.data).toContain('stateRootHasState')
    })
  })

  describe('--json output', () => {
    test('emits parseable JSON whose stateRoot matches projectStateDir computed independently', async () => {
      const result = await handlePathsCommand(logger, stdout, stderr, {
        format: 'json',
        homeDir: tmpHome,
        projectDirFlag: tempDir,
      })

      expect(result.exitCode).toBe(0)
      const output = JSON.parse(stdout.data) as SidekickPaths

      expect(output.stateRoot).toBe(projectStateDir(tempDir, tmpHome))
      expect(output.resolvedFrom).toBe('flag')
      expect(output.projectDir).toBe(tempDir)
      expect(output.logsDir).toBe(`${output.stateRoot}/logs`)
      expect(output.sessionsDir).toBe(`${output.stateRoot}/sessions`)
      expect(output.stateDir).toBe(`${output.stateRoot}/state`)
      expect(output.configDir).toBe(`${tempDir}/.sidekick`)
      expect(output.userRoot).toBe(`${tmpHome}/.sidekick`)
    })
  })

  describe('homeDir injection', () => {
    test('honours an injected homeDir instead of os.homedir()', async () => {
      // Point the real OS home somewhere else entirely, to prove it is not consulted.
      vi.spyOn(os, 'homedir').mockReturnValue('/should/not/be/used')

      const result = await handlePathsCommand(logger, stdout, stderr, {
        format: 'json',
        homeDir: tmpHome,
        cwd: tempDir,
      })

      expect(result.exitCode).toBe(0)
      const output = JSON.parse(stdout.data) as SidekickPaths

      expect(output.userRoot.startsWith(tmpHome)).toBe(true)
      expect(output.stateRoot.startsWith(tmpHome)).toBe(true)
      expect(output.userRoot).not.toContain('/should/not/be/used')
      expect(output.stateRoot).not.toContain('/should/not/be/used')
    })

    test('falls back to os.homedir() when no homeDir is injected', async () => {
      vi.spyOn(os, 'homedir').mockReturnValue('/mock/home')

      const result = await handlePathsCommand(logger, stdout, stderr, { format: 'json', cwd: tempDir })

      expect(result.exitCode).toBe(0)
      const output = JSON.parse(stdout.data) as SidekickPaths
      expect(output.userRoot).toBe('/mock/home/.sidekick')
    })
  })

  describe('stateRootExists', () => {
    test('is false when the state root has never been written', async () => {
      const result = await handlePathsCommand(logger, stdout, stderr, {
        format: 'json',
        homeDir: tmpHome,
        cwd: tempDir,
      })

      expect(result.exitCode).toBe(0)
      const output = JSON.parse(stdout.data) as SidekickPaths
      expect(output.stateRootExists).toBe(false)
    })

    test('is true when the state root exists on disk', async () => {
      await fs.mkdir(projectStateDir(tempDir, tmpHome), { recursive: true })

      const result = await handlePathsCommand(logger, stdout, stderr, {
        format: 'json',
        homeDir: tmpHome,
        cwd: tempDir,
      })

      const output = JSON.parse(stdout.data) as SidekickPaths
      expect(output.stateRootExists).toBe(true)
    })
  })

  describe('stateRootHasState', () => {
    test('is false for an existing-but-empty state root (the regression)', async () => {
      await seedEmptyStateRoot(projectStateDir(tempDir, tmpHome))

      const result = await handlePathsCommand(logger, stdout, stderr, {
        format: 'json',
        homeDir: tmpHome,
        cwd: tempDir,
      })

      const output = JSON.parse(stdout.data) as SidekickPaths
      expect(result.exitCode).toBe(0)
      expect(output.stateRootExists).toBe(true)
      expect(output.stateRootHasState).toBe(false)
    })

    test('is true when logs/ contains a rotated log file', async () => {
      await seedState(projectStateDir(tempDir, tmpHome))

      const result = await handlePathsCommand(logger, stdout, stderr, {
        format: 'json',
        homeDir: tmpHome,
        cwd: tempDir,
      })

      const output = JSON.parse(stdout.data) as SidekickPaths
      expect(output.stateRootHasState).toBe(true)
    })

    test('is true when sessions/ has an entry even though logs/ is empty', async () => {
      await fs.mkdir(path.join(projectStateDir(tempDir, tmpHome), 'sessions', 'abc-123'), { recursive: true })

      const result = await handlePathsCommand(logger, stdout, stderr, {
        format: 'json',
        homeDir: tmpHome,
        cwd: tempDir,
      })

      const output = JSON.parse(stdout.data) as SidekickPaths
      expect(output.stateRootHasState).toBe(true)
    })
  })

  describe('effectiveStateRoot', () => {
    test('equals stateRoot when the root holds state', async () => {
      await seedState(projectStateDir(tempDir, tmpHome))

      const result = await handlePathsCommand(logger, stdout, stderr, {
        format: 'json',
        homeDir: tmpHome,
        cwd: tempDir,
      })

      expect(result.exitCode).toBe(0)
      const output = JSON.parse(stdout.data) as SidekickPaths
      expect(output.stateRootHasState).toBe(true)
      expect(output.effectiveStateRoot).toBe(output.stateRoot)
    })

    test('falls through to mainWorktreeStateRoot when stateRoot is missing but the main worktree has state', async () => {
      const { mainRepoDir, linkedWorktreeDir } = createGitRepoWithLinkedWorktree(tempDir)
      await seedState(projectStateDir(mainRepoDir, tmpHome))

      const result = await handlePathsCommand(logger, stdout, stderr, {
        format: 'json',
        homeDir: tmpHome,
        cwd: linkedWorktreeDir,
      })

      expect(result.exitCode).toBe(0)
      const output = JSON.parse(stdout.data) as SidekickPaths
      expect(output.stateRootHasState).toBe(false)
      expect(output.mainWorktreeStateRootHasState).toBe(true)
      expect(output.effectiveStateRoot).toBe(output.mainWorktreeStateRoot)
      expect(output.effectiveStateRoot).not.toBe(output.stateRoot)
    })

    test('falls through to the main worktree when stateRoot EXISTS but is empty', async () => {
      // THE REGRESSION. A hook firing in a worktree creates an empty <stateRoot>/logs/,
      // so the root exists while holding nothing. An existence-based predicate selected
      // that empty directory and every documented log-tailing recipe then found no files.
      const { mainRepoDir, linkedWorktreeDir } = createGitRepoWithLinkedWorktree(tempDir)
      await seedEmptyStateRoot(projectStateDir(linkedWorktreeDir, tmpHome))
      await seedState(projectStateDir(mainRepoDir, tmpHome))

      const result = await handlePathsCommand(logger, stdout, stderr, {
        format: 'json',
        homeDir: tmpHome,
        cwd: linkedWorktreeDir,
      })

      expect(result.exitCode).toBe(0)
      const output = JSON.parse(stdout.data) as SidekickPaths
      expect(output.stateRootExists).toBe(true) // exists...
      expect(output.stateRootHasState).toBe(false) // ...but holds nothing
      expect(output.effectiveStateRoot).toBe(output.mainWorktreeStateRoot)
      expect(output.effectiveLogsDir).toBe(path.join(output.mainWorktreeStateRoot as string, 'logs'))
    })

    test('effectiveLogsDir ignores a sessions-only root and still finds real logs', async () => {
      // stateRootHasState is true for a non-empty sessions/ with no aggregate logs, so a
      // logs consumer keying on it would land in a directory containing no log files.
      const { mainRepoDir, linkedWorktreeDir } = createGitRepoWithLinkedWorktree(tempDir)
      const linkedStateRoot = projectStateDir(linkedWorktreeDir, tmpHome)
      await fs.mkdir(path.join(linkedStateRoot, 'sessions', 'abc-123'), { recursive: true })
      await seedState(projectStateDir(mainRepoDir, tmpHome))

      const result = await handlePathsCommand(logger, stdout, stderr, {
        format: 'json',
        homeDir: tmpHome,
        cwd: linkedWorktreeDir,
      })

      expect(result.exitCode).toBe(0)
      const output = JSON.parse(stdout.data) as SidekickPaths
      expect(output.stateRootHasState).toBe(true) // sessions/ is non-empty
      expect(output.effectiveStateRoot).toBe(output.stateRoot) // so the root itself wins
      // ...but there are no logs here, so effectiveLogsDir must resolve elsewhere.
      expect(output.effectiveLogsDir).toBe(path.join(projectStateDir(mainRepoDir, tmpHome), 'logs'))
    })

    test('falls back to stateRoot (even though it does not exist) when there is no main-worktree candidate', async () => {
      // tempDir is a plain non-git directory with no state - no fallback candidate exists.
      const result = await handlePathsCommand(logger, stdout, stderr, {
        format: 'json',
        homeDir: tmpHome,
        cwd: tempDir,
      })

      expect(result.exitCode).toBe(0)
      const output = JSON.parse(stdout.data) as SidekickPaths
      expect(output.stateRootExists).toBe(false)
      expect(output.mainWorktreeRoot).toBeUndefined()
      expect(output.effectiveStateRoot).toBe(output.stateRoot)
    })

    test('falls back to stateRoot when a main-worktree candidate exists but its state does not', async () => {
      const { linkedWorktreeDir } = createGitRepoWithLinkedWorktree(tempDir)
      // Neither the linked worktree nor the main repo have any state written.

      const result = await handlePathsCommand(logger, stdout, stderr, {
        format: 'json',
        homeDir: tmpHome,
        cwd: linkedWorktreeDir,
      })

      expect(result.exitCode).toBe(0)
      const output = JSON.parse(stdout.data) as SidekickPaths
      expect(output.stateRootExists).toBe(false)
      expect(output.mainWorktreeRoot).toBeDefined()
      expect(output.mainWorktreeStateRootExists).toBe(false)
      expect(output.effectiveStateRoot).toBe(output.stateRoot)
    })
  })

  describe('--field', () => {
    test('prints only the bare value for a valid key, with a trailing newline and nothing else', async () => {
      const result = await handlePathsCommand(logger, stdout, stderr, {
        field: 'stateRoot',
        homeDir: tmpHome,
        cwd: tempDir,
      })

      expect(result.exitCode).toBe(0)
      expect(stdout.data).toBe(`${projectStateDir(tempDir, tmpHome)}\n`)
      expect(stderr.data).toBe('')
    })

    test('prints true/false for a boolean-valued key', async () => {
      const result = await handlePathsCommand(logger, stdout, stderr, {
        field: 'stateRootExists',
        homeDir: tmpHome,
        cwd: tempDir,
      })

      expect(result.exitCode).toBe(0)
      expect(stdout.data).toBe('false\n')
    })

    test('exits non-zero and prints nothing to stdout for an unknown field', async () => {
      const result = await handlePathsCommand(logger, stdout, stderr, {
        field: 'nonsense',
        homeDir: tmpHome,
        cwd: tempDir,
      })

      expect(result.exitCode).not.toBe(0)
      expect(stdout.data).toBe('')
      expect(stderr.data).toContain('nonsense')
      expect(stderr.data).toContain('stateRoot') // names valid keys
    })

    test('exits non-zero and prints nothing to stdout for a field that is omitted in this context', async () => {
      // tempDir is a plain non-git dir with no state - mainWorktreeRoot is omitted.
      const result = await handlePathsCommand(logger, stdout, stderr, {
        field: 'mainWorktreeRoot',
        homeDir: tmpHome,
        cwd: tempDir,
      })

      expect(result.exitCode).not.toBe(0)
      expect(stdout.data).toBe('')
      expect(stderr.data).toContain('mainWorktreeRoot')
    })

    test('is a usage error when combined with --json', async () => {
      const result = await handlePathsCommand(logger, stdout, stderr, {
        field: 'stateRoot',
        format: 'json',
        homeDir: tmpHome,
        cwd: tempDir,
      })

      expect(result.exitCode).not.toBe(0)
      expect(stdout.data).toBe('')
      expect(stderr.data.length).toBeGreaterThan(0)
    })

    test('prints effectiveLogsDir directly - the exact value the documented tail pipeline consumes', async () => {
      const { mainRepoDir, linkedWorktreeDir } = createGitRepoWithLinkedWorktree(tempDir)
      await seedState(projectStateDir(mainRepoDir, tmpHome), 'sidekick.7.log')

      const result = await handlePathsCommand(logger, stdout, stderr, {
        field: 'effectiveLogsDir',
        homeDir: tmpHome,
        cwd: linkedWorktreeDir,
      })

      expect(result.exitCode).toBe(0)
      expect(stdout.data).toBe(`${path.join(projectStateDir(mainRepoDir, tmpHome), 'logs')}\n`)
    })
  })

  describe('--help', () => {
    test('exits 0 and prints usage', async () => {
      const result = await handlePathsCommand(logger, stdout, stderr, { help: true, cwd: tempDir })

      expect(result.exitCode).toBe(0)
      expect(stdout.data).toContain('Usage: sidekick paths')
    })

    test('documents --project-dir, CLAUDE_PROJECT_DIR precedence, --field, and the effective* fields', async () => {
      const result = await handlePathsCommand(logger, stdout, stderr, { help: true, cwd: tempDir })

      expect(result.exitCode).toBe(0)
      expect(stdout.data).toContain('--project-dir')
      expect(stdout.data).toContain('CLAUDE_PROJECT_DIR')
      expect(stdout.data).toContain('--field')
      expect(stdout.data).toContain('effectiveStateRoot')
      expect(stdout.data).toContain('effectiveLogsDir')
      expect(stdout.data).toContain('stateRootHasState')
    })
  })

  describe('main-worktree detection', () => {
    test('omits main-worktree fields for a plain non-git directory with no state', async () => {
      // tempDir is a fresh mkdtemp dir - not inside any git repository.
      const result = await handlePathsCommand(logger, stdout, stderr, {
        format: 'json',
        homeDir: tmpHome,
        cwd: tempDir,
      })

      const output = JSON.parse(stdout.data) as SidekickPaths
      expect(result.exitCode).toBe(0)
      expect(output.stateRootExists).toBe(false)
      expect(output.mainWorktreeRoot).toBeUndefined()
      expect(output.mainWorktreeStateRoot).toBeUndefined()
      expect(output.mainWorktreeStateRootExists).toBeUndefined()
    })

    test('omits main-worktree fields when projectDir IS the main worktree (not linked)', async () => {
      const { mainRepoDir } = createGitRepoWithLinkedWorktree(tempDir)

      const result = await handlePathsCommand(logger, stdout, stderr, {
        format: 'json',
        homeDir: tmpHome,
        cwd: mainRepoDir,
      })

      const output = JSON.parse(stdout.data) as SidekickPaths
      expect(result.exitCode).toBe(0)
      expect(output.stateRootExists).toBe(false)
      expect(output.mainWorktreeRoot).toBeUndefined()
    })

    test('reports the main worktree as a candidate, with accurate hasState, when run from a linked worktree with no logs', async () => {
      const { mainRepoDir, linkedWorktreeDir } = createGitRepoWithLinkedWorktree(tempDir)
      // The main repo DOES have REAL state (a rotated log file, not a bare mkdir) -
      // the realistic case this feature targets: an agent working in a linked
      // worktree, where the real session state lives under the main project root.
      await seedState(projectStateDir(mainRepoDir, tmpHome))

      const result = await handlePathsCommand(logger, stdout, stderr, {
        format: 'json',
        homeDir: tmpHome,
        cwd: linkedWorktreeDir,
      })

      expect(result.exitCode).toBe(0)
      const output = JSON.parse(stdout.data) as SidekickPaths

      expect(output.stateRootHasState).toBe(false)
      expect(output.mainWorktreeRoot).toBe(mainRepoDir)
      expect(output.mainWorktreeStateRoot).toBe(projectStateDir(mainRepoDir, tmpHome))
      expect(output.mainWorktreeStateRootExists).toBe(true)
      expect(output.mainWorktreeStateRootHasState).toBe(true)

      // Human output surfaces the candidate too.
      const textStdout = new CollectingWritable()
      await handlePathsCommand(logger, textStdout, stderr, { homeDir: tmpHome, cwd: linkedWorktreeDir })
      expect(textStdout.data).toContain('mainWorktreeRoot')
      expect(textStdout.data).toContain(mainRepoDir)
    })

    test('skips the git lookup (and omits main-worktree fields) when local logs already exist', async () => {
      // Even inside a linked worktree, once the local logs/ holds a rotated log there
      // is nothing to look for and git should not be consulted at all.
      //
      // Note the predicate: LOCAL LOGS, not stateRoot existence. This test previously
      // seeded the state root with a bare mkdir and asserted no lookup happened, which
      // encoded the defect — an empty state root is precisely the case that DOES need a
      // main-worktree candidate.
      const { linkedWorktreeDir } = createGitRepoWithLinkedWorktree(tempDir)
      await seedState(projectStateDir(linkedWorktreeDir, tmpHome))

      const result = await handlePathsCommand(logger, stdout, stderr, {
        format: 'json',
        homeDir: tmpHome,
        cwd: linkedWorktreeDir,
      })

      const output = JSON.parse(stdout.data) as SidekickPaths
      expect(result.exitCode).toBe(0)
      expect(output.stateRootHasState).toBe(true)
      expect(output.mainWorktreeRoot).toBeUndefined()
      expect(output.effectiveLogsDir).toBe(output.logsDir)
    })
  })
})

describe('resolveSidekickPaths', () => {
  let tempDir: string

  beforeEach(async () => {
    const tmpBase = process.env.TMPDIR ?? '/tmp/claude'
    await fs.mkdir(tmpBase, { recursive: true })
    tempDir = await fs.realpath(await fs.mkdtemp(path.join(tmpBase, 'resolve-paths-test-')))
  })

  afterEach(async () => {
    await fs.rm(tempDir, { recursive: true, force: true })
  })

  test('derives all paths from the injected project dir, source, and home', async () => {
    const paths = await resolveSidekickPaths(tempDir, 'env', '/injected/home')

    expect(paths.projectDir).toBe(tempDir)
    expect(paths.resolvedFrom).toBe('env')
    expect(paths.configDir).toBe(`${tempDir}/.sidekick`)
    expect(paths.stateRoot).toBe(projectStateDir(tempDir, '/injected/home'))
    expect(paths.effectiveStateRoot).toBe(paths.stateRoot)
    expect(paths.effectiveLogsDir).toBe(`${paths.stateRoot}/logs`)
  })
})
