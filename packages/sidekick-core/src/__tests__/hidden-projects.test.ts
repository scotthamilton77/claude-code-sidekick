/**
 * Tests for hidden-project detection.
 *
 * Two things make these tests unusual, and both are deliberate:
 *
 * 1. **Real git repositories.** Worktree resolution asks git rather than
 *    slicing the `gitdir:` string, so fabricating a `.git` file would test a
 *    shape git never produces. The relative-gitdir cases in particular only
 *    exist because git writes them (`worktree.useRelativePaths`), and what git
 *    actually writes is the whole point.
 * 2. **`process.cwd()` is moved on purpose.** A relative `gitdir:` resolved
 *    against the wrong base is the bug; a test that runs from a convenient
 *    directory would pass against the broken code.
 *
 * The correctness bar is asymmetric and splits by blast radius:
 * - list-level problems fail OPEN (nothing hidden) and must warn;
 * - per-project git-resolution problems fail CLOSED (hidden);
 * - the write path must refuse to touch a list it could not read.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { Logger } from '@sidekick/types'
import {
  canonicalizePath,
  hideProject,
  hiddenProjectsFilePath,
  HiddenProjectListUnreadableError,
  isProjectHidden,
  isSameOrDescendant,
  readHiddenProjectPaths,
  resolveMainWorktreeRoot,
  unhideProject,
} from '../hidden-projects.js'
import { loadConfig } from '../config.js'
import { createAssetResolver, getDefaultAssetsDir } from '../assets.js'

const CASE_INSENSITIVE_FS = process.platform === 'darwin' || process.platform === 'win32'

function createFakeLogger(): Logger {
  return {
    trace: vi.fn() as any,
    debug: vi.fn() as any,
    info: vi.fn() as any,
    warn: vi.fn() as any,
    error: vi.fn() as any,
    fatal: vi.fn() as any,
    child: vi.fn() as any,
  } as unknown as Logger
}

/**
 * Run git hermetically: no user/system config, deterministic identity. Our own
 * fixtures must not depend on the developer's ~/.gitconfig.
 */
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

