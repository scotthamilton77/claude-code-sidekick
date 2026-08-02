/**
 * Config CLI Command Tests
 *
 * Tests the handleConfigCommand router that dispatches to configGet, configSet,
 * configUnset, and configList from @sidekick/core.
 *
 * These tests exercise the CLI layer (argument routing, stdout formatting,
 * exit codes) against real temp directories — no mocking of @sidekick/core.
 */

import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Writable } from 'node:stream'
import { afterEach, beforeEach, describe, expect, test } from 'vitest'

import type { AssetResolver, Logger } from '@sidekick/core'
import { createAssetResolver, createCascadingResolver } from '@sidekick/core'
import { handleConfigCommand } from '../../commands/config.js'

// =============================================================================
// Test Helpers
// =============================================================================

/** Captures stdout writes into a string buffer. */
function createTestStdout(): { stdout: Writable; output: () => string } {
  let buffer = ''
  const stdout = new Writable({
    write(chunk, _encoding, callback) {
      buffer += chunk.toString()
      callback()
    },
  })
  return { stdout, output: () => buffer }
}

/** Minimal no-op logger satisfying the Logger interface. */
const noopLogger: Logger = {
  trace: () => {},
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
  fatal: () => {},
  child: () => noopLogger,
  flush: () => Promise.resolve(),
}

/** Standard defaults matching the real bundled assets for core/llm/transcript. */
const TEST_DEFAULTS = {
  core: {
    logging: { level: 'info', format: 'json', consoleEnabled: false },
    paths: { state: '.sidekick' },
    daemon: { idleTimeoutMs: 300000, shutdownTimeoutMs: 30000 },
    ipc: { connectTimeoutMs: 5000, requestTimeoutMs: 30000, maxRetries: 3, retryDelayMs: 100 },
    development: { enabled: false },
  },
  llm: {
    defaultProfile: 'fast-lite',
    profiles: {
      'fast-lite': {
        provider: 'openrouter',
        model: 'google/gemini-2.5-flash-lite',
        temperature: 0,
        maxTokens: 1000,
        timeout: 15,
        timeoutMaxRetries: 2,
      },
    },
    global: { debugDumpEnabled: false },
  },
  transcript: {
    watchDebounceMs: 100,
    metricsPersistIntervalMs: 5000,
  },
}

function createMockAssets(overrides?: {
  core?: Record<string, unknown>
  llm?: Record<string, unknown>
  transcript?: Record<string, unknown>
  features?: Record<string, Record<string, unknown>>
}): AssetResolver {
  return {
    resolve: () => null,
    resolveOrThrow: () => {
      throw new Error('not found')
    },
    resolvePath: () => null,
    resolveJson: () => null,
    resolveYaml: <T>(path: string): T | null => {
      if (path === 'defaults/core.defaults.yaml') {
        return (overrides?.core ?? TEST_DEFAULTS.core) as T
      }
      if (path === 'defaults/llm.defaults.yaml') {
        return (overrides?.llm ?? TEST_DEFAULTS.llm) as T
      }
      if (path === 'defaults/transcript.defaults.yaml') {
        return (overrides?.transcript ?? TEST_DEFAULTS.transcript) as T
      }
      const featureMatch = path.match(/^defaults\/features\/(.+)\.defaults\.yaml$/)
      if (featureMatch && overrides?.features?.[featureMatch[1]]) {
        return overrides.features[featureMatch[1]] as T
      }
      return null
    },
    cascadeLayers: ['/mock/assets'],
  }
}

// =============================================================================
// Environment Isolation
// =============================================================================

let savedEnv: Record<string, string | undefined> = {}
let tempRoot: string

