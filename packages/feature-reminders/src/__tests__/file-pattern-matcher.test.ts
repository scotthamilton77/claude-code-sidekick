import { describe, it, expect } from 'vitest'
import { matchesFilePatterns } from '../file-pattern-matcher.js'
import { DEFAULT_SOURCE_CODE_PATTERNS, DEFAULT_VERIFICATION_TOOLS } from '../types.js'

describe('matchesFilePatterns', () => {
  describe('positive patterns only', () => {
    it('matches a relative path', () => {
      expect(matchesFilePatterns('packages/core/src/index.ts', ['**/*.ts'])).toBe(true)
    })

    it('matches an absolute path', () => {
      expect(matchesFilePatterns('/Users/dev/proj/packages/core/src/index.ts', ['**/*.ts'])).toBe(true)
    })

    it('matches a bare filename', () => {
      expect(matchesFilePatterns('index.ts', ['**/*.ts'])).toBe(true)
    })

    it('returns false when no pattern matches', () => {
      expect(matchesFilePatterns('README.md', ['**/*.ts', '**/*.yaml'])).toBe(false)
    })

    it('returns false for an empty pattern list', () => {
      expect(matchesFilePatterns('index.ts', [])).toBe(false)
    })

    it('returns false for an empty path', () => {
      expect(matchesFilePatterns('', ['**/*.ts'])).toBe(false)
    })
  })

  describe('exclusion patterns', () => {
    it('excludes a path matched by a "!" entry', () => {
      expect(matchesFilePatterns('assets/sidekick/personas/marvin.yaml', ['**/*.yaml', '!**/assets/**/*.yaml'])).toBe(
        false
      )
    })

    it('still matches paths outside the exclusion', () => {
      expect(matchesFilePatterns('config/app.yaml', ['**/*.yaml', '!**/assets/**/*.yaml'])).toBe(true)
    })

    it('does not let an exclusion widen the positive set', () => {
      // picomatch's raw array form would return true here: '!**/assets/**/*.yaml'
      // matches any path that is not an assets YAML, including .ts files.
      expect(matchesFilePatterns('packages/core/src/index.ts', ['**/*.yaml', '!**/assets/**/*.yaml'])).toBe(false)
    })

    it('applies exclusions regardless of order', () => {
      expect(matchesFilePatterns('assets/x.yaml', ['!**/assets/**/*.yaml', '**/*.yaml'])).toBe(false)
    })

    it('matches nothing when only exclusions are given', () => {
      expect(matchesFilePatterns('packages/core/src/index.ts', ['!**/assets/**'])).toBe(false)
    })

    it('ignores a bare "!" entry rather than excluding everything', () => {
      expect(matchesFilePatterns('index.ts', ['**/*.ts', '!'])).toBe(true)
    })
  })

  describe('DEFAULT_SOURCE_CODE_PATTERNS', () => {
    const matches = (p: string): boolean => matchesFilePatterns(p, DEFAULT_SOURCE_CODE_PATTERNS)

    it.each([
      'packages/feature-reminders/src/types.ts',
      '/Users/dev/proj/packages/core/src/index.ts',
      'scripts/build.sh',
      'pyproject.toml',
      'docker-compose.yml',
      'package.json',
      'assets/icons/render.ts',
    ])('treats %s as source', (path) => {
      expect(matches(path)).toBe(true)
    })

    it.each([
      'assets/sidekick/reminders/user-prompt-submit.yaml',
      'assets/sidekick/personas/marvin.yaml',
      'assets/sidekick/defaults/features/reminders.defaults.yaml',
      '/Users/dev/proj/assets/sidekick/prompts/session-summary.yaml',
      'assets/config.yml',
      'content/posts/hello.yaml',
      'docs/ARCHITECTURE.md',
    ])('does not treat %s as source', (path) => {
      expect(matches(path)).toBe(false)
    })

    it('does not reach into dot-directories (pre-existing picomatch default)', () => {
      // picomatch's `dot` option defaults to false, so `**` never descends into
      // .github/ etc. Documented here so the miss is not mistaken for one of
      // the `!` exclusions above.
      expect(matches('.github/workflows/ci.yaml')).toBe(false)
    })
  })

  describe('default clearing_patterns are unaffected', () => {
    it('matches source files for every verification tool', () => {
      for (const [toolName, config] of Object.entries(DEFAULT_VERIFICATION_TOOLS)) {
        expect(matchesFilePatterns('packages/core/src/index.ts', config.clearing_patterns), toolName).toBe(true)
      }
    })

    it('does not match YAML for any verification tool', () => {
      for (const [toolName, config] of Object.entries(DEFAULT_VERIFICATION_TOOLS)) {
        expect(matchesFilePatterns('assets/sidekick/personas/marvin.yaml', config.clearing_patterns), toolName).toBe(
          false
        )
      }
    })
  })
})
