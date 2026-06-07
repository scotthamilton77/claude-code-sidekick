import { afterEach, describe, it, expect, vi } from 'vitest'
import os from 'node:os'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { userSidekickRoot, projectStateDir, resolveHome } from '../sidekick-paths.js'

describe('sidekick-paths', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('userSidekickRoot returns ~/.sidekick', () => {
    expect(userSidekickRoot()).toBe(join(homedir(), '.sidekick'))
  })

  it('projectStateDir encodes the project path under ~/.sidekick/projects', () => {
    const projectRoot = '/Users/scott/src/projects/claude-code-sidekick'
    expect(projectStateDir(projectRoot)).toBe(
      join(homedir(), '.sidekick', 'projects', '-Users-scott-src-projects-claude-code-sidekick')
    )
  })

  it('projectStateDir reuses encodeProjectPath (slash -> dash)', () => {
    expect(projectStateDir('/a/b')).toBe(join(homedir(), '.sidekick', 'projects', '-a-b'))
  })

  it('userSidekickRoot accepts an explicit home', () => {
    expect(userSidekickRoot('/tmp/home')).toBe('/tmp/home/.sidekick')
  })

  it('projectStateDir accepts an explicit home', () => {
    expect(projectStateDir('/a/b', '/tmp/home')).toBe(join('/tmp/home', '.sidekick', 'projects', '-a-b'))
  })

  it('default home is mockable via vi.spyOn(os, "homedir")', () => {
    vi.spyOn(os, 'homedir').mockReturnValue('/tmp/spied-home')
    expect(userSidekickRoot()).toBe('/tmp/spied-home/.sidekick')
    expect(projectStateDir('/a/b')).toBe(join('/tmp/spied-home', '.sidekick', 'projects', '-a-b'))
  })

  // Empty/whitespace home must NOT leak through as a CWD-relative path.
  // `join('', '.sidekick')` === '.sidekick' (relative to CWD) — a silent footgun
  // when HOME is unset (Windows uses USERPROFILE) or explicitly empty.
  describe('resolveHome coerces a blank home to the real OS home', () => {
    it('treats undefined as the OS home', () => {
      expect(resolveHome(undefined)).toBe(homedir())
    })

    it('treats an empty string as the OS home', () => {
      expect(resolveHome('')).toBe(homedir())
    })

    it('treats a whitespace-only string as the OS home', () => {
      expect(resolveHome('   ')).toBe(homedir())
    })

    it('passes a real home through unchanged', () => {
      expect(resolveHome('/tmp/home')).toBe('/tmp/home')
    })
  })

  it('userSidekickRoot resolves an empty home under the OS home, not CWD', () => {
    expect(userSidekickRoot('')).toBe(join(homedir(), '.sidekick'))
  })

  it('projectStateDir resolves an empty home under the OS home, not CWD', () => {
    expect(projectStateDir('/a/b', '')).toBe(join(homedir(), '.sidekick', 'projects', '-a-b'))
  })
})
