/**
 * Tests for setup command handler.
 *
 * Verifies BEHAVIOR of handleSetupCommand in doctor mode:
 * - Reports "not-setup" when no status files exist
 * - Returns exit code 1 when not healthy
 * - Returns exit code 0 when healthy
 *
 * Note: Testing the interactive wizard is complex due to stdin/stdout mocking.
 * Focus on the simpler doctor mode for now.
 *
 * @see setup/index.ts handleSetupCommand
 */
import { Writable } from 'node:stream'
import { mkdir, writeFile, readFile, rm } from 'node:fs/promises'
import path from 'node:path'
import { EventEmitter } from 'node:events'
import { describe, expect, test, beforeEach, afterEach, vi } from 'vitest'
import { handleSetupCommand } from '../setup'
import { detectInstalledScope, ensurePluginInstalled } from '../setup/plugin-installer.js'
import type { Logger } from '@sidekick/types'
import { USER_STATUS_FILENAME, PROJECT_STATUS_FILENAME, projectStateDir } from '@sidekick/core'

// Mock plugin scope detection AND installation so tests never invoke the real
// `claude` CLI. ensurePluginInstalled's default executor shells out via execFile
// (not spawn, so the spawn mock below does not cover it); left real, it clones the
// marketplace and writes a project-scope .claude/settings.json into the test
// runner's cwd (the repo worktree). Mock it to a benign already-installed result.
vi.mock('../setup/plugin-installer.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../setup/plugin-installer.js')>()
  return {
    ...actual,
    detectInstalledScope: vi.fn().mockResolvedValue(null),
    ensurePluginInstalled: vi.fn((opts: { marketplaceScope?: string; pluginScope?: string }) =>
      Promise.resolve({
        marketplaceScope: opts.marketplaceScope ?? 'user',
        pluginScope: opts.pluginScope ?? opts.marketplaceScope ?? 'user',
        marketplaceAction: 'already-installed',
        pluginAction: 'already-installed',
      })
    ),
  }
})

// Mock zombie daemon detection so ps output from the test runner doesn't pollute doctor checks
vi.mock('@sidekick/core', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@sidekick/core')>()
  return {
    ...actual,
    findZombieDaemons: vi.fn().mockResolvedValue([]),
    killZombieDaemons: vi.fn().mockResolvedValue([]),
  }
})

// Mock child_process.spawn to intercept claude CLI calls
vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>()
  return {
    ...actual,
    spawn: vi.fn((cmd: string, args?: string[], options?: { env?: Record<string, string> }) => {
      const proc = new EventEmitter() as EventEmitter & {
        stdout: EventEmitter
        stderr: EventEmitter
        pid: number
        kill: () => void
      }
      proc.stdout = new EventEmitter()
      proc.stderr = new EventEmitter()
      proc.pid = 12345
      proc.kill = () => {}

      // Mock claude plugin list --json
      if (cmd === 'claude' && args?.includes('plugin') && args?.includes('list')) {
        setImmediate(() => {
          // Return sidekick as installed at user scope
          proc.stdout.emit(
            'data',
            Buffer.from(JSON.stringify([{ id: 'sidekick@marketplace', scope: 'user', enabled: true }]))
          )
          proc.emit('close', 0, null)
        })
        return proc
      }

      // Mock claude -p (plugin liveness check)
      if (cmd === 'claude' && args?.includes('-p')) {
        setImmediate(() => {
          // Echo back the safe word from env
          const safeWord = options?.env?.SIDEKICK_LIVENESS_CHECK ?? 'unknown'
          proc.stdout.emit('data', Buffer.from(`The magic word is: ${safeWord}`))
          proc.emit('close', 0, null)
        })
        return proc
      }

      // Default: close immediately
      setImmediate(() => proc.emit('close', 0, null))
      return proc
    }),
  }
})

// CollectingWritable to capture stdout output
class CollectingWritable extends Writable {
  data = ''

  _write(chunk: Buffer, _encoding: BufferEncoding, callback: (error?: Error | null) => void): void {
    this.data += chunk.toString()
    callback()
  }
}

// Create a simple test logger
const createTestLogger = (): Logger => ({
  trace: () => {},
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
  fatal: () => {},
  child: () => createTestLogger(),
  flush: async () => {},
})

