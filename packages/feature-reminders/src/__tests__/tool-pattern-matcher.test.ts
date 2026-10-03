import { describe, it, expect } from 'vitest'
import { matchesToolPattern, findMatchingPattern } from '../tool-pattern-matcher.js'
import type { ToolPattern } from '../types.js'

describe('matchesToolPattern', () => {
  // Exact matches
  it('matches exact command', () => {
    expect(matchesToolPattern('pnpm build', 'pnpm build')).toBe(true)
  })

  it('matches single-token tool', () => {
    expect(matchesToolPattern('vitest', 'vitest')).toBe(true)
  })

  // Anchored first token
  it('rejects when first token differs', () => {
    expect(matchesToolPattern('echo pnpm build', 'pnpm build')).toBe(false)
  })

  it('rejects arbitrary words containing pattern tokens', () => {
    expect(matchesToolPattern('this contains pnpm and build', 'pnpm build')).toBe(false)
  })

  // Subsequence matching (skipping flags)
  it('matches pnpm with --filter flag between manager and subcommand', () => {
    expect(matchesToolPattern('pnpm --filter @sidekick/core build', 'pnpm build')).toBe(true)
  })

  it('matches pnpm with --filter and extra trailing args', () => {
    expect(matchesToolPattern('pnpm --filter @sidekick/core test -- --exclude foo', 'pnpm test')).toBe(true)
  })

  it('matches with multiple flags between anchors', () => {
    expect(matchesToolPattern('pnpm --filter foo --recursive build --verbose', 'pnpm build')).toBe(true)
  })

  // Wildcard matching
  it('matches wildcard pattern for workspace name', () => {
    expect(matchesToolPattern('pnpm --filter @sidekick/core build', 'pnpm --filter * build')).toBe(true)
  })

  it('matches yarn workspace wildcard', () => {
    expect(matchesToolPattern('yarn workspace my-pkg test', 'yarn workspace * test')).toBe(true)
  })

  // Trailing args (ignored)
  it('matches when command has trailing args', () => {
    expect(matchesToolPattern('pnpm test -- --run src/foo.test.ts', 'pnpm test')).toBe(true)
  })

  it('matches single tool with trailing file arg', () => {
    expect(matchesToolPattern('vitest src/foo.test.ts', 'vitest')).toBe(true)
  })

  // Chained commands
  it('matches in second segment of && chain', () => {
    expect(matchesToolPattern('pnpm build && pnpm test', 'pnpm test')).toBe(true)
  })

  it('matches in first segment of && chain', () => {
    expect(matchesToolPattern('pnpm build && pnpm test', 'pnpm build')).toBe(true)
  })

  it('matches across || operator', () => {
    expect(matchesToolPattern('pnpm build || echo failed', 'pnpm build')).toBe(true)
  })

  it('matches across ; operator', () => {
    expect(matchesToolPattern('pnpm build; pnpm lint', 'pnpm lint')).toBe(true)
  })

  // Non-matches
  it('rejects different package manager', () => {
    expect(matchesToolPattern('npm run build', 'pnpm build')).toBe(false)
  })

  it('rejects when subcommand is absent', () => {
    expect(matchesToolPattern('pnpm install', 'pnpm build')).toBe(false)
  })

  it('rejects empty command', () => {
    expect(matchesToolPattern('', 'pnpm build')).toBe(false)
  })

  it('rejects empty pattern', () => {
    expect(matchesToolPattern('pnpm build', '')).toBe(false)
  })

  // Whitespace handling
  it('matches pattern with leading/trailing whitespace', () => {
    expect(matchesToolPattern('pnpm build', '  pnpm build  ')).toBe(true)
  })

  it('rejects whitespace-only pattern', () => {
    expect(matchesToolPattern('pnpm build', '   ')).toBe(false)
  })

  // Multi-token tool patterns
  it('matches tsc --noEmit with extra flags', () => {
    expect(matchesToolPattern('tsc --noEmit --pretty', 'tsc --noEmit')).toBe(true)
  })

  it('matches python -m pytest', () => {
    expect(matchesToolPattern('python -m pytest tests/', 'python -m pytest')).toBe(true)
  })

  it('matches cmake --build with path', () => {
    expect(matchesToolPattern('cmake --build ./build', 'cmake --build')).toBe(true)
  })

  // Runner-aware matching (unanchored when runner prefix detected)
  const runners = [
    { prefix: 'uv run' },
    { prefix: 'npx' },
    { prefix: 'poetry run' },
    { prefix: 'pnpm' },
    { prefix: 'pnpm dlx' },
    { prefix: 'pnpm exec' },
    { prefix: 'bundle exec' },
    { prefix: 'dotnet tool run' },
  ]

  it('matches single-token tool through runner', () => {
    expect(matchesToolPattern('uv run mypy --strict', 'mypy', runners)).toBe(true)
  })

  it('matches single-token tool through single-token runner', () => {
    expect(matchesToolPattern('npx jest src/', 'jest', runners)).toBe(true)
  })

  it('matches multi-token tool through runner', () => {
    expect(matchesToolPattern('uv run python -m pytest tests/', 'python -m pytest', runners)).toBe(true)
  })

  it('matches tool through runner with flags between', () => {
    expect(matchesToolPattern('uv run --python 3.11 mypy --strict', 'mypy', runners)).toBe(true)
  })

  it('matches longest runner prefix (pnpm dlx beats pnpm)', () => {
    expect(matchesToolPattern('pnpm dlx jest src/', 'jest', runners)).toBe(true)
  })

  it('matches wildcard pattern through runner', () => {
    expect(matchesToolPattern('npx pnpm --filter @scope/pkg build', 'pnpm --filter * build', runners)).toBe(true)
  })

  it('does not false-positive on tool name as substring in flag value', () => {
    expect(matchesToolPattern('uv run sometool --formatter=mypy', 'mypy', runners)).toBe(false)
  })

  it('does not false-positive on tool name as partial token', () => {
    expect(matchesToolPattern('uv run mypy123', 'mypy', runners)).toBe(false)
  })

  it('matches runner-wrapped command in chained segments', () => {
    expect(matchesToolPattern('uv run mypy src/ && uv run pytest tests/', 'pytest', runners)).toBe(true)
  })

  it('matches runner-wrapped command in chained segments (first segment)', () => {
    expect(matchesToolPattern('uv run mypy src/ && uv run pytest tests/', 'mypy', runners)).toBe(true)
  })

  it('still uses anchored matching when no runner matches', () => {
    expect(matchesToolPattern('echo mypy', 'mypy', runners)).toBe(false)
  })

  it('still uses anchored matching when runners is empty', () => {
    expect(matchesToolPattern('uv run mypy', 'mypy', [])).toBe(false)
  })

  it('still uses anchored matching when runners is undefined', () => {
    expect(matchesToolPattern('uv run mypy', 'mypy')).toBe(false)
  })

  it('matches 3-token runner prefix', () => {
    expect(matchesToolPattern('dotnet tool run formatter --check', 'formatter', runners)).toBe(true)
  })

  it('does not match runner prefix as a substring of first token', () => {
    expect(matchesToolPattern('npxtra jest', 'jest', runners)).toBe(false)
  })

  // Version-pinned command tokens (`name@spec` matches pattern token `name`)
  describe('version-pinned tokens', () => {
    it.each([
      ['npx pnpm@12.8.1 typecheck', 'pnpm typecheck'],
      ['npx pnpm@12.8.1 test', 'pnpm test'],
      ['npx pnpm@12.8.1 build', 'pnpm build'],
      ['npx pnpm@12.8.1 lint', 'pnpm lint'],
      ['npx pnpm@12.8.1 --filter @scope/pkg build', 'pnpm --filter * build'],
      ['npx eslint@9 .', 'eslint'],
      ['npx tsc@5.9.3 --noEmit', 'tsc --noEmit'],
      ['npx tsc@5.9 -p .', 'tsc'],
      ['pnpm dlx vitest@4 run', 'vitest'],
      ['pnpm exec jest@^29 src/', 'jest'],
      ['npx eslint@latest .', 'eslint'],
      ['npx pnpm@^9 test', 'pnpm test'],
      ['npx yarn@1.22.22-rc.1+sha.abc test', 'yarn test'],
      ['uv run ruff@0.5.0 check', 'ruff'],
    ])('runner: %s matches %s', (command, pattern) => {
      expect(matchesToolPattern(command, pattern, runners)).toBe(true)
    })

    it('anchored: bare pinned first token matches', () => {
      expect(matchesToolPattern('pnpm@12.8.1 test', 'pnpm test')).toBe(true)
    })

    it('anchored: pinned non-first token matches', () => {
      expect(matchesToolPattern('python -m pytest@8 tests/', 'python -m pytest')).toBe(true)
    })

    it('chained: pinned tool in a later segment matches', () => {
      expect(matchesToolPattern('cd app && npx pnpm@12.8.1 typecheck', 'pnpm typecheck', runners)).toBe(true)
    })

    it('scoped package pin strips to the scoped name, not the scope', () => {
      expect(matchesToolPattern('npx @biomejs/biome@1.9.4 check', '@biomejs/biome', runners)).toBe(true)
      expect(matchesToolPattern('npx @biomejs/biome@1.9.4 check', '@biomejs', runners)).toBe(false)
    })

    it('unpinned scoped package is not treated as a pin', () => {
      expect(matchesToolPattern('npx @biomejs/biome check', '@biomejs/biome', runners)).toBe(true)
      expect(matchesToolPattern('npx @biomejs/biome check', '@biomejs', runners)).toBe(false)
    })

    it('pinned pattern token matches only the identical pinned command token', () => {
      expect(matchesToolPattern('npx pnpm@9 test', 'pnpm@9 test', runners)).toBe(true)
      expect(matchesToolPattern('npx pnpm test', 'pnpm@9 test', runners)).toBe(false)
      expect(matchesToolPattern('npx pnpm@10 test', 'pnpm@9 test', runners)).toBe(false)
    })

    it('pinned name must equal the pattern token exactly', () => {
      expect(matchesToolPattern('npx pnpmx@1 test', 'pnpm test', runners)).toBe(false)
      expect(matchesToolPattern('npx eslint-plugin-foo@1 .', 'eslint', runners)).toBe(false)
    })

    it.each([
      ['git@github.com:org/repo.git', 'git'], // scp-style remote: spec carries `:` and `/`
      ['--flag@1', '--flag'], // a flag is not a package name
      ['./bin@1', './bin'], // a path is not a package name
      ['pnpm@', 'pnpm'], // empty spec
      ['pkg@1@2', 'pkg'], // more than one separator
    ])('non-pin @ token %s does not match %s', (token, patternToken) => {
      expect(matchesToolPattern(`npx ${token} test`, `${patternToken} test`, runners)).toBe(false)
      expect(matchesToolPattern(`${token} test`, `${patternToken} test`)).toBe(false)
    })

    it('anchored first pattern token is never a wildcard', () => {
      expect(matchesToolPattern('pnpm test', '* test')).toBe(false)
    })

    it('wildcard still matches a pinned token as one whole token', () => {
      expect(matchesToolPattern('npx pnpm --filter pkg@1.0.0 test', 'pnpm --filter * test', runners)).toBe(true)
    })
  })
})

