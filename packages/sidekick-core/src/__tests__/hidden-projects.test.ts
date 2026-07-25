/**
 * Tests for hidden-project detection.
 *
 * The correctness bar here is asymmetric and the tests reflect it: a false
 * "hidden" silently disables Sidekick with no error, so every malformed-input
 * case asserts `hidden: false` PLUS a logged warning.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { Logger } from '@sidekick/types'
import {
  canonicalizePath,
  isProjectHidden,
  isSameOrDescendant,
  readHiddenProjectPaths,
  resolveMainWorktreeRoot,
} from '../hidden-projects.js'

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

describe('hidden-projects', () => {
  let tmpRoot: string
  let homeDir: string
  let logger: Logger

  /** Write ~/.sidekick/core.yaml with the given raw body. */
  function writeUserCoreYaml(body: string): void {
    const dir = path.join(homeDir, '.sidekick')
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, 'core.yaml'), body, 'utf8')
  }

  /** Write a hidden list as well-formed YAML. */
  function writeHiddenList(entries: string[]): void {
    writeUserCoreYaml(`projects:\n  hidden:\n${entries.map((e) => `    - "${e}"`).join('\n')}\n`)
  }

  /** Create a real directory under the temp root and return its absolute path. */
  function mkProject(...segments: string[]): string {
    const dir = path.join(tmpRoot, ...segments)
    fs.mkdirSync(dir, { recursive: true })
    return dir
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
  // Not hidden — the default for almost every project
  // ==========================================================================

  describe('default (nothing hidden)', () => {
    it('reports not hidden when ~/.sidekick/core.yaml does not exist', () => {
      const project = mkProject('repo')
      const verdict = isProjectHidden(project, { homeDir, logger })

      expect(verdict).toEqual({ hidden: false })
      expect(logger.warn).not.toHaveBeenCalled()
    })

    it('reports not hidden when the hidden list is empty', () => {
      writeUserCoreYaml('projects:\n  hidden: []\n')
      const project = mkProject('repo')

      expect(isProjectHidden(project, { homeDir, logger }).hidden).toBe(false)
      expect(logger.warn).not.toHaveBeenCalled()
    })

    it('reports not hidden when core.yaml exists but has no projects section', () => {
      writeUserCoreYaml('logging:\n  level: debug\n')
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
      writeUserCoreYaml(`projects:\n  hidden:\n    - "  ${project}  "\n`)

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
  // Git worktrees
  // ==========================================================================

  describe('git worktrees', () => {
    /** Build a linked worktree whose `.git` file points at mainRepo/.git/worktrees/<name>. */
    function mkLinkedWorktree(mainRepo: string, worktreePath: string, name: string): void {
      fs.mkdirSync(path.join(mainRepo, '.git', 'worktrees', name), { recursive: true })
      fs.mkdirSync(worktreePath, { recursive: true })
      fs.writeFileSync(
        path.join(worktreePath, '.git'),
        `gitdir: ${path.join(mainRepo, '.git', 'worktrees', name)}\n`,
        'utf8'
      )
    }

    it('hides an out-of-tree worktree of a hidden repository', () => {
      const mainRepo = mkProject('client-repo')
      const worktree = path.join(tmpRoot, 'worktrees', 'feature-x')
      mkLinkedWorktree(mainRepo, worktree, 'feature-x')
      writeHiddenList([mainRepo])

      const verdict = isProjectHidden(worktree, { homeDir, logger })
      expect(verdict.hidden).toBe(true)
      expect(verdict.match).toBe('worktree')
      expect(verdict.matchedPath).toBe(mainRepo)
    })

    it('does NOT hide a worktree of a non-hidden repository', () => {
      const mainRepo = mkProject('open-repo')
      const worktree = path.join(tmpRoot, 'worktrees', 'feature-y')
      mkLinkedWorktree(mainRepo, worktree, 'feature-y')
      writeHiddenList([mkProject('some-other-repo')])

      expect(isProjectHidden(worktree, { homeDir, logger }).hidden).toBe(false)
    })

    it('resolveMainWorktreeRoot returns null for a normal repository', () => {
      const repo = mkProject('normal-repo')
      fs.mkdirSync(path.join(repo, '.git'), { recursive: true })

      expect(resolveMainWorktreeRoot(repo)).toBeNull()
    })

    it('resolveMainWorktreeRoot returns null when there is no .git at all', () => {
      expect(resolveMainWorktreeRoot(mkProject('not-a-repo'))).toBeNull()
    })

    it('resolveMainWorktreeRoot returns null for a submodule-style gitdir', () => {
      // Submodules also use a `.git` FILE, but the gitdir has no /worktrees/
      // segment — it must not be mistaken for a worktree.
      const sub = mkProject('submodule')
      fs.writeFileSync(path.join(sub, '.git'), `gitdir: ${path.join(tmpRoot, 'parent', '.git', 'modules', 'sub')}\n`)

      expect(resolveMainWorktreeRoot(sub)).toBeNull()
    })
  })

  // ==========================================================================
  // Fail safe — malformed config must never disable Sidekick
  // ==========================================================================

  describe('fail-safe behaviour', () => {
    it('treats unparseable YAML as NOT hidden and warns', () => {
      writeUserCoreYaml('projects:\n  hidden:\n    - "unterminated\n  : : :\n')
      const project = mkProject('repo')

      const verdict = isProjectHidden(project, { homeDir, logger })
      expect(verdict.hidden).toBe(false)
      expect(verdict.error).toBeDefined()
      expect(logger.warn).toHaveBeenCalledWith(
        'Hidden-project list unreadable; treating project as NOT hidden',
        expect.objectContaining({ projectRoot: project })
      )
    })

    it('treats a non-array hidden value as NOT hidden and warns', () => {
      writeUserCoreYaml('projects:\n  hidden: "/some/path"\n')
      const project = mkProject('repo')

      const verdict = isProjectHidden(project, { homeDir, logger })
      expect(verdict.hidden).toBe(false)
      expect(verdict.error).toContain('must be a list of absolute paths')
      expect(logger.warn).toHaveBeenCalled()
    })

    it('drops non-string entries but still honours valid ones', () => {
      const project = mkProject('client-repo')
      writeUserCoreYaml(`projects:\n  hidden:\n    - 42\n    - "${project}"\n    - null\n`)

      const verdict = isProjectHidden(project, { homeDir, logger })
      // One bad entry must not re-enable Sidekick in every other hidden project.
      expect(verdict.hidden).toBe(true)
      expect(logger.warn).toHaveBeenCalled()
    })

    it('surfaces the parse error on the verdict even when not hidden', () => {
      writeUserCoreYaml('projects:\n  hidden: 5\n')

      const { hidden, error } = isProjectHidden(mkProject('repo'), { homeDir, logger })
      expect(hidden).toBe(false)
      expect(error).toBeTruthy()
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
      writeUserCoreYaml('projects:\n  hidden: 5\n')

      expect(() => isProjectHidden(mkProject('repo'), { homeDir })).not.toThrow()
    })
  })

  // ==========================================================================
  // User scope only
  // ==========================================================================

  describe('user scope only', () => {
    it('ignores a hidden list in the PROJECT config', () => {
      const project = mkProject('repo')
      fs.mkdirSync(path.join(project, '.sidekick'), { recursive: true })
      fs.writeFileSync(
        path.join(project, '.sidekick', 'core.yaml'),
        `projects:\n  hidden:\n    - "${project}"\n`,
        'utf8'
      )

      // A project must not be able to hide itself — nor, more importantly,
      // un-hide itself. Only ~/.sidekick/core.yaml is consulted.
      expect(isProjectHidden(project, { homeDir, logger }).hidden).toBe(false)
    })

    it('a project-scope override cannot un-hide a user-hidden project', () => {
      const project = mkProject('repo')
      writeHiddenList([project])
      fs.mkdirSync(path.join(project, '.sidekick'), { recursive: true })
      fs.writeFileSync(path.join(project, '.sidekick', 'core.yaml'), 'projects:\n  hidden: []\n', 'utf8')

      expect(isProjectHidden(project, { homeDir, logger }).hidden).toBe(true)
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
    it('returns an empty list with no error when unset', () => {
      expect(readHiddenProjectPaths({ homeDir })).toEqual({ paths: [] })
    })
    it('returns the configured entries verbatim', () => {
      writeHiddenList(['/a/b', '~/c'])
      expect(readHiddenProjectPaths({ homeDir }).paths).toEqual(['/a/b', '~/c'])
    })
    it('drops empty-string entries', () => {
      writeUserCoreYaml('projects:\n  hidden:\n    - "/a/b"\n    - "   "\n')
      const result = readHiddenProjectPaths({ homeDir })
      expect(result.paths).toEqual(['/a/b'])
      expect(result.error).toBeDefined()
    })
  })
})
