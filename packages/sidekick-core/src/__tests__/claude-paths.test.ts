import { describe, it, expect, afterEach, vi } from 'vitest'
import { encodeProjectPath, reconstructTranscriptPath, claudeConfigDir } from '../claude-paths'
import { homedir } from 'os'
import path from 'path'

describe('claude-paths', () => {
  describe('encodeProjectPath', () => {
    it('should replace forward slashes with dashes', () => {
      expect(encodeProjectPath('/Users/scott/project')).toBe('-Users-scott-project')
    })

    it('should handle paths with multiple segments', () => {
      expect(encodeProjectPath('/home/user/src/my-app')).toBe('-home-user-src-my-app')
    })

    it('should handle root path', () => {
      expect(encodeProjectPath('/')).toBe('-')
    })
  })

  describe('claudeConfigDir', () => {
    afterEach(() => {
      vi.unstubAllEnvs()
    })

    it('returns CLAUDE_CONFIG_DIR verbatim when set', () => {
      vi.stubEnv('CLAUDE_CONFIG_DIR', '/Users/scott/home2/.claude')
      expect(claudeConfigDir()).toBe('/Users/scott/home2/.claude')
    })

    it('takes precedence over an explicitly injected home', () => {
      vi.stubEnv('CLAUDE_CONFIG_DIR', '/redirected/.claude')
      expect(claudeConfigDir('/Users/scott')).toBe('/redirected/.claude')
    })

    it('falls back to <home>/.claude when env is unset', () => {
      vi.stubEnv('CLAUDE_CONFIG_DIR', '')
      expect(claudeConfigDir('/Users/scott')).toBe(path.join('/Users/scott', '.claude'))
    })

    it('ignores blank/whitespace CLAUDE_CONFIG_DIR', () => {
      vi.stubEnv('CLAUDE_CONFIG_DIR', '   ')
      expect(claudeConfigDir('/Users/scott')).toBe(path.join('/Users/scott', '.claude'))
    })

    it('defaults home to os.homedir() when neither env nor home is given', () => {
      vi.stubEnv('CLAUDE_CONFIG_DIR', '')
      expect(claudeConfigDir()).toBe(path.join(homedir(), '.claude'))
    })
  })

  describe('reconstructTranscriptPath', () => {
    afterEach(() => {
      vi.unstubAllEnvs()
    })

    it('should build correct transcript path under <home>/.claude when env unset', () => {
      vi.stubEnv('CLAUDE_CONFIG_DIR', '')
      const projectDir = '/Users/scott/project'
      const sessionId = 'abc-123-def'
      const result = reconstructTranscriptPath(projectDir, sessionId)

      expect(result).toBe(path.join(homedir(), '.claude', 'projects', '-Users-scott-project', 'abc-123-def.jsonl'))
    })

    it('should handle complex project paths', () => {
      vi.stubEnv('CLAUDE_CONFIG_DIR', '')
      const projectDir = '/home/user/src/projects/my-app'
      const sessionId = 'session-uuid'
      const result = reconstructTranscriptPath(projectDir, sessionId)

      expect(result).toBe(
        path.join(homedir(), '.claude', 'projects', '-home-user-src-projects-my-app', 'session-uuid.jsonl')
      )
    })

    it('honors CLAUDE_CONFIG_DIR when redirected', () => {
      vi.stubEnv('CLAUDE_CONFIG_DIR', '/Users/scott/home2/.claude')
      const result = reconstructTranscriptPath('/Users/scott/project', 'abc-123-def')

      expect(result).toBe(
        path.join('/Users/scott/home2/.claude', 'projects', '-Users-scott-project', 'abc-123-def.jsonl')
      )
    })
  })
})