describe('findMatchingPattern', () => {
  // Order matters: specific workspace patterns must precede generic ones
  // (mirrors DEFAULT_VERIFICATION_TOOLS in types.ts)
  const patterns: ToolPattern[] = [
    { tool_id: 'pnpm-filter-build', tool: 'pnpm --filter * build', scope: 'package' },
    { tool_id: 'pnpm-build', tool: 'pnpm build', scope: 'project' },
    { tool_id: 'disabled', tool: null, scope: 'project' },
  ]

  it('returns first matching pattern', () => {
    const match = findMatchingPattern('pnpm build', patterns)
    expect(match?.tool_id).toBe('pnpm-build')
    expect(match?.scope).toBe('project')
  })

  it('matches workspace-scoped pattern with correct scope for filtered commands', () => {
    const match = findMatchingPattern('pnpm --filter foo build', patterns)
    expect(match?.tool_id).toBe('pnpm-filter-build')
    expect(match?.scope).toBe('package')
  })

  it('returns null for no match', () => {
    const match = findMatchingPattern('yarn build', patterns)
    expect(match).toBeNull()
  })

  it('skips disabled patterns (tool: null)', () => {
    const match = findMatchingPattern('disabled', [{ tool_id: 'x', tool: null, scope: 'project' }])
    expect(match).toBeNull()
  })

  it('matches through runner when runners are provided', () => {
    const runners = [{ prefix: 'uv run' }]
    const match = findMatchingPattern('uv run pnpm build', patterns, runners)
    expect(match?.tool_id).toBe('pnpm-build')
  })

  it('falls back to anchored matching when no runner matches', () => {
    const runners = [{ prefix: 'uv run' }]
    const match = findMatchingPattern('pnpm build', patterns, runners)
    expect(match?.tool_id).toBe('pnpm-build')
  })
})