describe('hidden-projects', () => {
  let tmpRoot: string
  let homeDir: string
  let logger: Logger

  /** Write ~/.sidekick/hidden-projects.yaml with the given raw body. */
  function writeHiddenFile(body: string): void {
    const file = hiddenProjectsFilePath(homeDir)
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, body, 'utf8')
  }

  /** Write a hidden list as well-formed YAML. */
  function writeHiddenList(entries: string[]): void {
    writeHiddenFile(`hidden:\n${entries.map((e) => `  - "${e}"`).join('\n')}\n`)
  }

  function readHiddenFileRaw(): string {
    return fs.readFileSync(hiddenProjectsFilePath(homeDir), 'utf8')
  }

  /** Create a real directory under the temp root and return its absolute path. */
  function mkProject(...segments: string[]): string {
    const dir = path.join(tmpRoot, ...segments)
    fs.mkdirSync(dir, { recursive: true })
    return dir
  }

  /** A real git repository with one commit (needed before `worktree add`). */
  function initRepo(...segments: string[]): string {
    const dir = mkProject(...segments)
    git(dir, 'init', '-q', '-b', 'main')
    git(dir, 'commit', '-q', '--allow-empty', '-m', 'init')
    return dir
  }

  /**
   * Add a real linked worktree. With `relative`, git writes
   * `gitdir: ../../…` into the worktree's `.git` file (git >= 2.48).
   */
  function addWorktree(mainRepo: string, worktreePath: string, branch: string, relative = false): string {
    fs.mkdirSync(path.dirname(worktreePath), { recursive: true })
    const prefix = relative ? ['-c', 'worktree.useRelativePaths=true'] : []
    git(mainRepo, ...prefix, 'worktree', 'add', '-q', '-b', branch, worktreePath)
    return worktreePath
  }

  /** The raw `gitdir:` line a worktree's (or submodule's) `.git` file carries. */
  function gitdirLine(dir: string): string {
    return fs.readFileSync(path.join(dir, '.git'), 'utf8').trim()
  }

  /** Run `fn` with `process.cwd()` moved to `dir`, always restoring afterwards. */
  function withCwd<T>(dir: string, fn: () => T): T {
    const previous = process.cwd()
    process.chdir(dir)
    try {
      return fn()
    } finally {
      process.chdir(previous)
    }
  }

  /** Run `fn` with a doctored PATH, always restoring afterwards. */
  function withPath<T>(value: string, fn: () => T): T {
    const previous = process.env.PATH
    process.env.PATH = value
    try {
      return fn()
    } finally {
      process.env.PATH = previous
    }
  }

  beforeEach(() => {
    // realpath the temp root: on macOS /var is a symlink to /private/var, and
    // the module canonicalises paths — comparing against the un-resolved form
    // would make every assertion accidentally exercise symlink resolution.
    tmpRoot = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'sk-hidden-')))
    homeDir = path.join(tmpRoot, 'home')
    fs.mkdirSync(homeDir, { recursive: true })
    logger = createFakeLogger()
  })

  afterEach(() => {
    fs.rmSync(tmpRoot, { recursive: true, force: true })
  })

  // ==========================================================================
  // Storage location
  // ==========================================================================

  describe('storage', () => {
    it('lives in its own user-scope file, outside the config cascade', () => {
      expect(hiddenProjectsFilePath(homeDir)).toBe(path.join(homeDir, '.sidekick', 'hidden-projects.yaml'))
    })
  })

  // ==========================================================================
  // Not hidden — the default for almost every project
  // ==========================================================================

  describe('default (nothing hidden)', () => {
    it('reports not hidden when the hidden-projects file does not exist', () => {
      const project = mkProject('repo')
      const verdict = isProjectHidden(project, { homeDir, logger })

      expect(verdict).toEqual({ hidden: false })
      expect(logger.warn).not.toHaveBeenCalled()
    })

    it('reports not hidden when the hidden list is empty', () => {
      writeHiddenFile('hidden: []\n')
      const project = mkProject('repo')

      expect(isProjectHidden(project, { homeDir, logger }).hidden).toBe(false)
      expect(logger.warn).not.toHaveBeenCalled()
    })

    it('reports not hidden when the file exists but has no hidden key', () => {
      writeHiddenFile('# nothing here yet\n')
      const project = mkProject('repo')

      expect(isProjectHidden(project, { homeDir, logger }).hidden).toBe(false)
      expect(logger.warn).not.toHaveBeenCalled()
    })
  })

  // ==========================================================================
  // Positive matching
  // ==========================================================================

  describe('matching', () => {
    it('matches an exact path', () => {
      const project = mkProject('client-repo')
      writeHiddenList([project])

      const verdict = isProjectHidden(project, { homeDir, logger })
      expect(verdict.hidden).toBe(true)
      expect(verdict.match).toBe('exact')
      expect(verdict.matchedPath).toBe(project)
    })

    it('matches a subdirectory of a hidden project', () => {
      const project = mkProject('client-repo')
      const subdir = mkProject('client-repo', 'packages', 'api')
      writeHiddenList([project])

      const verdict = isProjectHidden(subdir, { homeDir, logger })
      expect(verdict.hidden).toBe(true)
      expect(verdict.match).toBe('ancestor')
      expect(verdict.matchedPath).toBe(project)
    })

    it('matches the correct entry when several projects are hidden', () => {
      const a = mkProject('alpha')
      const b = mkProject('beta')
      writeHiddenList([a, b])

      expect(isProjectHidden(b, { homeDir, logger }).matchedPath).toBe(b)
    })

    it('ignores a trailing slash on the configured entry', () => {
      const project = mkProject('client-repo')
      writeHiddenList([`${project}/`])

      expect(isProjectHidden(project, { homeDir, logger }).hidden).toBe(true)
    })

    it('ignores a trailing slash on the project root', () => {
      const project = mkProject('client-repo')
      writeHiddenList([project])

      expect(isProjectHidden(`${project}/`, { homeDir, logger }).hidden).toBe(true)
    })

    it('normalises . and .. segments', () => {
      const project = mkProject('client-repo')
      mkProject('other')
      writeHiddenList([path.join(tmpRoot, 'other', '..', 'client-repo')])

      expect(isProjectHidden(project, { homeDir, logger }).hidden).toBe(true)
    })

    it('expands ~ in a configured entry', () => {
      const project = path.join(homeDir, 'work', 'client-repo')
      fs.mkdirSync(project, { recursive: true })
      writeHiddenList(['~/work/client-repo'])

      expect(isProjectHidden(project, { homeDir, logger }).hidden).toBe(true)
    })

    it('expands a bare ~ to the home directory', () => {
      const project = path.join(homeDir, 'anything')
      fs.mkdirSync(project, { recursive: true })
      writeHiddenList(['~'])

      // Everything under home is hidden — an extreme config, but it must behave
      // predictably rather than silently not matching.
      expect(isProjectHidden(project, { homeDir, logger }).hidden).toBe(true)
    })

    it('resolves symlinks so both spellings of a path match', () => {
      const real = mkProject('real-repo')
      const link = path.join(tmpRoot, 'linked-repo')
      fs.symlinkSync(real, link, 'dir')

      // Hide via the real path, arrive via the symlink.
      writeHiddenList([real])
      expect(isProjectHidden(link, { homeDir, logger }).hidden).toBe(true)

      // ...and the reverse.
      writeHiddenList([link])
      expect(isProjectHidden(real, { homeDir, logger }).hidden).toBe(true)
    })

    it('tolerates surrounding whitespace in a configured entry', () => {
      const project = mkProject('client-repo')
      writeHiddenFile(`hidden:\n  - "  ${project}  "\n`)

      expect(isProjectHidden(project, { homeDir, logger }).hidden).toBe(true)
    })
  })

  // ==========================================================================
  // Near misses — the dangerous direction
  // ==========================================================================

  describe('near misses', () => {
    it('does NOT match a sibling whose name shares a prefix (/a/b vs /a/bc)', () => {
      const b = mkProject('b')
      const bc = mkProject('bc')
      writeHiddenList([b])

      const verdict = isProjectHidden(bc, { homeDir, logger })
      expect(verdict.hidden).toBe(false)
      expect(verdict.match).toBeUndefined()
    })

    it('does NOT match a prefix-sharing sibling nested deeper', () => {
      mkProject('client')
      const other = mkProject('client-archive', 'src')
      writeHiddenList([path.join(tmpRoot, 'client')])

      expect(isProjectHidden(other, { homeDir, logger }).hidden).toBe(false)
    })

    it('does NOT match a PARENT of a hidden project', () => {
      const parent = mkProject('workspace')
      const child = mkProject('workspace', 'secret-repo')
      writeHiddenList([child])

      // Hiding a child must not hide the parent — containment is one-directional.
      expect(isProjectHidden(parent, { homeDir, logger }).hidden).toBe(false)
    })

    it('does NOT match an unrelated project', () => {
      writeHiddenList([mkProject('alpha')])

      expect(isProjectHidden(mkProject('beta'), { homeDir, logger }).hidden).toBe(false)
    })
  })

  // ==========================================================================
  // Case sensitivity is per-platform
  // ==========================================================================

  describe('case sensitivity', () => {
    it(`${CASE_INSENSITIVE_FS ? 'matches' : 'does not match'} a case-differing path on this platform`, () => {
      const project = mkProject('ClientRepo')
      writeHiddenList([project.toLowerCase()])

      // On macOS/Windows the filesystem is case-insensitive, so /a/ClientRepo
      // and /a/clientrepo are the same directory and must both be hidden.
      // On Linux they are different directories and must not be conflated.
      expect(isProjectHidden(project, { homeDir, logger }).hidden).toBe(CASE_INSENSITIVE_FS)
    })
  })

  // ==========================================================================
  // Git worktrees — real repositories, real `git worktree add`
  // ==========================================================================

  describe('git worktrees', () => {
    it('hides an out-of-tree worktree of a hidden repository', () => {
      const mainRepo = initRepo('client-repo')
      const worktree = addWorktree(mainRepo, path.join(tmpRoot, 'worktrees', 'feature-x'), 'feature-x')
      writeHiddenList([mainRepo])

      const verdict = isProjectHidden(worktree, { homeDir, logger })
      expect(verdict.hidden).toBe(true)
      expect(verdict.match).toBe('worktree')
      expect(verdict.matchedPath).toBe(mainRepo)
    })

    it('hides a NESTED SUBDIRECTORY of an out-of-tree worktree', () => {
      // CLAUDE_PROJECT_DIR routinely points at a subdirectory — starting Claude
      // from <worktree>/packages/api must not un-hide the repo. There is no
      // `.git` at that depth at all; git has to walk up.
      const mainRepo = initRepo('client-repo')
      const worktree = addWorktree(mainRepo, path.join(tmpRoot, 'worktrees', 'feature-x'), 'feature-x')
      const nested = path.join(worktree, 'packages', 'api')
      fs.mkdirSync(nested, { recursive: true })
      writeHiddenList([mainRepo])

      const verdict = isProjectHidden(nested, { homeDir, logger })
      expect(verdict.hidden).toBe(true)
      expect(verdict.match).toBe('worktree')
      expect(verdict.matchedPath).toBe(mainRepo)
    })

    it('hides a worktree whose gitdir is RELATIVE, from an unrelated cwd', () => {
      // git >= 2.48 with worktree.useRelativePaths writes `gitdir: ../../…`.
      // Resolving that against process.cwd() — wherever the user happened to
      // launch from — is the bug.
      const mainRepo = initRepo('real', 'main')
      const worktree = addWorktree(mainRepo, path.join(tmpRoot, 'real', 'wt', 'rel'), 'rel', true)

      // Guard: if git ever stops honouring this, the test would silently
      // degrade into the (already covered) absolute case.
      expect(gitdirLine(worktree)).toMatch(/^gitdir:\s*\.\./)

      writeHiddenList([mainRepo])
      const unrelated = mkProject('somewhere', 'else')

      const verdict = withCwd(unrelated, () => isProjectHidden(worktree, { homeDir, logger }))
      expect(verdict.hidden).toBe(true)
      expect(verdict.match).toBe('worktree')
      expect(verdict.matchedPath).toBe(mainRepo)
    })

    it('does NOT hide a relative-gitdir worktree whose path collides with a hidden entry under the cwd', () => {
      // The inverse fault: a cwd chosen so the *relative* gitdir string would
      // resolve onto a DIFFERENT, genuinely hidden repository. Resolving
      // against cwd produces a false positive — silently disabling Sidekick in
      // a project the user never hid.
      const realMain = initRepo('real', 'main')
      const worktree = addWorktree(realMain, path.join(tmpRoot, 'real', 'wt', 'rel'), 'rel', true)
      expect(gitdirLine(worktree)).toBe('gitdir: ../../main/.git/worktrees/rel')

      // `<decoy>/wt/x/../../main` === `<decoy>/main` — the hidden entry.
      const decoyMain = mkProject('decoy', 'main')
      const decoyCwd = mkProject('decoy', 'wt', 'x')
      writeHiddenList([decoyMain])

      const verdict = withCwd(decoyCwd, () => isProjectHidden(worktree, { homeDir, logger }))
      expect(verdict.hidden).toBe(false)
    })

    it('does NOT hide a worktree of a non-hidden repository', () => {
      const mainRepo = initRepo('open-repo')
      const worktree = addWorktree(mainRepo, path.join(tmpRoot, 'worktrees', 'feature-y'), 'feature-y')
      writeHiddenList([initRepo('some-other-repo')])

      expect(isProjectHidden(worktree, { homeDir, logger }).hidden).toBe(false)
    })

    it('resolveMainWorktreeRoot returns the main root for a linked worktree', () => {
      const mainRepo = initRepo('m')
      const worktree = addWorktree(mainRepo, path.join(tmpRoot, 'w'), 'wb')

      expect(resolveMainWorktreeRoot(worktree)).toEqual({ kind: 'linked-worktree', mainWorktreeRoot: mainRepo })
    })

    it('resolveMainWorktreeRoot reports not-a-linked-worktree for a normal repository', () => {
      const repo = initRepo('normal-repo')

      expect(resolveMainWorktreeRoot(repo)).toEqual({ kind: 'not-a-linked-worktree' })
    })

    it('resolveMainWorktreeRoot reports not-a-linked-worktree when there is no repository at all', () => {
      expect(resolveMainWorktreeRoot(mkProject('not-a-repo'))).toEqual({ kind: 'not-a-linked-worktree' })
    })

    it('resolveMainWorktreeRoot reports not-a-linked-worktree for a path that does not exist', () => {
      expect(resolveMainWorktreeRoot(path.join(tmpRoot, 'nope', 'gone'))).toEqual({ kind: 'not-a-linked-worktree' })
    })

    it('resolveMainWorktreeRoot reports not-a-linked-worktree for a REAL submodule', () => {
      // A submodule's `.git` is also a FILE, pointing into the superproject's
      // `.git/modules/…`. It is a different repository that happens to live
      // inside another checkout, so it must never be treated as a worktree of
      // the superproject. Built with a real `git submodule add` — a fabricated
      // gitdir line would only prove that a non-repository is not a worktree.
      const superproject = initRepo('super')
      const subSource = initRepo('sub-source')
      git(superproject, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', subSource, 'sub')
      const submodule = path.join(superproject, 'sub')

      expect(gitdirLine(submodule)).toMatch(/^gitdir:.*modules/)
      expect(resolveMainWorktreeRoot(submodule)).toEqual({ kind: 'not-a-linked-worktree' })
    })

    it('resolveMainWorktreeRoot reports not-a-linked-worktree for a worktree of a BARE repository', () => {
      // A bare repo's common git dir is `<name>.git`, whose parent is not a
      // checkout root. Same guard that excludes a worktree of a submodule.
      const source = initRepo('bare-source')
      const bare = path.join(tmpRoot, 'bare.git')
      git(tmpRoot, 'clone', '-q', '--bare', source, bare)
      const worktree = path.join(tmpRoot, 'bare-wt')
      git(bare, 'worktree', 'add', '-q', worktree)

      expect(resolveMainWorktreeRoot(worktree)).toEqual({ kind: 'not-a-linked-worktree' })
    })

    it('ignores inherited git environment variables that would redirect discovery', () => {
      // Claude Code can be launched from inside a git hook, where `git commit`
      // exports GIT_DIR to every child. Inheriting it makes rev-parse answer
      // about the wrong repository — with a plausible absolute path.
      const mainRepo = initRepo('client-repo')
      const worktree = addWorktree(mainRepo, path.join(tmpRoot, 'wt'), 'feat')
      const decoy = initRepo('decoy')

      const previous = process.env.GIT_DIR
      process.env.GIT_DIR = path.join(decoy, '.git')
      try {
        expect(resolveMainWorktreeRoot(worktree)).toEqual({ kind: 'linked-worktree', mainWorktreeRoot: mainRepo })
      } finally {
        if (previous === undefined) delete process.env.GIT_DIR
        else process.env.GIT_DIR = previous
      }
    })
  })

  // ==========================================================================
  // Ambiguous git resolution — fail CLOSED, per project
  // ==========================================================================

  describe('unresolvable git state (fail closed)', () => {
    /** A `git` on PATH that fails for a reason other than "not a repository". */
    function installBrokenGit(message: string): string {
      const bin = mkProject('fakebin')
      fs.writeFileSync(path.join(bin, 'git'), `#!/bin/sh\necho "${message}" >&2\nexit 128\n`, { mode: 0o755 })
      return bin
    }

    it('resolveMainWorktreeRoot reports unresolved when git cannot be executed', () => {
      const repo = initRepo('repo')

      expect(withPath('', () => resolveMainWorktreeRoot(repo)).kind).toBe('unresolved')
    })

    it('resolveMainWorktreeRoot reports unresolved when git fails for a non-repository reason', () => {
      const repo = initRepo('repo')
      const bin = installBrokenGit('fatal: detected dubious ownership in repository')

      const resolution = withPath(`${bin}:${process.env.PATH ?? ''}`, () => resolveMainWorktreeRoot(repo))
      expect(resolution.kind).toBe('unresolved')
      expect(resolution.kind === 'unresolved' ? resolution.error : '').toMatch(/dubious ownership/)
    })

    it('treats a project as HIDDEN when git resolution fails and something is hidden', () => {
      // One project's worth of blast radius, and the wrong guess costs a daemon
      // spawn plus an LLM call in a repo the user opted out of.
      const project = mkProject('unknown-repo')
      writeHiddenList([mkProject('client-repo')])

      const verdict = withPath('', () => isProjectHidden(project, { homeDir, logger }))

      expect(verdict.hidden).toBe(true)
      expect(verdict.errorKind).toBe('resolution-failed')
      expect(verdict.error).toBeTruthy()
      expect(logger.warn).toHaveBeenCalledWith(
        'Could not determine whether this project is a git worktree; treating it as HIDDEN',
        expect.objectContaining({ projectRoot: project })
      )
    })

    it('does NOT fail closed when nothing is hidden', () => {
      // With an empty list there is nothing a worktree could match, so git is
      // never consulted and a broken git must not disable the whole machine.
      const project = mkProject('unknown-repo')

      expect(withPath('', () => isProjectHidden(project, { homeDir, logger })).hidden).toBe(false)
    })

    it('does NOT fail closed when git answers "not a git repository"', () => {
      // A definitive negative, not an ambiguity. Otherwise every non-repo
      // directory on the machine would be hidden the moment anything is.
      const project = mkProject('plain-directory')
      writeHiddenList([mkProject('client-repo')])

      const verdict = isProjectHidden(project, { homeDir, logger })
      expect(verdict.hidden).toBe(false)
      expect(verdict.errorKind).toBeUndefined()
    })
  })

  // ==========================================================================
  // Fail safe — a malformed LIST must never disable Sidekick anywhere
  // ==========================================================================

  describe('fail-safe behaviour (list level)', () => {
    it('treats unparseable YAML as NOT hidden and warns', () => {
      writeHiddenFile('hidden:\n  - "unterminated\n  : : :\n')
      const project = mkProject('repo')

      const verdict = isProjectHidden(project, { homeDir, logger })
      expect(verdict.hidden).toBe(false)
      expect(verdict.errorKind).toBe('list-unreadable')
      expect(verdict.error).toBeDefined()
      expect(logger.warn).toHaveBeenCalledWith(
        'Hidden-project list unreadable; treating project as NOT hidden',
        expect.objectContaining({ projectRoot: project })
      )
    })

    it('treats a non-list hidden value as NOT hidden and warns', () => {
      writeHiddenFile('hidden: /not/a/list\n')
      const project = mkProject('repo')

      const verdict = isProjectHidden(project, { homeDir, logger })
      expect(verdict.hidden).toBe(false)
      expect(verdict.errorKind).toBe('list-unreadable')
      expect(verdict.error).toContain('must be a list of absolute paths')
      expect(logger.warn).toHaveBeenCalled()
    })

    it('treats a non-mapping document as NOT hidden and warns', () => {
      writeHiddenFile('- /a/b\n- /c/d\n')

      const verdict = isProjectHidden(mkProject('repo'), { homeDir, logger })
      expect(verdict.hidden).toBe(false)
      expect(verdict.errorKind).toBe('list-unreadable')
    })

    it('drops non-string entries but still honours valid ones', () => {
      const project = mkProject('client-repo')
      writeHiddenFile(`hidden:\n  - 42\n  - "${project}"\n  - null\n`)

      const verdict = isProjectHidden(project, { homeDir, logger })
      // One bad entry must not re-enable Sidekick in every other hidden project.
      expect(verdict.hidden).toBe(true)
      expect(logger.warn).toHaveBeenCalledWith(
        'Hidden-project list contains unusable entries; ignoring them',
        expect.objectContaining({ projectRoot: project })
      )
    })

    it('does not raise a list-level error for merely-dropped entries', () => {
      // A one-line typo must not make callers announce "nothing is hidden
      // anywhere", which is what a machine-wide `error` on the verdict means.
      writeHiddenFile(`hidden:\n  - 42\n  - "${mkProject('client-repo')}"\n`)

      const verdict = isProjectHidden(mkProject('elsewhere'), { homeDir, logger })
      expect(verdict.hidden).toBe(false)
      expect(verdict.errorKind).toBeUndefined()
      expect(verdict.error).toBeUndefined()
    })

    it('does not throw when the project root does not exist', () => {
      writeHiddenList([mkProject('client-repo')])

      expect(() => isProjectHidden(path.join(tmpRoot, 'nope', 'gone'), { homeDir, logger })).not.toThrow()
    })

    it('still matches a hidden entry whose directory does not exist on disk', () => {
      // A repo can be hidden before it is cloned, or after it is deleted.
      const ghost = path.join(tmpRoot, 'not-cloned-yet')
      writeHiddenList([ghost])

      expect(isProjectHidden(ghost, { homeDir, logger }).hidden).toBe(true)
    })

    it('works without a logger', () => {
      writeHiddenFile('hidden: 5\n')

      expect(() => isProjectHidden(mkProject('repo'), { homeDir })).not.toThrow()
    })
  })

  // ==========================================================================
  // Bootstrap must survive a malformed hidden list (the reason storage moved)
  // ==========================================================================

  describe('config bootstrap', () => {
    /** The real asset resolver, so the real shipped defaults are exercised. */
    function realAssets(): ReturnType<typeof createAssetResolver> {
      return createAssetResolver({ defaultAssetsDir: getDefaultAssetsDir(), projectRoot: tmpRoot })
    }

    it('loads config from the shipped defaults', () => {
      // Guards the removal itself: if `projects:` survived in
      // core.defaults.yaml, the strict CoreConfigSchema rejects it as an
      // unrecognized key and every command on the machine fails at bootstrap.
      const config = loadConfig({ projectRoot: mkProject('repo'), homeDir, assets: realAssets() })

      expect(config.core.daemon.projects.retentionDays).toBe(30)
      expect((config.core as unknown as Record<string, unknown>).projects).toBeUndefined()
    })

    it('a malformed hidden list cannot break config loading', () => {
      // This is the crash the move exists to remove: the list used to be a
      // `.strict()` member of CoreConfigSchema, so `hidden: /not/a/list` threw
      // inside loadConfig() — during bootstrap, for EVERY project on the
      // machine, upstream of every fail-safe below.
      writeHiddenFile('hidden: /not/a/list\n')
      const project = mkProject('repo')

      expect(() => loadConfig({ projectRoot: project, homeDir, assets: realAssets() })).not.toThrow()

      // ...and the fail-safe is now actually reachable.
      const verdict = isProjectHidden(project, { homeDir, logger })
      expect(verdict.hidden).toBe(false)
      expect(verdict.errorKind).toBe('list-unreadable')
      expect(logger.warn).toHaveBeenCalledWith(
        'Hidden-project list unreadable; treating project as NOT hidden',
        expect.objectContaining({ projectRoot: project })
      )
    })

    it('a hidden list that is unreadable (not merely malformed) cannot break config loading', () => {
      fs.mkdirSync(hiddenProjectsFilePath(homeDir), { recursive: true })
      const project = mkProject('repo')

      expect(() => loadConfig({ projectRoot: project, homeDir, assets: realAssets() })).not.toThrow()
      expect(isProjectHidden(project, { homeDir, logger }).errorKind).toBe('list-unreadable')
    })
  })

  // ==========================================================================
  // User scope only
  // ==========================================================================

  describe('user scope only', () => {
    it('ignores a hidden-projects file inside the project', () => {
      const project = mkProject('repo')
      fs.mkdirSync(path.join(project, '.sidekick'), { recursive: true })
      fs.writeFileSync(path.join(project, '.sidekick', 'hidden-projects.yaml'), `hidden:\n  - "${project}"\n`, 'utf8')

      // A project must not be able to hide itself — nor, more importantly,
      // un-hide itself. Only the user-scope file is consulted.
      expect(isProjectHidden(project, { homeDir, logger }).hidden).toBe(false)
    })

    it('a project-scope file cannot un-hide a user-hidden project', () => {
      const project = mkProject('repo')
      writeHiddenList([project])
      fs.mkdirSync(path.join(project, '.sidekick'), { recursive: true })
      fs.writeFileSync(path.join(project, '.sidekick', 'hidden-projects.yaml'), 'hidden: []\n', 'utf8')

      expect(isProjectHidden(project, { homeDir, logger }).hidden).toBe(true)
    })
  })

  // ==========================================================================
  // The write path
  // ==========================================================================

  describe('hideProject / unhideProject', () => {
    it('creates the file and the entry round-trips', () => {
      const project = mkProject('client-repo')

      const result = hideProject(project, { homeDir, logger })
      expect(result.changed).toBe(true)
      expect(result.filePath).toBe(hiddenProjectsFilePath(homeDir))
      expect(readHiddenProjectPaths({ homeDir }).paths).toEqual([project])
      expect(isProjectHidden(project, { homeDir, logger }).hidden).toBe(true)
    })

    it('preserves existing entries when adding one', () => {
      const first = mkProject('first')
      const second = mkProject('second')
      writeHiddenList([first])

      hideProject(second, { homeDir, logger })
      expect(readHiddenProjectPaths({ homeDir }).paths).toEqual([first, second])
    })

    it('is idempotent', () => {
      const project = mkProject('client-repo')
      hideProject(project, { homeDir, logger })

      const again = hideProject(`${project}/`, { homeDir, logger })
      expect(again.changed).toBe(false)
      expect(readHiddenProjectPaths({ homeDir }).paths).toEqual([project])
    })

    it('unhide removes only the matching entry', () => {
      const keep = mkProject('keep')
      const drop = mkProject('drop')
      writeHiddenList([keep, drop])

      const result = unhideProject(drop, { homeDir, logger })
      expect(result.changed).toBe(true)
      expect(readHiddenProjectPaths({ homeDir }).paths).toEqual([keep])
    })

    it('unhide is a no-op for a path that is not an entry', () => {
      const keep = mkProject('keep')
      writeHiddenList([keep])

      expect(unhideProject(mkProject('other'), { homeDir, logger }).changed).toBe(false)
      expect(readHiddenProjectPaths({ homeDir }).paths).toEqual([keep])
    })

    it('the written file is re-readable and keeps its explanatory header', () => {
      hideProject(mkProject('client-repo'), { homeDir, logger })

      expect(readHiddenFileRaw().startsWith('#')).toBe(true)
      expect(readHiddenProjectPaths({ homeDir }).error).toBeUndefined()
    })

    it('hideProject REFUSES an unreadable list and leaves the existing entries on disk', () => {
      // The data-loss path: the read returns `paths: []` on failure, so a write
      // that trusts it persists a one-entry list and silently un-hides every
      // other project. Assertion (b) is what catches that — a version that
      // wrote and then threw would still satisfy (a).
      const existing = mkProject('client-repo')
      writeHiddenFile(`hidden:\n  - "${existing}"\n  bad indent: [\n`)
      const before = readHiddenFileRaw()

      expect(() => hideProject(mkProject('new-repo'), { homeDir, logger })).toThrow(HiddenProjectListUnreadableError)

      expect(readHiddenFileRaw()).toBe(before)
      expect(readHiddenFileRaw()).toContain(existing)
    })

    it('unhideProject REFUSES an unreadable list and leaves the existing entries on disk', () => {
      const existing = mkProject('client-repo')
      writeHiddenFile(`hidden:\n  - "${existing}"\n  bad indent: [\n`)
      const before = readHiddenFileRaw()

      expect(() => unhideProject(existing, { homeDir, logger })).toThrow(HiddenProjectListUnreadableError)

      expect(readHiddenFileRaw()).toBe(before)
      expect(readHiddenFileRaw()).toContain(existing)
    })

    it('the refusal names the file and says why', () => {
      writeHiddenFile('hidden: /not/a/list\n')

      let thrown: unknown
      try {
        hideProject(mkProject('new-repo'), { homeDir, logger })
      } catch (err) {
        thrown = err
      }

      expect(thrown).toBeInstanceOf(HiddenProjectListUnreadableError)
      expect((thrown as HiddenProjectListUnreadableError).filePath).toBe(hiddenProjectsFilePath(homeDir))
      expect((thrown as Error).message).toMatch(/Refusing to modify the hidden-project list/)
      expect((thrown as Error).message).toContain(hiddenProjectsFilePath(homeDir))
    })

    it('still writes when entries were merely dropped', () => {
      // A non-path entry protected nothing, so rewriting without it loses no
      // hiding. Refusing here would make the list unrepairable from the CLI.
      const existing = mkProject('client-repo')
      writeHiddenFile(`hidden:\n  - 42\n  - "${existing}"\n`)

      const result = hideProject(mkProject('new-repo'), { homeDir, logger })
      expect(result.changed).toBe(true)
      expect(readHiddenProjectPaths({ homeDir }).paths).toContain(existing)
    })
  })

  // ==========================================================================
  // Unit-level helpers
  // ==========================================================================

  describe('isSameOrDescendant', () => {
    const sep = path.sep
    it('accepts an identical path', () => {
      expect(isSameOrDescendant(`${sep}a${sep}b`, `${sep}a${sep}b`)).toBe(true)
    })
    it('accepts a descendant', () => {
      expect(isSameOrDescendant(`${sep}a${sep}b${sep}c`, `${sep}a${sep}b`)).toBe(true)
    })
    it('rejects a prefix-sharing sibling', () => {
      expect(isSameOrDescendant(`${sep}a${sep}bc`, `${sep}a${sep}b`)).toBe(false)
    })
    it('rejects an ancestor', () => {
      expect(isSameOrDescendant(`${sep}a`, `${sep}a${sep}b`)).toBe(false)
    })
    it('handles a base that already ends in a separator', () => {
      expect(isSameOrDescendant(`${sep}a${sep}b${sep}c`, `${sep}a${sep}b${sep}`)).toBe(true)
      expect(isSameOrDescendant(`${sep}a${sep}bc`, `${sep}a${sep}b${sep}`)).toBe(false)
    })
  })

  describe('canonicalizePath', () => {
    it('strips trailing separators', () => {
      const p = mkProject('x')
      expect(canonicalizePath(`${p}${path.sep}`, homeDir)).toBe(canonicalizePath(p, homeDir))
    })
    it('returns an absolute path for a lexical (non-existent) input', () => {
      expect(path.isAbsolute(canonicalizePath('/no/such/dir/', homeDir))).toBe(true)
    })
  })

  describe('readHiddenProjectPaths', () => {
    it('reports an intact empty list when the file is absent', () => {
      expect(readHiddenProjectPaths({ homeDir })).toEqual({ paths: [], intact: true })
    })
    it('reports an intact empty list for an empty file', () => {
      writeHiddenFile('')
      expect(readHiddenProjectPaths({ homeDir })).toEqual({ paths: [], intact: true })
    })
    it('returns the configured entries verbatim', () => {
      writeHiddenList(['/a/b', '~/c'])
      expect(readHiddenProjectPaths({ homeDir }).paths).toEqual(['/a/b', '~/c'])
    })
    it('drops empty-string entries but stays intact', () => {
      writeHiddenFile('hidden:\n  - "/a/b"\n  - "   "\n')
      const result = readHiddenProjectPaths({ homeDir })
      expect(result.paths).toEqual(['/a/b'])
      expect(result.intact).toBe(true)
      expect(result.error).toBeDefined()
    })
    it('is NOT intact when the value is the wrong shape', () => {
      writeHiddenFile('hidden: 5\n')
      expect(readHiddenProjectPaths({ homeDir }).intact).toBe(false)
    })
  })
})