describe('handleSetupCommand', () => {
  let tempDir: string
  let projectDir: string
  let homeDir: string
  let output: CollectingWritable
  let logger: Logger
  let savedOpenRouterKey: string | undefined
  let savedOpenAIKey: string | undefined

  // Project setup-status now lives in the user-scoped state dir (~/.sidekick/projects/<id>).
  // handleSetupCommand threads the injected homeDir, so resolve it the same way.
  const projectStatusFile = (): string => path.join(projectStateDir(projectDir, homeDir), PROJECT_STATUS_FILENAME)

  beforeEach(async () => {
    // vi.fn()s created in the vi.mock() factories above do not reset between
    // tests via restoreAllMocks — clear their call history explicitly (AGENTS.md).
    vi.mocked(detectInstalledScope).mockClear()
    vi.mocked(ensurePluginInstalled).mockClear()

    // Isolate from real environment API keys
    savedOpenRouterKey = process.env.OPENROUTER_API_KEY
    savedOpenAIKey = process.env.OPENAI_API_KEY
    delete process.env.OPENROUTER_API_KEY
    delete process.env.OPENAI_API_KEY

    // Use /tmp/claude for sandbox compatibility
    tempDir = `/tmp/claude/setup-cmd-test-${Date.now()}`
    projectDir = path.join(tempDir, 'project')
    homeDir = path.join(tempDir, 'home')
    await mkdir(projectDir, { recursive: true })
    await mkdir(homeDir, { recursive: true })

    // Pin CLAUDE_CONFIG_DIR to the isolated temp home so BOTH the in-process
    // user-scope detection AND any real `claude` subprocess this suite spawns
    // (the plugin-installer's execFile marketplace-add is only partially mocked)
    // resolve under tempDir. An empty or inherited value would make the real CLI
    // write its plugins/ dir relative to cwd, cloning the repo into the worktree.
    vi.stubEnv('CLAUDE_CONFIG_DIR', path.join(homeDir, '.claude'))

    output = new CollectingWritable()
    logger = createTestLogger()
  })

  afterEach(async () => {
    // Restore environment API keys
    if (savedOpenRouterKey !== undefined) {
      process.env.OPENROUTER_API_KEY = savedOpenRouterKey
    }
    if (savedOpenAIKey !== undefined) {
      process.env.OPENAI_API_KEY = savedOpenAIKey
    }
    vi.unstubAllEnvs()
    await rm(tempDir, { recursive: true, force: true })
  })

  describe('doctor mode', () => {
    test('reports none when no status files exist', async () => {
      const result = await handleSetupCommand(projectDir, logger, output, { checkOnly: true, homeDir })

      expect(result.exitCode).toBe(1)
      // With new schema, 'none' means "not configured anywhere"
      expect(output.data).toContain('Statusline: none')
      expect(output.data).toContain('Sidekick Doctor')
    })

    test('returns exit code 1 when statusline configured but API key missing', async () => {
      // Create a user status with configured statusline but missing API key
      const sidekickDir = path.join(homeDir, '.sidekick')
      await mkdir(sidekickDir, { recursive: true })
      const statusPath = path.join(sidekickDir, USER_STATUS_FILENAME)
      const userStatus = {
        version: 1,
        lastUpdatedAt: new Date().toISOString(),
        preferences: {
          autoConfigureProjects: true,
          defaultStatuslineScope: 'user',
          defaultApiKeyScope: 'user',
        },
        statusline: 'user',
        apiKeys: {
          OPENROUTER_API_KEY: 'missing',
          OPENAI_API_KEY: 'not-required',
        },
      }
      await writeFile(statusPath, JSON.stringify(userStatus, null, 2))

      const result = await handleSetupCommand(projectDir, logger, output, { checkOnly: true, homeDir })

      expect(result.exitCode).toBe(1)
      expect(output.data).toContain('needs attention')
    })

    test('returns exit code 1 when API key invalid', async () => {
      // Create a user status with invalid API key
      const sidekickDir = path.join(homeDir, '.sidekick')
      await mkdir(sidekickDir, { recursive: true })
      const statusPath = path.join(sidekickDir, USER_STATUS_FILENAME)
      const userStatus = {
        version: 1,
        lastUpdatedAt: new Date().toISOString(),
        preferences: {
          autoConfigureProjects: true,
          defaultStatuslineScope: 'user',
          defaultApiKeyScope: 'user',
        },
        statusline: 'user',
        apiKeys: {
          OPENROUTER_API_KEY: 'invalid',
          OPENAI_API_KEY: 'not-required',
        },
      }
      await writeFile(statusPath, JSON.stringify(userStatus, null, 2))

      const result = await handleSetupCommand(projectDir, logger, output, { checkOnly: true, homeDir })

      expect(result.exitCode).toBe(1)
      expect(output.data).toContain('needs attention')
    })

    test('returns exit code 0 when healthy with healthy API key', async () => {
      // Create actual Claude settings with sidekick statusline AND hooks (doctor checks both)
      const claudeDir = path.join(homeDir, '.claude')
      await mkdir(claudeDir, { recursive: true })
      const settingsPath = path.join(claudeDir, 'settings.json')
      await writeFile(
        settingsPath,
        JSON.stringify(
          {
            statusLine: { command: 'npx @scotthamilton77/sidekick statusline' },
            hooks: {
              SessionStart: [
                { hooks: [{ type: 'command', command: 'npx @scotthamilton77/sidekick hook session-start' }] },
              ],
            },
          },
          null,
          2
        )
      )

      // Create .env file with API key (doctor checks for actual key)
      const sidekickDir = path.join(homeDir, '.sidekick')
      await mkdir(sidekickDir, { recursive: true })
      const envPath = path.join(sidekickDir, '.env')
      await writeFile(envPath, 'OPENROUTER_API_KEY=sk-or-test-key\n')

      // Create user status cache
      const statusPath = path.join(sidekickDir, USER_STATUS_FILENAME)
      const userStatus = {
        version: 1,
        lastUpdatedAt: new Date().toISOString(),
        preferences: {
          autoConfigureProjects: true,
          defaultStatuslineScope: 'user',
          defaultApiKeyScope: 'user',
        },
        statusline: 'user',
        apiKeys: {
          OPENROUTER_API_KEY: 'healthy',
          OPENAI_API_KEY: 'not-required',
        },
      }
      await writeFile(statusPath, JSON.stringify(userStatus, null, 2))

      // Create .sidekick/.gitignore with all required entries (new format — required for healthy status)
      const sidekickGitignoreDir = path.join(projectDir, '.sidekick')
      await mkdir(sidekickGitignoreDir, { recursive: true })
      const sidekickGitignorePath = path.join(sidekickGitignoreDir, '.gitignore')
      const completeGitignore = [
        '# Sidekick — managed file, do not edit manually',
        '.env',
        '.env.local',
        '*.local.yaml',
        'assets.local/',
        '.gitignore',
      ].join('\n')
      await writeFile(sidekickGitignorePath, completeGitignore + '\n')

      const result = await handleSetupCommand(projectDir, logger, output, { checkOnly: true, homeDir })

      expect(result.exitCode).toBe(0)
      expect(output.data).toContain('healthy')
    })

    test('returns exit code 0 when healthy with not-required API key', async () => {
      // Create actual Claude settings with sidekick statusline AND hooks (doctor checks both)
      const claudeDir = path.join(homeDir, '.claude')
      await mkdir(claudeDir, { recursive: true })
      const settingsPath = path.join(claudeDir, 'settings.json')
      await writeFile(
        settingsPath,
        JSON.stringify(
          {
            statusLine: { command: 'npx @scotthamilton77/sidekick statusline' },
            hooks: {
              SessionStart: [
                { hooks: [{ type: 'command', command: 'npx @scotthamilton77/sidekick hook session-start' }] },
              ],
            },
          },
          null,
          2
        )
      )

      // Create user status cache with not-required API key
      const sidekickDir = path.join(homeDir, '.sidekick')
      await mkdir(sidekickDir, { recursive: true })
      const statusPath = path.join(sidekickDir, USER_STATUS_FILENAME)
      const userStatus = {
        version: 1,
        lastUpdatedAt: new Date().toISOString(),
        preferences: {
          autoConfigureProjects: true,
          defaultStatuslineScope: 'user',
          defaultApiKeyScope: 'skip',
        },
        statusline: 'user', // New schema: where configured, not boolean-ish
        apiKeys: {
          OPENROUTER_API_KEY: 'not-required',
          OPENAI_API_KEY: 'not-required',
        },
      }
      await writeFile(statusPath, JSON.stringify(userStatus, null, 2))

      // Create .sidekick/.gitignore with all required entries (new format — required for healthy status)
      const sidekickGitignoreDir2 = path.join(projectDir, '.sidekick')
      await mkdir(sidekickGitignoreDir2, { recursive: true })
      const sidekickGitignorePath2 = path.join(sidekickGitignoreDir2, '.gitignore')
      const completeGitignore2 = [
        '# Sidekick — managed file, do not edit manually',
        '.env',
        '.env.local',
        '*.local.yaml',
        'assets.local/',
        '.gitignore',
      ].join('\n')
      await writeFile(sidekickGitignorePath2, completeGitignore2 + '\n')

      const result = await handleSetupCommand(projectDir, logger, output, { checkOnly: true, homeDir })

      expect(result.exitCode).toBe(0)
      expect(output.data).toContain('healthy')
    })

    test('displays statusline health status', async () => {
      const result = await handleSetupCommand(projectDir, logger, output, { checkOnly: true, homeDir })

      expect(result.exitCode).toBe(1)
      expect(output.data).toContain('Statusline:')
    })

    test('displays API key health status', async () => {
      const result = await handleSetupCommand(projectDir, logger, output, { checkOnly: true, homeDir })

      expect(result.exitCode).toBe(1)
      expect(output.data).toContain('OpenRouter API Key:')
    })

    test('displays overall health status', async () => {
      const result = await handleSetupCommand(projectDir, logger, output, { checkOnly: true, homeDir })

      expect(result.exitCode).toBe(1)
      expect(output.data).toContain('Overall:')
    })

    test('displays gitignore health status', async () => {
      const result = await handleSetupCommand(projectDir, logger, output, { checkOnly: true, homeDir })

      expect(result.exitCode).toBe(1)
      expect(output.data).toContain('Gitignore:')
    })

    test('suggests doctor --fix and setup when not healthy', async () => {
      const result = await handleSetupCommand(projectDir, logger, output, { checkOnly: true, homeDir })

      expect(result.exitCode).toBe(1)
      expect(output.data).toContain('sidekick doctor --fix')
      expect(output.data).toContain('sidekick setup')
    })

    test('suggests running setup when not healthy', async () => {
      const result = await handleSetupCommand(projectDir, logger, output, { checkOnly: true, homeDir })

      expect(result.exitCode).toBe(1)
      expect(output.data).toContain('sidekick setup')
    })
  })

  describe('scripted mode - dev-mode statusline protection', () => {
    test('skips statusline when dev-mode is active at local scope', async () => {
      // Pre-populate local settings with dev-sidekick statusline
      const claudeDir = path.join(projectDir, '.claude')
      await mkdir(claudeDir, { recursive: true })
      const settingsPath = path.join(claudeDir, 'settings.local.json')
      const devModeSettings = {
        statusLine: {
          type: 'command',
          command: '/path/to/dev-sidekick statusline --project-dir=$CLAUDE_PROJECT_DIR',
        },
      }
      await writeFile(settingsPath, JSON.stringify(devModeSettings, null, 2) + '\n')

      const result = await handleSetupCommand(projectDir, logger, output, {
        statuslineScope: 'local',
        homeDir,
      })

      expect(result.exitCode).toBe(0)
      // Should warn about dev-mode
      expect(output.data).toContain('dev-mode')
      expect(output.data).toContain('skipped')

      // File should remain unchanged
      const afterContent = await readFile(settingsPath, 'utf-8')
      const afterSettings = JSON.parse(afterContent)
      expect(afterSettings.statusLine.command).toContain('dev-sidekick')
    })

    test('writes statusline when dev-mode is NOT active at local scope', async () => {
      const result = await handleSetupCommand(projectDir, logger, output, {
        statuslineScope: 'local',
        homeDir,
      })

      expect(result.exitCode).toBe(0)
      expect(output.data).toContain('Statusline configured')

      // Should have written the npx command
      const settingsPath = path.join(projectDir, '.claude', 'settings.local.json')
      const content = await readFile(settingsPath, 'utf-8')
      const settings = JSON.parse(content)
      expect(settings.statusLine.command).toContain('npx @scotthamilton77/sidekick')
    })

    test('preserves devMode flag in project setup-status.json during force mode', async () => {
      // Pre-populate project setup-status.json with devMode: true
      const statusPath = projectStatusFile()
      await mkdir(path.dirname(statusPath), { recursive: true })
      const existingStatus = {
        version: 1,
        lastUpdatedAt: new Date().toISOString(),
        autoConfigured: false,
        statusline: 'user',
        apiKeys: {
          OPENROUTER_API_KEY: 'missing',
          OPENAI_API_KEY: 'not-required',
        },
        gitignore: 'unknown',
        devMode: true,
      }
      await writeFile(statusPath, JSON.stringify(existingStatus, null, 2) + '\n')

      // --force runs through runWizard() which calls writeStatusFiles()
      const result = await handleSetupCommand(projectDir, logger, output, {
        force: true,
        homeDir,
      })

      expect(result.exitCode).toBe(0)

      // Project setup-status.json should still have devMode: true
      const afterContent = await readFile(statusPath, 'utf-8')
      const afterStatus = JSON.parse(afterContent)
      expect(afterStatus.devMode).toBe(true)
    })

    test('writes statusline to user scope even when dev-mode is active at local scope', async () => {
      // Set up dev-mode statusline at local scope
      const projectClaudeDir = path.join(projectDir, '.claude')
      await mkdir(projectClaudeDir, { recursive: true })
      const projectSettingsPath = path.join(projectClaudeDir, 'settings.local.json')
      const devModeSettings = {
        statusLine: {
          type: 'command',
          command: '/path/to/dev-sidekick statusline --project-dir=$CLAUDE_PROJECT_DIR',
        },
      }
      await writeFile(projectSettingsPath, JSON.stringify(devModeSettings, null, 2) + '\n')

      // Request user-scope statusline — should succeed (different file)
      const result = await handleSetupCommand(projectDir, logger, output, {
        statuslineScope: 'user',
        homeDir,
      })

      expect(result.exitCode).toBe(0)
      expect(output.data).toContain('Statusline configured')

      // User-level settings should have the npx command
      const userSettingsPath = path.join(homeDir, '.claude', 'settings.json')
      const content = await readFile(userSettingsPath, 'utf-8')
      const settings = JSON.parse(content)
      expect(settings.statusLine.command).toContain('npx @scotthamilton77/sidekick')

      // Local-level dev-mode statusline should remain unchanged
      const projectContent = await readFile(projectSettingsPath, 'utf-8')
      const projectSettings = JSON.parse(projectContent)
      expect(projectSettings.statusLine.command).toContain('dev-sidekick')
    })
  })

  describe('scripted mode - project status file', () => {
    test('writes setup-status.json when using CLI flags', async () => {
      const result = await handleSetupCommand(projectDir, logger, output, {
        statuslineScope: 'project',
        personas: true,
        homeDir,
      })

      expect(result.exitCode).toBe(0)
      // setup-status.json should exist
      const statusPath = projectStatusFile()
      const content = await readFile(statusPath, 'utf-8')
      const status = JSON.parse(content)
      expect(status.version).toBe(1)
      expect(status.statusline).toBe('project')
    })

    test('preserves devMode when writing setup-status.json in scripted mode', async () => {
      // Pre-populate with a valid project status including devMode: true
      const statusPath = projectStatusFile()
      await mkdir(path.dirname(statusPath), { recursive: true })
      await writeFile(
        statusPath,
        JSON.stringify({
          version: 1,
          lastUpdatedAt: new Date().toISOString(),
          autoConfigured: false,
          statusline: 'local',
          apiKeys: { OPENROUTER_API_KEY: 'not-required', OPENAI_API_KEY: 'not-required' },
          gitignore: 'installed',
          devMode: true,
        })
      )

      // Use user scope (allowed under dev-mode) to verify devMode flag is preserved
      const result = await handleSetupCommand(projectDir, logger, output, {
        statuslineScope: 'user',
        homeDir,
      })

      expect(result.exitCode).toBe(0)
      const content = await readFile(statusPath, 'utf-8')
      const status = JSON.parse(content)
      expect(status.devMode).toBe(true)
      expect(status.statusline).toBe('user')
    })
  })

  describe('scripted mode - --no-personas does not affect API key status', () => {
    test('does not mark project API key as not-required when personas disabled', async () => {
      const result = await handleSetupCommand(projectDir, logger, output, {
        personas: false,
        homeDir,
      })

      expect(result.exitCode).toBe(0)
      expect(output.data).toContain('Personas disabled')

      // Disabling personas should NOT write API key status to user setup-status.
      // API keys are independent of persona choice — they power all LLM features.
      // The project status should not mark the key as not-required either.
      const projectStatusPath = projectStatusFile()
      const content = await readFile(projectStatusPath, 'utf-8')
      const status = JSON.parse(content)
      expect(status.apiKeys.OPENROUTER_API_KEY.status).not.toBe('not-required')
    })

    test('preserves existing API key status when personas disabled', async () => {
      // Pre-populate with healthy API key status (from previous setup)
      const statusPath = projectStatusFile()
      await mkdir(path.dirname(statusPath), { recursive: true })
      await writeFile(
        statusPath,
        JSON.stringify({
          version: 1,
          lastUpdatedAt: new Date().toISOString(),
          autoConfigured: false,
          statusline: 'user',
          apiKeys: {
            OPENROUTER_API_KEY: {
              used: 'user',
              status: 'healthy',
              scopes: { project: 'missing', user: 'healthy', env: 'missing' },
            },
            OPENAI_API_KEY: 'not-required',
          },
          gitignore: 'installed',
        })
      )

      const result = await handleSetupCommand(projectDir, logger, output, {
        personas: false,
        homeDir,
      })

      expect(result.exitCode).toBe(0)

      // Existing healthy API key status should be preserved, not downgraded
      const content = await readFile(statusPath, 'utf-8')
      const status = JSON.parse(content)
      expect(status.apiKeys.OPENROUTER_API_KEY.status).toBe('healthy')
    })
  })

  describe('scripted mode - dev-mode scope guard', () => {
    async function enableDevMode(): Promise<void> {
      const statusPath = projectStatusFile()
      await mkdir(path.dirname(statusPath), { recursive: true })
      await writeFile(
        statusPath,
        JSON.stringify({
          version: 1,
          lastUpdatedAt: new Date().toISOString(),
          autoConfigured: false,
          statusline: 'local',
          apiKeys: {
            OPENROUTER_API_KEY: 'not-required',
            OPENAI_API_KEY: 'not-required',
          },
          gitignore: 'installed',
          devMode: true,
        })
      )
    }

    test('rejects --statusline-scope=project when dev-mode active', async () => {
      await enableDevMode()
      const result = await handleSetupCommand(projectDir, logger, output, {
        statuslineScope: 'project',
        homeDir,
      })

      expect(result.exitCode).toBe(1)
      expect(output.data).toContain('Dev-mode')
      expect(output.data).toContain('--statusline-scope=project')
    })

    test('rejects --statusline-scope=local when dev-mode active', async () => {
      await enableDevMode()
      const result = await handleSetupCommand(projectDir, logger, output, {
        statuslineScope: 'local',
        homeDir,
      })

      expect(result.exitCode).toBe(1)
      expect(output.data).toContain('Dev-mode')
    })

    test('allows --statusline-scope=user when dev-mode active', async () => {
      await enableDevMode()
      const result = await handleSetupCommand(projectDir, logger, output, {
        statuslineScope: 'user',
        homeDir,
      })

      expect(result.exitCode).toBe(0)
      expect(output.data).not.toContain('Dev-mode is active')
    })

    test('rejects --marketplace-scope=project when dev-mode active', async () => {
      await enableDevMode()
      const result = await handleSetupCommand(projectDir, logger, output, {
        marketplaceScope: 'project',
        homeDir,
      })

      expect(result.exitCode).toBe(1)
      expect(output.data).toContain('Dev-mode')
    })

    test('rejects --plugin-scope=local when dev-mode active', async () => {
      await enableDevMode()
      const result = await handleSetupCommand(projectDir, logger, output, {
        pluginScope: 'local',
        homeDir,
      })

      expect(result.exitCode).toBe(1)
      expect(output.data).toContain('Dev-mode')
    })

    test('allows all non-scope flags when dev-mode active', async () => {
      await enableDevMode()
      const result = await handleSetupCommand(projectDir, logger, output, {
        gitignore: true,
        personas: true,
        homeDir,
      })

      expect(result.exitCode).toBe(0)
      expect(output.data).not.toContain('Dev-mode is active')
    })

    test('no blocking when dev-mode is NOT active', async () => {
      // No dev-mode setup — should allow project scope normally
      const result = await handleSetupCommand(projectDir, logger, output, {
        statuslineScope: 'project',
        homeDir,
      })

      expect(result.exitCode).toBe(0)
    })
  })

  describe('doctor mode', () => {
    test('respects project-level status over user-level', async () => {
      // Create user-level status (missing key)
      const userSidekickDir = path.join(homeDir, '.sidekick')
      await mkdir(userSidekickDir, { recursive: true })
      const userStatusPath = path.join(userSidekickDir, USER_STATUS_FILENAME)
      const userStatus = {
        version: 1,
        lastUpdatedAt: new Date().toISOString(),
        preferences: {
          autoConfigureProjects: true,
          defaultStatuslineScope: 'user',
          defaultApiKeyScope: 'user',
        },
        statusline: 'user',
        apiKeys: {
          OPENROUTER_API_KEY: 'missing',
          OPENAI_API_KEY: 'not-required',
        },
      }
      await writeFile(userStatusPath, JSON.stringify(userStatus, null, 2))

      // Create project-level status (healthy, references user key)
      const projectStatusPath = projectStatusFile()
      await mkdir(path.dirname(projectStatusPath), { recursive: true })
      const projectStatus = {
        version: 1,
        lastUpdatedAt: new Date().toISOString(),
        autoConfigured: false,
        statusline: 'user',
        apiKeys: {
          OPENROUTER_API_KEY: 'user',
          OPENAI_API_KEY: 'not-required',
        },
      }
      await writeFile(projectStatusPath, JSON.stringify(projectStatus, null, 2))

      const result = await handleSetupCommand(projectDir, logger, output, { checkOnly: true, homeDir })

      // Project says statusline is configured, but API key is 'user' (referencing user-level),
      // which is 'missing' - so overall should be unhealthy
      expect(result.exitCode).toBe(1)
      expect(output.data).toContain('needs attention')
    })
  })

  describe('doctor --fix mode', () => {
    test('fixes missing gitignore', async () => {
      await handleSetupCommand(projectDir, logger, output, {
        checkOnly: true,
        fix: true,
        homeDir,
      })

      // Should have attempted to fix gitignore
      expect(output.data).toContain('Gitignore')
      // Check that .sidekick/.gitignore was created (new format, config-only)
      const sidekickGitignorePath = path.join(projectDir, '.sidekick', '.gitignore')
      const content = await readFile(sidekickGitignorePath, 'utf-8')
      expect(content).toContain('.env')
    })

    test('fixes missing statusline by configuring at user scope', async () => {
      // Create user setup-status so that check doesn't fail on missing user setup
      const sidekickDir = path.join(homeDir, '.sidekick')
      await mkdir(sidekickDir, { recursive: true })
      await writeFile(
        path.join(sidekickDir, USER_STATUS_FILENAME),
        JSON.stringify({
          version: 1,
          lastUpdatedAt: new Date().toISOString(),
          preferences: { autoConfigureProjects: true, defaultStatuslineScope: 'user', defaultApiKeyScope: 'skip' },
          statusline: 'none',
          apiKeys: { OPENROUTER_API_KEY: 'not-required', OPENAI_API_KEY: 'not-required' },
        })
      )

      await handleSetupCommand(projectDir, logger, output, {
        checkOnly: true,
        fix: true,
        homeDir,
      })

      expect(output.data).toContain('Statusline')
      // User-level settings.json should have been created with statusline
      const settingsPath = path.join(homeDir, '.claude', 'settings.json')
      const content = await readFile(settingsPath, 'utf-8')
      const settings = JSON.parse(content)
      expect(settings.statusLine.command).toContain('sidekick')
    })

    test('fixes missing user setup-status file', async () => {
      // No user setup status file exists
      await handleSetupCommand(projectDir, logger, output, {
        checkOnly: true,
        fix: true,
        homeDir,
      })

      expect(output.data).toContain('User Setup')
      // User setup status file should now exist
      const statusPath = path.join(homeDir, '.sidekick', USER_STATUS_FILENAME)
      const content = await readFile(statusPath, 'utf-8')
      const status = JSON.parse(content)
      expect(status.version).toBe(1)
    })

    test('skips API key issues with guidance message', async () => {
      // Create user setup with missing API key
      const sidekickDir = path.join(homeDir, '.sidekick')
      await mkdir(sidekickDir, { recursive: true })
      await writeFile(
        path.join(sidekickDir, USER_STATUS_FILENAME),
        JSON.stringify({
          version: 1,
          lastUpdatedAt: new Date().toISOString(),
          preferences: { autoConfigureProjects: true, defaultStatuslineScope: 'user', defaultApiKeyScope: 'user' },
          statusline: 'user',
          apiKeys: { OPENROUTER_API_KEY: 'missing', OPENAI_API_KEY: 'not-required' },
        })
      )

      // Create statusline so that's not a problem
      const claudeDir = path.join(homeDir, '.claude')
      await mkdir(claudeDir, { recursive: true })
      await writeFile(
        path.join(claudeDir, 'settings.json'),
        JSON.stringify({ statusLine: { command: 'npx @scotthamilton77/sidekick statusline' } })
      )

      const result = await handleSetupCommand(projectDir, logger, output, {
        checkOnly: true,
        fix: true,
        homeDir,
      })

      // API key can't be auto-fixed — should mention manual setup and exit 1
      expect(output.data).toContain('sidekick setup')
      expect(result.exitCode).toBe(1)
    })

    test('prints fix actions and reports unfixable issues', async () => {
      // Start with no config at all — everything unhealthy
      // After --fix: statusline, gitignore, user setup should be fixed
      // API key remains unfixable (personas enabled by default)
      const result = await handleSetupCommand(projectDir, logger, output, {
        checkOnly: true,
        fix: true,
        homeDir,
      })

      // Should have printed fix actions
      expect(output.data).toContain('Fixing')
      // API key is unfixable → exit 1
      expect(result.exitCode).toBe(1)
      expect(output.data).toContain('Requires manual action')
    })

    test('exits 0 with no fixes when already healthy', async () => {
      // Set up fully healthy state: statusline, API key, gitignore, user setup
      const claudeDir = path.join(homeDir, '.claude')
      await mkdir(claudeDir, { recursive: true })
      await writeFile(
        path.join(claudeDir, 'settings.json'),
        JSON.stringify(
          {
            statusLine: { command: 'npx @scotthamilton77/sidekick statusline' },
            hooks: {
              SessionStart: [
                { hooks: [{ type: 'command', command: 'npx @scotthamilton77/sidekick hook session-start' }] },
              ],
            },
          },
          null,
          2
        )
      )

      // User .env with API key
      const sidekickDir = path.join(homeDir, '.sidekick')
      await mkdir(sidekickDir, { recursive: true })
      await writeFile(path.join(sidekickDir, '.env'), 'OPENROUTER_API_KEY=sk-or-test-key\n')

      // User setup status
      await writeFile(
        path.join(sidekickDir, USER_STATUS_FILENAME),
        JSON.stringify({
          version: 1,
          lastUpdatedAt: new Date().toISOString(),
          preferences: { autoConfigureProjects: true, defaultStatuslineScope: 'user', defaultApiKeyScope: 'user' },
          statusline: 'user',
          apiKeys: { OPENROUTER_API_KEY: 'healthy', OPENAI_API_KEY: 'not-required' },
        })
      )

      // Complete .sidekick/.gitignore (new format — required for healthy status)
      const healthySidekickDir = path.join(projectDir, '.sidekick')
      await mkdir(healthySidekickDir, { recursive: true })
      await writeFile(
        path.join(healthySidekickDir, '.gitignore'),
        [
          '# Sidekick — managed file, do not edit manually',
          '.env',
          '.env.local',
          '*.local.yaml',
          'assets.local/',
          '.gitignore',
        ].join('\n') + '\n'
      )

      const result = await handleSetupCommand(projectDir, logger, output, {
        checkOnly: true,
        fix: true,
        homeDir,
      })

      expect(result.exitCode).toBe(0)
      expect(output.data).toContain('healthy')
      // No fix actions should be reported
      expect(output.data).not.toContain('Fixing')
      expect(output.data).not.toContain('Requires manual action')
    })

    test('reports no fixable issues for --fix --only=api-keys', async () => {
      // API keys cannot be auto-fixed — --only=api-keys with --fix should report
      // the API key status but perform no actual fixes
      const result = await handleSetupCommand(projectDir, logger, output, {
        checkOnly: true,
        fix: true,
        only: 'api-keys',
        homeDir,
      })

      // Filtered fix mode — no fix block exists for api-keys
      expect(result.exitCode).toBe(0)
      expect(output.data).toContain('OpenRouter API Key')
      expect(output.data).toContain('No fixable issues found')
      // Should NOT have fixed anything else (statusline, gitignore, etc.)
      expect(output.data).not.toContain('Fixing: Statusline')
      expect(output.data).not.toContain('Fixing: Gitignore')
    })

    test('skips statusline fix when dev-mode statusline is active', async () => {
      // Dev-mode statusline at local scope — detectActualStatusline sees it as
      // configured (command contains "sidekick"), so the fix block is not entered.
      const projectClaudeDir = path.join(projectDir, '.claude')
      await mkdir(projectClaudeDir, { recursive: true })
      await writeFile(
        path.join(projectClaudeDir, 'settings.local.json'),
        JSON.stringify({
          statusLine: {
            type: 'command',
            command: '/path/to/dev-sidekick statusline --project-dir=$CLAUDE_PROJECT_DIR',
          },
        })
      )

      // User setup-status exists (to avoid user-setup fix noise)
      const sidekickDir = path.join(homeDir, '.sidekick')
      await mkdir(sidekickDir, { recursive: true })
      await writeFile(
        path.join(sidekickDir, USER_STATUS_FILENAME),
        JSON.stringify({
          version: 1,
          lastUpdatedAt: new Date().toISOString(),
          preferences: { autoConfigureProjects: true, defaultStatuslineScope: 'user', defaultApiKeyScope: 'skip' },
          statusline: 'none',
          apiKeys: { OPENROUTER_API_KEY: 'not-required', OPENAI_API_KEY: 'not-required' },
        })
      )

      const result = await handleSetupCommand(projectDir, logger, output, {
        checkOnly: true,
        fix: true,
        only: 'statusline',
        homeDir,
      })

      // Statusline is detected as configured via dev-mode — no fix attempted
      expect(result.exitCode).toBe(0)
      expect(output.data).not.toContain('Fixing: Statusline')
      expect(output.data).toContain('No fixable issues found')

      // Dev-mode statusline should remain untouched
      const localContent = await readFile(path.join(projectClaudeDir, 'settings.local.json'), 'utf-8')
      const localSettings = JSON.parse(localContent)
      expect(localSettings.statusLine.command).toContain('dev-sidekick')
    })

    test('is idempotent — second --fix applies no new fixes', async () => {
      // First run: no config at all — fixes statusline, gitignore, user setup
      // API key remains unfixable in both runs
      const result1 = await handleSetupCommand(projectDir, logger, output, {
        checkOnly: true,
        fix: true,
        homeDir,
      })

      // First run should apply fixes
      expect(output.data).toContain('Fixing')
      expect(result1.exitCode).toBe(1) // API key unfixable → exit 1

      // Capture what was fixed in the first run
      const firstRunOutput = output.data
      expect(firstRunOutput).toContain('Fixing: Statusline')
      expect(firstRunOutput).toContain('Fixing: Gitignore')
      expect(firstRunOutput).toContain('Fixing: User Setup')

      // Reset output for second run
      output = new CollectingWritable()

      // Second run: statusline, gitignore, user-setup are now healthy —
      // only API key remains unfixable, no new fixes should be applied
      const result2 = await handleSetupCommand(projectDir, logger, output, {
        checkOnly: true,
        fix: true,
        homeDir,
      })

      // Still exit 1 (API key remains unfixable) but no fixes applied
      expect(result2.exitCode).toBe(1)
      expect(output.data).not.toContain('Fixing: Statusline')
      expect(output.data).not.toContain('Fixing: Gitignore')
      expect(output.data).not.toContain('Fixing: User Setup')
      // API key still flagged as unfixable
      expect(output.data).toContain('Requires manual action')
    })

    test('respects --only filter during fix', async () => {
      const result = await handleSetupCommand(projectDir, logger, output, {
        checkOnly: true,
        fix: true,
        only: 'gitignore',
        homeDir,
      })

      expect(result.exitCode).toBe(0)

      // Should fix gitignore — new format: .sidekick/.gitignore
      const sidekickGitignorePath = path.join(projectDir, '.sidekick', '.gitignore')
      const content = await readFile(sidekickGitignorePath, 'utf-8')
      expect(content).toContain('.env')

      // Should NOT have created statusline settings (not in --only)
      const settingsPath = path.join(homeDir, '.claude', 'settings.json')
      await expect(readFile(settingsPath, 'utf-8')).rejects.toThrow()
    })
  })

  describe('auto-configure scope gate', () => {
    test('scripted mode warns and skips --auto-config=auto when plugin scope is project', async () => {
      const result = await handleSetupCommand(projectDir, logger, output, {
        pluginScope: 'project',
        autoConfig: 'auto',
        homeDir,
      })

      expect(result.exitCode).toBe(0)
      expect(output.data).toContain('Auto-configure requires user-scoped plugin installation')
      expect(output.data).toContain('Skipping --auto-config=auto')

      // User status should NOT have autoConfigureProjects: true
      const userStatusPath = path.join(homeDir, '.sidekick', USER_STATUS_FILENAME)
      await expect(readFile(userStatusPath, 'utf-8')).rejects.toThrow()
    })

    test('scripted mode allows --auto-config=auto when plugin scope is user', async () => {
      const result = await handleSetupCommand(projectDir, logger, output, {
        pluginScope: 'user',
        autoConfig: 'auto',
        homeDir,
      })

      expect(result.exitCode).toBe(0)
      expect(output.data).toContain("Auto-config set to 'auto'")

      // User status should have autoConfigureProjects: true
      const userStatusPath = path.join(homeDir, '.sidekick', USER_STATUS_FILENAME)
      const content = await readFile(userStatusPath, 'utf-8')
      const status = JSON.parse(content)
      expect(status.preferences.autoConfigureProjects).toBe(true)
    })

    test('scripted mode detects project-scoped plugin and warns when --plugin-scope omitted', async () => {
      vi.mocked(detectInstalledScope).mockResolvedValueOnce('project')

      const result = await handleSetupCommand(projectDir, logger, output, {
        autoConfig: 'auto',
        homeDir,
      })

      expect(result.exitCode).toBe(0)
      expect(output.data).toContain('Auto-configure requires user-scoped plugin installation')
      expect(output.data).toContain('Skipping --auto-config=auto')
    })

    test('scripted mode detects user-scoped plugin and allows when --plugin-scope omitted', async () => {
      vi.mocked(detectInstalledScope).mockResolvedValueOnce('user')

      const result = await handleSetupCommand(projectDir, logger, output, {
        autoConfig: 'auto',
        homeDir,
      })

      expect(result.exitCode).toBe(0)
      expect(output.data).toContain("Auto-config set to 'auto'")
    })

    test('scripted mode allows --auto-config=manual regardless of plugin scope', async () => {
      const result = await handleSetupCommand(projectDir, logger, output, {
        pluginScope: 'project',
        autoConfig: 'manual',
        homeDir,
      })

      expect(result.exitCode).toBe(0)
      expect(output.data).toContain("Auto-config set to 'manual'")

      // User status should have autoConfigureProjects: false
      const userStatusPath = path.join(homeDir, '.sidekick', USER_STATUS_FILENAME)
      const content = await readFile(userStatusPath, 'utf-8')
      const status = JSON.parse(content)
      expect(status.preferences.autoConfigureProjects).toBe(false)
    })

    test('doctor warns when auto-configure enabled but plugin not user-scoped', async () => {
      // Setup: user status with autoConfigureProjects: true
      const sidekickDir = path.join(homeDir, '.sidekick')
      await mkdir(sidekickDir, { recursive: true })
      await writeFile(
        path.join(sidekickDir, USER_STATUS_FILENAME),
        JSON.stringify({
          version: 1,
          lastUpdatedAt: new Date().toISOString(),
          preferences: { autoConfigureProjects: true, defaultStatuslineScope: 'user', defaultApiKeyScope: 'user' },
          statusline: 'user',
          apiKeys: { OPENROUTER_API_KEY: 'missing', OPENAI_API_KEY: 'not-required' },
        })
      )

      // Override spawn mock to report NO plugin installed (plugin detection returns 'none')
      const { spawn } = await import('node:child_process')
      vi.mocked(spawn).mockImplementation((cmd: string, args?: readonly string[]) => {
        const proc = new EventEmitter() as EventEmitter & {
          stdout: EventEmitter
          stderr: EventEmitter
          pid: number
          kill: () => void
        }
        proc.stdout = new EventEmitter()
        proc.stderr = new EventEmitter()
        proc.pid = 12345
        proc.kill = () => {}

        if (cmd === 'claude' && args?.includes('plugin') && args?.includes('list')) {
          setImmediate(() => {
            // Return empty array = no plugin installed
            proc.stdout.emit('data', Buffer.from('[]'))
            proc.emit('close', 0, null)
          })
          return proc as ReturnType<typeof spawn>
        }

        setImmediate(() => proc.emit('close', 0, null))
        return proc as ReturnType<typeof spawn>
      })

      const result = await handleSetupCommand(projectDir, logger, output, {
        checkOnly: true,
        only: 'auto-config',
        homeDir,
      })

      expect(result.exitCode).toBe(0)
      expect(output.data).toContain('Auto-configure is enabled but plugin is not installed at user scope')
    })
  })
})
