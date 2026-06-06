import { describe, it, expect } from 'vitest'
import { join } from 'node:path'
import { PathResolver } from '../state/path-resolver.js'
import { projectStateDir, userSidekickRoot } from '../sidekick-paths.js'

describe('PathResolver', () => {
  const projectRoot = '/projects/myapp'
  const stateRoot = projectStateDir(projectRoot)
  const resolver = new PathResolver(projectRoot)

  it('sessionLogsDir returns correct path for a session', () => {
    expect(resolver.sessionLogsDir('abc-123')).toBe(join(stateRoot, 'sessions', 'abc-123', 'logs'))
  })

  describe('project scope (default stateDir) redirects to ~/.sidekick/projects/<id>', () => {
    const r = new PathResolver('/Users/scott/proj')
    const root = projectStateDir('/Users/scott/proj')

    it('rootDir is the redirected project state dir', () => {
      expect(r.rootDir()).toBe(root)
    })

    it('sessionsDir/globalStateDir/logsDir hang off the redirected root', () => {
      expect(r.sessionsDir()).toBe(join(root, 'sessions'))
      expect(r.globalStateDir()).toBe(join(root, 'state'))
      expect(r.logsDir()).toBe(join(root, 'logs'))
    })
  })

  describe("user scope (stateDir '') keeps the absolute base unchanged", () => {
    const userRoot = userSidekickRoot()
    const r = new PathResolver(userRoot, '')

    it('rootDir is the absolute base, unchanged', () => {
      expect(r.rootDir()).toBe(userRoot)
    })

    it('sessionsDir hangs off the unchanged base', () => {
      expect(r.sessionsDir()).toBe(join(userRoot, 'sessions'))
    })
  })
})