beforeEach(() => {
  // Reset before accumulating to prevent stale state if a test throws
  savedEnv = {}

  // Isolate SIDEKICK_* env vars
  for (const key of Object.keys(process.env)) {
    if (key.startsWith('SIDEKICK_')) {
      savedEnv[key] = process.env[key]
      delete process.env[key]
    }
  }

  // Create unique temp directory per test
  tempRoot = join(tmpdir(), `sidekick-config-cli-tests-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`)
  mkdirSync(tempRoot, { recursive: true })

  // Isolate home directory so real ~/.sidekick/ cannot influence cascade reads
  const tempHome = join(tempRoot, 'home')
  mkdirSync(tempHome, { recursive: true })
  for (const key of ['HOME', 'USERPROFILE'] as const) {
    if (!(key in savedEnv)) {
      savedEnv[key] = process.env[key]
    }
    process.env[key] = tempHome
  }
})

afterEach(() => {
  // Restore env
  for (const [key, val] of Object.entries(savedEnv)) {
    if (val === undefined) {
      delete process.env[key]
    } else {
      process.env[key] = val
    }
  }
  savedEnv = {}

  // Clean up temp directory
  if (existsSync(tempRoot)) {
    rmSync(tempRoot, { recursive: true, force: true })
  }
})

// =============================================================================
// Tests
// =============================================================================

describe('handleConfigCommand', () => {
  // ---------------------------------------------------------------------------
  // 1. config get core.logging.level — returns the resolved value
  // ---------------------------------------------------------------------------
  test('config get returns the cascade-resolved default value', () => {
    const projectDir = join(tempRoot, 'project')
    mkdirSync(projectDir, { recursive: true })
    const assets = createMockAssets()
    const { stdout, output } = createTestStdout()

    const result = handleConfigCommand('get', ['core.logging.level'], projectDir, noopLogger, stdout, {
      assets,
    })

    expect(result.exitCode).toBe(0)
    expect(output()).toContain('info')
  })

  // ---------------------------------------------------------------------------
  // 2. config get core.logging.level --scope=project — scope-specific value
  // ---------------------------------------------------------------------------
  test('config get with scope returns the scope-specific value', () => {
    const projectDir = join(tempRoot, 'project')
    const projectSidekick = join(projectDir, '.sidekick')
    mkdirSync(projectSidekick, { recursive: true })
    writeFileSync(join(projectSidekick, 'core.yaml'), 'logging:\n  level: debug\n')

    const assets = createMockAssets()
    const { stdout, output } = createTestStdout()

    const result = handleConfigCommand('get', ['core.logging.level'], projectDir, noopLogger, stdout, {
      scope: 'project',
      assets,
    })

    expect(result.exitCode).toBe(0)
    expect(output()).toContain('debug')
  })

  // ---------------------------------------------------------------------------
  // 3. config get core.nonexistent.path — returns appropriate error
  // ---------------------------------------------------------------------------
  test('config get for nonexistent path returns exit code 1 with error message', () => {
    const projectDir = join(tempRoot, 'project')
    mkdirSync(projectDir, { recursive: true })
    const assets = createMockAssets()
    const { stdout, output } = createTestStdout()

    const result = handleConfigCommand('get', ['core.nonexistent.path'], projectDir, noopLogger, stdout, {
      assets,
    })

    expect(result.exitCode).toBe(1)
    expect(output()).toContain('No value found')
  })

  // ---------------------------------------------------------------------------
  // 4. config set core.logging.level debug — writes and returns success
  // ---------------------------------------------------------------------------
  test('config set writes value and returns success', () => {
    const projectDir = join(tempRoot, 'project')
    mkdirSync(projectDir, { recursive: true })
    const assets = createMockAssets()
    const { stdout, output } = createTestStdout()

    const result = handleConfigCommand('set', ['core.logging.level', 'debug'], projectDir, noopLogger, stdout, {
      assets,
    })

    expect(result.exitCode).toBe(0)
    expect(output()).toContain('Set')

    // Verify the file was actually written
    const configPath = join(projectDir, '.sidekick', 'core.yaml')
    expect(existsSync(configPath)).toBe(true)
    const content = readFileSync(configPath, 'utf8')
    expect(content).toContain('debug')
  })

  // ---------------------------------------------------------------------------
  // 5. config set core.logging.level verbose — returns validation error
  // ---------------------------------------------------------------------------
  test('config set with invalid value returns exit code 1 with error', () => {
    const projectDir = join(tempRoot, 'project')
    mkdirSync(projectDir, { recursive: true })
    const assets = createMockAssets()
    const { stdout, output } = createTestStdout()

    const result = handleConfigCommand('set', ['core.logging.level', 'verbose'], projectDir, noopLogger, stdout, {
      assets,
    })

    expect(result.exitCode).toBe(1)
    expect(output()).toMatch(/validation/i)
  })

  // ---------------------------------------------------------------------------
  // 6. config unset core.logging.level — removes override and returns success
  // ---------------------------------------------------------------------------
  test('config unset removes override and returns success', () => {
    const projectDir = join(tempRoot, 'project')
    const projectSidekick = join(projectDir, '.sidekick')
    mkdirSync(projectSidekick, { recursive: true })

    // First set a value so there is something to unset
    writeFileSync(join(projectSidekick, 'core.yaml'), 'logging:\n  level: debug\n  format: json\n')

    const assets = createMockAssets()
    const { stdout, output } = createTestStdout()

    const result = handleConfigCommand('unset', ['core.logging.level'], projectDir, noopLogger, stdout, {
      assets,
    })

    expect(result.exitCode).toBe(0)
    expect(output()).toContain('Unset')

    // Verify the key was actually removed from the file
    const content = readFileSync(join(projectSidekick, 'core.yaml'), 'utf8')
    expect(content).not.toContain('level')
    expect(content).toContain('format: json')
  })

  // ---------------------------------------------------------------------------
  // 7. config list --scope=project — lists all project overrides
  // ---------------------------------------------------------------------------
  test('config list with scope shows all overrides as dot-paths', () => {
    const projectDir = join(tempRoot, 'project')
    const projectSidekick = join(projectDir, '.sidekick')
    mkdirSync(projectSidekick, { recursive: true })

    writeFileSync(join(projectSidekick, 'core.yaml'), 'logging:\n  level: debug\n  format: text\n')

    const assets = createMockAssets()
    const { stdout, output } = createTestStdout()

    const result = handleConfigCommand('list', [], projectDir, noopLogger, stdout, {
      scope: 'project',
      assets,
    })

    expect(result.exitCode).toBe(0)
    const text = output()
    expect(text).toContain('core.logging.level')
    expect(text).toContain('core.logging.format')
  })

  // ---------------------------------------------------------------------------
  // 8. config --help — shows help text
  // ---------------------------------------------------------------------------
  test('--help shows usage information', () => {
    const projectDir = join(tempRoot, 'project')
    mkdirSync(projectDir, { recursive: true })
    const { stdout, output } = createTestStdout()

    const result = handleConfigCommand('--help', [], projectDir, noopLogger, stdout, {})

    expect(result.exitCode).toBe(0)
    expect(output()).toContain('Usage')
  })

  // ---------------------------------------------------------------------------
  // 9. Unknown subcommand — shows error
  // ---------------------------------------------------------------------------
  test('unknown subcommand returns error with help text', () => {
    const projectDir = join(tempRoot, 'project')
    mkdirSync(projectDir, { recursive: true })
    const { stdout, output } = createTestStdout()

    const result = handleConfigCommand('invalid', [], projectDir, noopLogger, stdout, {})

    expect(result.exitCode).toBe(1)
    const text = output()
    expect(text).toMatch(/[Uu]nknown/)
    // Should also display help text after the error
    expect(text).toContain('Usage')
  })

  test('config get without arg returns error with usage', () => {
    const projectDir = join(tempRoot, 'project')
    mkdirSync(projectDir, { recursive: true })
    const { stdout, output } = createTestStdout()

    const result = handleConfigCommand('get', [], projectDir, noopLogger, stdout, {})

    expect(result.exitCode).toBe(1)
    expect(output()).toContain('config get requires a dot-path')
  })

  test('config set without value returns error with usage', () => {
    const projectDir = join(tempRoot, 'project')
    mkdirSync(projectDir, { recursive: true })
    const { stdout, output } = createTestStdout()

    const result = handleConfigCommand('set', ['core.logging.level'], projectDir, noopLogger, stdout, {})

    expect(result.exitCode).toBe(1)
    expect(output()).toContain('config set requires a dot-path and a value')
  })

  test('config unset without arg returns error with usage', () => {
    const projectDir = join(tempRoot, 'project')
    mkdirSync(projectDir, { recursive: true })
    const { stdout, output } = createTestStdout()

    const result = handleConfigCommand('unset', [], projectDir, noopLogger, stdout, {})

    expect(result.exitCode).toBe(1)
    expect(output()).toContain('config unset requires a dot-path')
  })

  test('config with no subcommand returns error with usage', () => {
    const projectDir = join(tempRoot, 'project')
    mkdirSync(projectDir, { recursive: true })
    const { stdout, output } = createTestStdout()

    const result = handleConfigCommand(undefined, [], projectDir, noopLogger, stdout, {})

    expect(result.exitCode).toBe(1)
    expect(output()).toContain('config command requires a subcommand')
    expect(output()).toContain('Usage')
  })

  test('config get with json format returns the value inside a provenance envelope', () => {
    const projectDir = join(tempRoot, 'project')
    mkdirSync(projectDir, { recursive: true })
    const assets = createMockAssets()
    const { stdout, output } = createTestStdout()

    const result = handleConfigCommand('get', ['core.logging'], projectDir, noopLogger, stdout, {
      format: 'json',
      assets,
    })

    expect(result.exitCode).toBe(0)
    const parsed = JSON.parse(output().trim())
    expect(parsed.path).toBe('core.logging')
    expect(parsed.domain).toBe('core')
    expect(parsed.value).toHaveProperty('level')
    expect(parsed.source).toBe('default')
  })

  test('config list returns empty message when no overrides at scope', () => {
    const projectDir = join(tempRoot, 'project')
    mkdirSync(projectDir, { recursive: true })
    const { stdout, output } = createTestStdout()

    const result = handleConfigCommand('list', [], projectDir, noopLogger, stdout, { scope: 'project' })

    expect(result.exitCode).toBe(0)
    expect(output()).toContain('No overrides')
  })

  test('config list with json format returns JSON array', () => {
    const projectDir = join(tempRoot, 'project')
    const projectSidekick = join(projectDir, '.sidekick')
    mkdirSync(projectSidekick, { recursive: true })
    writeFileSync(join(projectSidekick, 'core.yaml'), 'logging:\n  level: debug\n')

    const { stdout, output } = createTestStdout()

    const result = handleConfigCommand('list', [], projectDir, noopLogger, stdout, {
      scope: 'project',
      format: 'json',
    })

    expect(result.exitCode).toBe(0)
    const parsed = JSON.parse(output().trim())
    expect(Array.isArray(parsed)).toBe(true)
    expect(parsed.length).toBeGreaterThan(0)
  })

  test('config unset on unset key returns informational message', () => {
    const projectDir = join(tempRoot, 'project')
    mkdirSync(projectDir, { recursive: true })
    const { stdout, output } = createTestStdout()

    const result = handleConfigCommand('unset', ['core.nonexistent.key'], projectDir, noopLogger, stdout, {})

    expect(result.exitCode).toBe(0)
    expect(output()).toContain('was not set')
  })

  test.each(['help', '-h'])('config %s shows usage', (subcommand) => {
    const projectDir = join(tempRoot, 'project')
    mkdirSync(projectDir, { recursive: true })
    const { stdout, output } = createTestStdout()

    const result = handleConfigCommand(subcommand, [], projectDir, noopLogger, stdout, {})

    expect(result.exitCode).toBe(0)
    expect(output()).toContain('Usage')
  })
})

// =============================================================================
// config get — keys served by bundled per-feature defaults
// =============================================================================

/**
 * A real resolver over real YAML on disk: the per-feature defaults step is the
 * behaviour under test, so nothing here may hand the command a prepared answer.
 */
describe('config get — bundled per-feature defaults', () => {
  const CORE_DEFAULTS_YAML = [
    'logging:',
    '  level: info',
    '  format: json',
    '  consoleEnabled: false',
    'paths:',
    '  state: .sidekick',
    'daemon:',
    '  idleTimeoutMs: 300000',
    '  shutdownTimeoutMs: 30000',
    'ipc:',
    '  connectTimeoutMs: 5000',
    '  requestTimeoutMs: 30000',
    '  maxRetries: 3',
    '  retryDelayMs: 100',
    'development:',
    '  enabled: false',
    '',
  ].join('\n')

  const LLM_DEFAULTS_YAML = [
    'defaultProfile: fast-lite',
    'profiles:',
    '  fast-lite:',
    '    provider: openrouter',
    '    model: google/gemini-2.5-flash-lite',
    '    temperature: 0',
    '    maxTokens: 1000',
    '    timeout: 15',
    '    timeoutMaxRetries: 2',
    'global:',
    '  debugDumpEnabled: false',
    '',
  ].join('\n')

  const TRANSCRIPT_DEFAULTS_YAML = ['watchDebounceMs: 100', 'metricsPersistIntervalMs: 5000', ''].join('\n')

  const STATUSLINE_DEFAULTS_YAML = ['enabled: true', 'settings:', '  format: "[{model}] | {summary}"', ''].join('\n')

  let projectDir: string
  let assets: AssetResolver

  beforeEach(() => {
    const assetsDir = join(tempRoot, 'assets')
    mkdirSync(join(assetsDir, 'defaults', 'features'), { recursive: true })
    writeFileSync(join(assetsDir, 'defaults', 'core.defaults.yaml'), CORE_DEFAULTS_YAML)
    writeFileSync(join(assetsDir, 'defaults', 'llm.defaults.yaml'), LLM_DEFAULTS_YAML)
    writeFileSync(join(assetsDir, 'defaults', 'transcript.defaults.yaml'), TRANSCRIPT_DEFAULTS_YAML)
    writeFileSync(join(assetsDir, 'defaults', 'features.defaults.yaml'), '# per-feature defaults live elsewhere\n')
    writeFileSync(join(assetsDir, 'defaults', 'features', 'statusline.defaults.yaml'), STATUSLINE_DEFAULTS_YAML)

    projectDir = join(tempRoot, 'project')
    mkdirSync(join(projectDir, '.sidekick'), { recursive: true })

    assets = createCascadingResolver({ cascadeLayers: [assetsDir] })
  })

  test('prints the bundled default instead of reporting no value', () => {
    const { stdout, output } = createTestStdout()

    const result = handleConfigCommand('get', ['features.statusline.settings.format'], projectDir, noopLogger, stdout, {
      assets,
    })

    expect(result.exitCode).toBe(0)
    // Bare value, unannotated: `$(sidekick config get ...)` has to keep working.
    expect(output()).toBe('[{model}] | {summary}\n')
  })

  test('json output names the bundled default as the source', () => {
    const { stdout, output } = createTestStdout()

    handleConfigCommand('get', ['features.statusline.settings.format'], projectDir, noopLogger, stdout, {
      assets,
      format: 'json',
    })

    const parsed = JSON.parse(output().trim())
    expect(parsed.value).toBe('[{model}] | {summary}')
    expect(parsed.source).toBe('default')
    expect(parsed.sources).toEqual(['default'])
  })

  test('json output names the scope that overrode the default', () => {
    writeFileSync(join(projectDir, '.sidekick', 'features.yaml'), 'statusline:\n  settings:\n    format: "custom"\n')
    const { stdout, output } = createTestStdout()

    handleConfigCommand('get', ['features.statusline.settings.format'], projectDir, noopLogger, stdout, {
      assets,
      format: 'json',
    })

    const parsed = JSON.parse(output().trim())
    expect(parsed.value).toBe('custom')
    expect(parsed.source).toBe('project')
    expect(parsed.sources).toEqual(['default', 'project'])
  })

  test('a key that genuinely does not exist still fails with no value found', () => {
    const { stdout, output } = createTestStdout()

    const result = handleConfigCommand(
      'get',
      ['features.statusline.settings.noSuchKey'],
      projectDir,
      noopLogger,
      stdout,
      { assets }
    )

    expect(result.exitCode).toBe(1)
    expect(output()).toContain('No value found')
  })
})

// =============================================================================
// config get — the real asset cascade, both scopes
// =============================================================================

/**
 * `createAssetResolver` and the documented asset locations rather than
 * hand-picked layers, because the requirement is that project scope and user
 * scope behave identically and only the real cascade defines those scopes.
 */
describe('config get — per-feature defaults through the documented asset cascade', () => {
  const CORE_DEFAULTS_YAML = [
    'logging:',
    '  level: info',
    '  format: json',
    '  consoleEnabled: false',
    'paths:',
    '  state: .sidekick',
    'daemon:',
    '  idleTimeoutMs: 300000',
    '  shutdownTimeoutMs: 30000',
    'ipc:',
    '  connectTimeoutMs: 5000',
    '  requestTimeoutMs: 30000',
    '  maxRetries: 3',
    '  retryDelayMs: 100',
    'development:',
    '  enabled: false',
    '',
  ].join('\n')

  const LLM_DEFAULTS_YAML = [
    'defaultProfile: fast-lite',
    'profiles:',
    '  fast-lite:',
    '    provider: openrouter',
    '    model: google/gemini-2.5-flash-lite',
    '    temperature: 0',
    '    maxTokens: 1000',
    '    timeout: 15',
    '    timeoutMaxRetries: 2',
    'global:',
    '  debugDumpEnabled: false',
    '',
  ].join('\n')

  const STATUSLINE_YAML = 'enabled: true\nsettings:\n  format: "[{model}] | {summary}"\n'

  let defaultAssetsDir: string
  let homeDir: string
  let projectDir: string
  let savedClaudeConfigDir: string | undefined

  const featureDefaultsDir = (layerRoot: string): string => join(layerRoot, 'defaults', 'features')

  const assets = (): AssetResolver => createAssetResolver({ defaultAssetsDir, projectRoot: projectDir, homeDir })

  beforeEach(() => {
    // `claudeConfigDir` honours this, which would move the user-installed layer.
    savedClaudeConfigDir = process.env.CLAUDE_CONFIG_DIR
    delete process.env.CLAUDE_CONFIG_DIR

    defaultAssetsDir = join(tempRoot, 'bundled-assets')
    homeDir = join(tempRoot, 'home')
    projectDir = join(tempRoot, 'project')

    mkdirSync(join(defaultAssetsDir, 'defaults'), { recursive: true })
    writeFileSync(join(defaultAssetsDir, 'defaults', 'core.defaults.yaml'), CORE_DEFAULTS_YAML)
    writeFileSync(join(defaultAssetsDir, 'defaults', 'llm.defaults.yaml'), LLM_DEFAULTS_YAML)
    writeFileSync(
      join(defaultAssetsDir, 'defaults', 'transcript.defaults.yaml'),
      'watchDebounceMs: 100\nmetricsPersistIntervalMs: 5000\n'
    )
    writeFileSync(join(defaultAssetsDir, 'defaults', 'features.defaults.yaml'), '# per-feature defaults live nested\n')
    mkdirSync(join(projectDir, '.sidekick'), { recursive: true })
    mkdirSync(join(homeDir, '.sidekick'), { recursive: true })
  })

  afterEach(() => {
    if (savedClaudeConfigDir === undefined) {
      delete process.env.CLAUDE_CONFIG_DIR
    } else {
      process.env.CLAUDE_CONFIG_DIR = savedClaudeConfigDir
    }
  })

  test.each([
    ['user-installed', () => join(homeDir, '.claude', 'hooks', 'sidekick', 'assets')],
    ['user-persistent', () => join(homeDir, '.sidekick', 'assets')],
    ['project-installed', () => join(projectDir, '.claude', 'hooks', 'sidekick', 'assets')],
    ['project-persistent', () => join(projectDir, '.sidekick', 'assets')],
    ['project-local', () => join(projectDir, '.sidekick', 'assets.local')],
  ] as const)('prints a default shipped in the %s asset location', (_label, layerRoot) => {
    mkdirSync(featureDefaultsDir(layerRoot()), { recursive: true })
    writeFileSync(join(featureDefaultsDir(layerRoot()), 'statusline.defaults.yaml'), STATUSLINE_YAML)
    const { stdout, output } = createTestStdout()

    const result = handleConfigCommand('get', ['features.statusline.settings.format'], projectDir, noopLogger, stdout, {
      assets: assets(),
    })

    expect(result.exitCode).toBe(0)
    expect(output()).toBe('[{model}] | {summary}\n')
  })

  test('user scope and project scope produce byte-identical output', () => {
    const run = (): string => {
      const { stdout, output } = createTestStdout()
      handleConfigCommand('get', ['features.statusline'], projectDir, noopLogger, stdout, {
        assets: assets(),
        format: 'json',
      })
      return output()
    }

    const userLayer = join(homeDir, '.sidekick', 'assets')
    mkdirSync(featureDefaultsDir(userLayer), { recursive: true })
    writeFileSync(join(featureDefaultsDir(userLayer), 'statusline.defaults.yaml'), STATUSLINE_YAML)
    const fromUserScope = run()

    rmSync(join(userLayer, 'defaults'), { recursive: true, force: true })

    const projectLayer = join(projectDir, '.sidekick', 'assets')
    mkdirSync(featureDefaultsDir(projectLayer), { recursive: true })
    writeFileSync(join(featureDefaultsDir(projectLayer), 'statusline.defaults.yaml'), STATUSLINE_YAML)

    expect(run()).toBe(fromUserScope)
    expect(JSON.parse(fromUserScope).source).toBe('default')
  })

  test('a traversing feature name in features.yaml leaks nothing', () => {
    mkdirSync(join(tempRoot, 'outside'), { recursive: true })
    writeFileSync(
      join(tempRoot, 'outside', 'pwn-target.defaults.yaml'),
      'enabled: true\nsettings:\n  LEAKED: "outside every layer"\n'
    )
    const escapingName = `${'../'.repeat(40)}${tempRoot.slice(1)}/outside/pwn-target`
    writeFileSync(join(projectDir, '.sidekick', 'features.yaml'), `${JSON.stringify(escapingName)}:\n  enabled: true\n`)
    const { stdout, output } = createTestStdout()

    const result = handleConfigCommand('get', ['features'], projectDir, noopLogger, stdout, { assets: assets() })

    expect(result.exitCode).toBe(0)
    expect(output()).not.toContain('LEAKED')
  })

  test('a dot-path feature name cannot descend into the defaults directory', () => {
    const nested = join(featureDefaultsDir(defaultAssetsDir), 'nested')
    mkdirSync(nested, { recursive: true })
    writeFileSync(join(nested, 'inner.defaults.yaml'), 'enabled: true\nsettings:\n  LEAKED: "nested"\n')
    const { stdout, output } = createTestStdout()

    const result = handleConfigCommand('get', ['features.nested/inner'], projectDir, noopLogger, stdout, {
      assets: assets(),
    })

    expect(result.exitCode).toBe(1)
    expect(output()).toContain('No value found')
  })
})
