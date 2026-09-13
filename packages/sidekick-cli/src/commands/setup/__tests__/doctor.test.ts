/**
 * Tests for doctor.ts — health check and auto-fix logic.
 *
 * Tests runDoctor (the main entry point) and the internal runDoctorFixes path.
 * Mocks all external dependencies to isolate the doctor's orchestration and
 * output formatting logic.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { PassThrough } from 'node:stream'
import { mkdtemp, mkdir, writeFile, rm, readdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createFakeLogger } from '@sidekick/testing-fixtures'
import type { MockedLogger } from '@sidekick/testing-fixtures'
import { projectStateDir } from '@sidekick/core'
import { DEFAULT_SESSION_SUMMARY_CONFIG } from '@sidekick/feature-session-summary'

// ============================================================================
// Hoisted mocks — vi.hoisted() ensures these are available when vi.mock()
// factories execute (vi.mock is hoisted above all other code)
// ============================================================================

const {
  mockRunDoctorCheck,
  mockDetectPluginInstallation,
  mockDetectPluginLiveness,
  mockGetUserStatus,
  mockWriteUserStatus,
  mockWriteProjectStatus,
  mockGetProjectStatus,
  mockDetectGitignoreStatus,
  mockInstallGitignoreSection,
  mockDetectLegacyGitignoreSection,
  mockRemoveLegacyGitignoreSection,
  mockFindZombieDaemons,
  mockKillZombieDaemons,
  mockEnsurePluginInstalled,
  mockDetectShell,
  mockInstallAlias,
  mockIsAliasInRcFile,
  mockConfigureStatusline,
  mockDetectStatuslineScopes,
  mockConfigGet,
  mockSetDevMode,
} = vi.hoisted(() => ({
  mockRunDoctorCheck: vi.fn(),
  mockDetectPluginInstallation: vi.fn(),
  mockDetectPluginLiveness: vi.fn(),
  mockGetUserStatus: vi.fn(),
  mockWriteUserStatus: vi.fn(),
  mockWriteProjectStatus: vi.fn(),
  mockGetProjectStatus: vi.fn(),
  mockDetectGitignoreStatus: vi.fn(),
  mockInstallGitignoreSection: vi.fn(),
  mockDetectLegacyGitignoreSection: vi.fn(),
  mockRemoveLegacyGitignoreSection: vi.fn(),
  mockFindZombieDaemons: vi.fn(),
  mockKillZombieDaemons: vi.fn(),
  mockEnsurePluginInstalled: vi.fn(),
  mockDetectShell: vi.fn(),
  mockInstallAlias: vi.fn(),
  mockIsAliasInRcFile: vi.fn(),
  mockConfigureStatusline: vi.fn(),
  mockDetectStatuslineScopes: vi.fn(),
  mockConfigGet: vi.fn(),
  mockSetDevMode: vi.fn(),
}))

// ============================================================================
// Module mocks
// ============================================================================

vi.mock('@sidekick/core', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@sidekick/core')>()
  const MockSetupStatusService = vi.fn().mockImplementation(function () {
    return {
      runDoctorCheck: mockRunDoctorCheck,
      detectPluginInstallation: mockDetectPluginInstallation,
      detectPluginLiveness: mockDetectPluginLiveness,
      getUserStatus: mockGetUserStatus,
      writeUserStatus: mockWriteUserStatus,
      writeProjectStatus: mockWriteProjectStatus,
      getProjectStatus: mockGetProjectStatus,
      setDevMode: mockSetDevMode,
    }
  })
  // Preserve static methods used by doctor.ts (runDoctorFixes creates a UserSetupStatus)

  const mock = MockSetupStatusService as any
  mock.userApiKeyStatusFromHealth = actual.SetupStatusService.userApiKeyStatusFromHealth
  mock.projectApiKeyStatusFromHealth = actual.SetupStatusService.projectApiKeyStatusFromHealth
  return {
    ...actual,
    SetupStatusService: MockSetupStatusService,
    detectGitignoreStatus: mockDetectGitignoreStatus,
    installGitignoreSection: mockInstallGitignoreSection,
    detectLegacyGitignoreSection: mockDetectLegacyGitignoreSection,
    removeLegacyGitignoreSection: mockRemoveLegacyGitignoreSection,
    findZombieDaemons: mockFindZombieDaemons,
    killZombieDaemons: mockKillZombieDaemons,
    configGet: mockConfigGet,
  }
})

vi.mock('../plugin-installer.js', () => ({
  ensurePluginInstalled: mockEnsurePluginInstalled,
}))

vi.mock('../shell-alias.js', () => ({
  detectShell: mockDetectShell,
  installAlias: mockInstallAlias,
  isAliasInRcFile: mockIsAliasInRcFile,
}))

vi.mock('../helpers.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../helpers.js')>()
  return {
    ...actual,
    configureStatusline: mockConfigureStatusline,
    detectStatuslineScopes: mockDetectStatuslineScopes,
  }
})

import { runDoctor } from '../doctor.js'
import { DEV_MODE_SUPPRESSED_JSON, DEV_MODE_SUPPRESSION_PREFIX } from '../../../utils/dev-mode-guard.js'

// ============================================================================
// Test Helpers
// ============================================================================

function createStdout(): { stdout: NodeJS.WritableStream; getOutput: () => string } {
  const chunks: Buffer[] = []
  const stdout = new PassThrough()
  stdout.on('data', (chunk: Buffer) => chunks.push(chunk))
  return { stdout, getOutput: () => Buffer.concat(chunks).toString() }
}

/** Healthy doctor check result — all green */
// eslint-disable-next-line @typescript-eslint/explicit-function-return-type
function healthyDoctorResult() {
  return {
    overallHealth: 'healthy' as const,
    userSetupExists: true,
    fixes: [],
    apiKeys: {
      OPENROUTER_API_KEY: {
        actual: 'healthy',
        used: 'user',
        scopes: { project: 'missing' as const, user: 'healthy' as const, env: 'missing' as const },
      },
    },
    statusline: { actual: 'user' },
    buildIdentity: {
      identity: '1.2.3',
      isDevBuild: false,
      devHooksRegistered: false,
      devModeFlag: false,
      verdict: 'published' as const,
    },
  }
}

/** Unhealthy doctor check result */
// eslint-disable-next-line @typescript-eslint/explicit-function-return-type
function unhealthyDoctorResult() {
  return {
    overallHealth: 'needs-attention' as const,
    userSetupExists: false,
    fixes: [],
    apiKeys: {
      OPENROUTER_API_KEY: {
        actual: 'missing',
        used: null,
        scopes: { project: 'missing' as const, user: 'missing' as const, env: 'missing' as const },
      },
    },
    statusline: { actual: 'none' },
    buildIdentity: {
      identity: '1.2.3',
      isDevBuild: false,
      devHooksRegistered: false,
      devModeFlag: false,
      verdict: 'published' as const,
    },
  }
}

// ============================================================================
// Tests
// ============================================================================

describe('runDoctor', () => {
  let logger: MockedLogger
  const projectDir = '/test/project'
  const homeDir = '/test/home'

  beforeEach(() => {
    logger = createFakeLogger()

    // Clear all hoisted mocks
    mockRunDoctorCheck.mockClear()
    mockDetectPluginInstallation.mockClear()
    mockDetectPluginLiveness.mockClear()
    mockGetUserStatus.mockClear()
    mockWriteUserStatus.mockClear()
    mockWriteProjectStatus.mockClear()
    mockGetProjectStatus.mockClear()
    mockDetectGitignoreStatus.mockClear()
    mockInstallGitignoreSection.mockClear()
    mockDetectLegacyGitignoreSection.mockReset()
    mockRemoveLegacyGitignoreSection.mockReset()
    mockFindZombieDaemons.mockClear()
    mockKillZombieDaemons.mockClear()
    mockEnsurePluginInstalled.mockClear()
    mockDetectShell.mockClear()
    mockInstallAlias.mockClear()
    mockIsAliasInRcFile.mockClear()
    mockConfigureStatusline.mockClear()
    mockDetectStatuslineScopes.mockClear()
    mockConfigGet.mockClear()
    mockSetDevMode.mockClear()

    // Default healthy state
    mockRunDoctorCheck.mockResolvedValue(healthyDoctorResult())
    mockDetectPluginInstallation.mockResolvedValue('plugin')
    mockDetectPluginLiveness.mockResolvedValue('active')
    mockDetectGitignoreStatus.mockResolvedValue('installed')
    mockFindZombieDaemons.mockResolvedValue([])
    mockGetUserStatus.mockResolvedValue(null)
    mockDetectShell.mockReturnValue({ name: 'zsh', rcFile: '.zshrc' })
    mockIsAliasInRcFile.mockReturnValue(true)
    mockSetDevMode.mockResolvedValue(undefined)
    mockDetectStatuslineScopes.mockResolvedValue(['user'])
    // Default: session-summary enabled, snarkyMessages true, resumeMessages false
    mockConfigGet.mockReturnValue({
      value: { enabled: true, settings: { snarkyMessages: true, resumeMessages: false } },
    })
  })

  // --------------------------------------------------------------------------
  // Basic execution
  // --------------------------------------------------------------------------

  it('outputs doctor header', async () => {
    const { stdout, getOutput } = createStdout()
    await runDoctor(projectDir, logger, stdout, { homeDir })
    const output = getOutput()
    expect(output).toContain('Sidekick Doctor')
    expect(output).toContain('===============')
  })

  it('returns exitCode 0 when all checks healthy', async () => {
    const { stdout } = createStdout()
    const result = await runDoctor(projectDir, logger, stdout, { homeDir })
    expect(result.exitCode).toBe(0)
  })

  it('returns exitCode 1 when overall unhealthy', async () => {
    mockRunDoctorCheck.mockResolvedValue(unhealthyDoctorResult())
    mockDetectPluginInstallation.mockResolvedValue('none')
    mockDetectGitignoreStatus.mockResolvedValue('missing')
    mockDetectPluginLiveness.mockResolvedValue('inactive')

    const { stdout } = createStdout()
    const result = await runDoctor(projectDir, logger, stdout, { homeDir })
    expect(result.exitCode).toBe(1)
  })

  // --------------------------------------------------------------------------
  // --only filtering
  // --------------------------------------------------------------------------

  it('returns exitCode 1 for invalid --only check name', async () => {
    const { stdout, getOutput } = createStdout()
    const result = await runDoctor(projectDir, logger, stdout, {
      homeDir,
      only: 'bogus-check',
    })
    expect(result.exitCode).toBe(1)
    expect(getOutput()).toContain('Unknown doctor check(s): bogus-check')
  })

  it('runs only specified checks with --only', async () => {
    const { stdout, getOutput } = createStdout()
    await runDoctor(projectDir, logger, stdout, {
      homeDir,
      only: 'gitignore',
    })
    const output = getOutput()
    // gitignore check was run
    expect(mockDetectGitignoreStatus).toHaveBeenCalled()
    // Other checks were NOT run
    expect(mockRunDoctorCheck).not.toHaveBeenCalled()
    expect(mockDetectPluginInstallation).not.toHaveBeenCalled()
    expect(mockFindZombieDaemons).not.toHaveBeenCalled()
  })

  it('accepts comma-separated --only values', async () => {
    const { stdout } = createStdout()
    await runDoctor(projectDir, logger, stdout, {
      homeDir,
      only: 'gitignore,zombies',
    })
    expect(mockDetectGitignoreStatus).toHaveBeenCalled()
    expect(mockFindZombieDaemons).toHaveBeenCalled()
    expect(mockRunDoctorCheck).not.toHaveBeenCalled()
  })

  // --------------------------------------------------------------------------
  // Individual check outputs
  // --------------------------------------------------------------------------

  it('reports API key health in output', async () => {
    const { stdout, getOutput } = createStdout()
    await runDoctor(projectDir, logger, stdout, { homeDir })
    const output = getOutput()
    expect(output).toContain('OpenRouter API Key')
  })

  it('reports statusline status in output', async () => {
    const { stdout, getOutput } = createStdout()
    await runDoctor(projectDir, logger, stdout, { homeDir })
    const output = getOutput()
    expect(output).toContain('Statusline')
  })

  it('reports gitignore status', async () => {
    const { stdout, getOutput } = createStdout()
    await runDoctor(projectDir, logger, stdout, { homeDir })
    expect(getOutput()).toContain('Gitignore')
  })

  it('reports plugin status', async () => {
    const { stdout, getOutput } = createStdout()
    await runDoctor(projectDir, logger, stdout, { homeDir })
    expect(getOutput()).toContain('Plugin')
  })

  it('reports zombie daemon count', async () => {
    const { stdout, getOutput } = createStdout()
    await runDoctor(projectDir, logger, stdout, { homeDir })
    expect(getOutput()).toContain('Zombie Daemons')
  })

  it('reports zombie daemons when found', async () => {
    mockFindZombieDaemons.mockResolvedValue([{ pid: 1234 }, { pid: 5678 }])
    const { stdout, getOutput } = createStdout()
    await runDoctor(projectDir, logger, stdout, { homeDir })
    const output = getOutput()
    expect(output).toContain('2 found')
  })

  it('reports shell alias status when configured', async () => {
    mockIsAliasInRcFile.mockReturnValue(true)
    const { stdout, getOutput } = createStdout()
    await runDoctor(projectDir, logger, stdout, { homeDir })
    expect(getOutput()).toContain('Shell Alias')
    expect(getOutput()).toContain('configured')
  })

  it('reports shell alias as not configured', async () => {
    mockIsAliasInRcFile.mockReturnValue(false)
    const { stdout, getOutput } = createStdout()
    await runDoctor(projectDir, logger, stdout, { homeDir })
    expect(getOutput()).toContain('Shell Alias')
    expect(getOutput()).toContain('not configured')
  })

  it('reports unsupported shell for alias check', async () => {
    mockDetectShell.mockReturnValue(null)
    const { stdout, getOutput } = createStdout()
    await runDoctor(projectDir, logger, stdout, { homeDir })
    expect(getOutput()).toContain('unsupported shell')
  })

  // --------------------------------------------------------------------------
  // Build identity check
  // --------------------------------------------------------------------------

  describe('build-identity check', () => {
    it('renders build-identity verdict line with --only=build-identity (published)', async () => {
      mockRunDoctorCheck.mockResolvedValue({
        ...healthyDoctorResult(),
        buildIdentity: {
          identity: '1.2.3',
          isDevBuild: false,
          devHooksRegistered: false,
          devModeFlag: false,
          verdict: 'published' as const,
        },
      })
      const { stdout, getOutput } = createStdout()
      await runDoctor(projectDir, logger, stdout, { homeDir, only: 'build-identity' })
      const output = getOutput()
      expect(output).toMatch(/Build identity/i)
      expect(output).toContain('published install')
    })

    it('renders dev-build detail when running a dev build with no dev hooks (verdict published)', async () => {
      // isDevBuild=true but devHooksRegistered=false yields verdict 'published'.
      // The detail must reflect the dev build, not a contradictory 'published install'.
      mockRunDoctorCheck.mockResolvedValue({
        ...healthyDoctorResult(),
        buildIdentity: {
          identity: 'dev:abc123',
          isDevBuild: true,
          devHooksRegistered: false,
          devModeFlag: false,
          verdict: 'published' as const,
        },
      })
      const { stdout, getOutput } = createStdout()
      await runDoctor(projectDir, logger, stdout, { homeDir, only: 'build-identity' })
      const output = getOutput()
      expect(output).toMatch(/Build identity/i)
      expect(output).toContain('dev build — no dev-mode hooks configured')
      expect(output).not.toContain('published install')
    })

    it('renders dev-consistent verdict when dev hooks and devMode flag are both on', async () => {
      mockRunDoctorCheck.mockResolvedValue({
        ...healthyDoctorResult(),
        buildIdentity: {
          identity: 'dev:abc123',
          isDevBuild: true,
          devHooksRegistered: true,
          devModeFlag: true,
          verdict: 'dev-consistent' as const,
        },
      })
      const { stdout, getOutput } = createStdout()
      await runDoctor(projectDir, logger, stdout, { homeDir, only: 'build-identity' })
      const output = getOutput()
      expect(output).toMatch(/Build identity/i)
      expect(output).toContain('dev-mode active & consistent')
    })

    it('renders dev-flag-off verdict when dev hooks installed but devMode flag is off', async () => {
      mockRunDoctorCheck.mockResolvedValue({
        ...healthyDoctorResult(),
        buildIdentity: {
          identity: 'dev:abc123',
          isDevBuild: true,
          devHooksRegistered: true,
          devModeFlag: false,
          verdict: 'dev-flag-off' as const,
        },
      })
      const { stdout, getOutput } = createStdout()
      await runDoctor(projectDir, logger, stdout, { homeDir, only: 'build-identity' })
      const output = getOutput()
      expect(output).toMatch(/Build identity/i)
      expect(output).toContain('dev hooks installed but devMode flag is off')
    })

    it('re-asserts devMode flag via --fix --only=build-identity when verdict is dev-flag-off', async () => {
      mockRunDoctorCheck.mockResolvedValue({
        ...healthyDoctorResult(),
        buildIdentity: {
          identity: 'dev:abc123',
          isDevBuild: true,
          devHooksRegistered: true,
          devModeFlag: false,
          verdict: 'dev-flag-off' as const,
        },
      })
      const { stdout, getOutput } = createStdout()
      await runDoctor(projectDir, logger, stdout, {
        homeDir,
        only: 'build-identity',
        fix: true,
      })
      const output = getOutput()
      expect(mockSetDevMode).toHaveBeenCalledWith(true)
      expect(output).toContain('devMode flag re-asserted')
    })

    it('does not call setDevMode when verdict is dev-flag-off but devModeFlag is already true', async () => {
      // Case: dev hooks installed, flag already on, but published bundle is
      // running (isDevBuild=false). verdict is dev-flag-off, yet re-asserting
      // the flag is a no-op — the real problem is which bundle runs.
      mockRunDoctorCheck.mockResolvedValue({
        ...healthyDoctorResult(),
        buildIdentity: {
          identity: 'published',
          isDevBuild: false,
          devHooksRegistered: true,
          devModeFlag: true,
          verdict: 'dev-flag-off' as const,
        },
      })
      const { stdout } = createStdout()
      await runDoctor(projectDir, logger, stdout, {
        homeDir,
        only: 'build-identity',
        fix: true,
      })
      expect(mockSetDevMode).not.toHaveBeenCalled()
    })

    it('does not call setDevMode when verdict is not dev-flag-off', async () => {
      // Default healthyDoctorResult has verdict 'published'
      const { stdout } = createStdout()
      await runDoctor(projectDir, logger, stdout, {
        homeDir,
        only: 'build-identity',
        fix: true,
      })
      expect(mockSetDevMode).not.toHaveBeenCalled()
    })
  })

  // --------------------------------------------------------------------------
  // Doctor cache corrections
  // --------------------------------------------------------------------------

  it('displays cache corrections when found', async () => {
    mockRunDoctorCheck.mockResolvedValue({
      ...healthyDoctorResult(),
      fixes: ['Fixed user statusline cache', 'Fixed api key scope'],
    })
    const { stdout, getOutput } = createStdout()
    await runDoctor(projectDir, logger, stdout, { homeDir })
    const output = getOutput()
    expect(output).toContain('Cache corrections')
    expect(output).toContain('Fixed user statusline cache')
  })

  // --------------------------------------------------------------------------
  // Missing user setup warning
  // --------------------------------------------------------------------------

  it('warns when user setup-status.json is missing', async () => {
    mockRunDoctorCheck.mockResolvedValue({
      ...healthyDoctorResult(),
      userSetupExists: false,
    })
    const { stdout, getOutput } = createStdout()
    await runDoctor(projectDir, logger, stdout, { homeDir })
    expect(getOutput()).toContain('User Setup')
    expect(getOutput()).toContain('missing')
  })

  // --------------------------------------------------------------------------
  // Plugin + dev-mode coexistence (info, not warning)
  // --------------------------------------------------------------------------

  describe('when both plugin and dev-mode are present', () => {
    beforeEach(() => {
      mockDetectPluginInstallation.mockResolvedValue('both')
      mockDetectPluginLiveness.mockResolvedValue('active')
    })

    it('reports coexistence as info, not warning', async () => {
      const { stdout, getOutput } = createStdout()
      await runDoctor(projectDir, logger, stdout, { homeDir })
      const output = getOutput()
      const pluginLine = output.split('\n').find((line) => line.includes('Plugin'))

      expect(pluginLine).toBeDefined()
      // Should use info icon (bullet/info), not warning or success icons
      expect(pluginLine).toMatch(/•.*Plugin/)
      expect(pluginLine).toContain('plugin and dev-mode')
      expect(pluginLine).not.toMatch(/⚠/)
      expect(pluginLine).not.toMatch(/✓/)
    })

    it('reports overall health as healthy', async () => {
      const { stdout, getOutput } = createStdout()
      const result = await runDoctor(projectDir, logger, stdout, { homeDir })
      expect(result.exitCode).toBe(0)
      expect(getOutput()).toContain('✓ Overall: healthy')
    })

    it('does not suggest --fix', async () => {
      const { stdout, getOutput } = createStdout()
      await runDoctor(projectDir, logger, stdout, { homeDir })
      expect(getOutput()).not.toContain('sidekick doctor --fix')
    })

    /**
     * The consequence line is a claim about behaviour, so it is pinned to the
     * behaviour: the envelope and the stderr prefix are asserted through the
     * shared constants the suppressed paths actually write, not through copies
     * of their current text.
     */
    it('names the stdout of every deferring path, including the json envelope', async () => {
      const { stdout, getOutput } = createStdout()
      await runDoctor(projectDir, logger, stdout, { homeDir })
      const output = getOutput()

      expect(output).toContain('blank line')
      expect(output).toContain("'{}' for hooks")
      expect(output).toContain(DEV_MODE_SUPPRESSED_JSON)
      expect(output).toContain(DEV_MODE_SUPPRESSION_PREFIX)
      expect(output).toContain('--force-dev-mode')

      // No suppressed path is silent on stdout, so doctor must not claim one is.
      expect(output).not.toContain('nothing on stdout')
    })

    // The notice is best-effort by design: a bail whose stderr refuses the write
    // is silent. Doctor must not promise a notice it cannot guarantee, so the
    // exception is named here rather than left to the reader.
    it('qualifies the stderr promise instead of claiming every deferral announces itself', async () => {
      const { stdout, getOutput } = createStdout()
      await runDoctor(projectDir, logger, stdout, { homeDir })
      const output = getOutput()

      expect(output).toContain('unless stderr is closed or')
      expect(output).not.toMatch(/every deferral/i)
    })
  })

  // --------------------------------------------------------------------------
  // Auto-config warning
  // --------------------------------------------------------------------------

  it('warns when auto-configure enabled but plugin not user-scoped', async () => {
    mockGetUserStatus.mockResolvedValue({
      preferences: { autoConfigureProjects: true },
    })
    mockDetectPluginInstallation.mockResolvedValue('dev-mode')

    const { stdout, getOutput } = createStdout()
    await runDoctor(projectDir, logger, stdout, { homeDir })
    expect(getOutput()).toContain('Auto-configure is enabled but plugin is not installed at user scope')
  })

  // --------------------------------------------------------------------------
  // --fix mode (full)
  // --------------------------------------------------------------------------

  it('runs fixes when unhealthy and --fix is set', async () => {
    mockRunDoctorCheck.mockResolvedValue(unhealthyDoctorResult())
    mockDetectPluginInstallation.mockResolvedValue('none')
    mockDetectGitignoreStatus.mockResolvedValue('missing')
    mockConfigureStatusline.mockResolvedValue('written')
    mockInstallGitignoreSection.mockResolvedValue({ status: 'installed' })
    mockEnsurePluginInstalled.mockResolvedValue({ pluginScope: 'user' })
    mockKillZombieDaemons.mockResolvedValue([])
    mockIsAliasInRcFile.mockReturnValue(false)
    mockInstallAlias.mockReturnValue('installed')

    const { stdout, getOutput } = createStdout()
    const result = await runDoctor(projectDir, logger, stdout, {
      homeDir,
      fix: true,
    })

    const output = getOutput()
    expect(output).toContain('Fixing detected issues')
    // Should attempt fixes for detected problems
    expect(mockConfigureStatusline).toHaveBeenCalled()
    expect(mockInstallGitignoreSection).toHaveBeenCalled()
    expect(mockEnsurePluginInstalled).toHaveBeenCalled()
  })

  it('reports unfixable items requiring manual action', async () => {
    mockRunDoctorCheck.mockResolvedValue({
      ...unhealthyDoctorResult(),
      apiKeys: {
        OPENROUTER_API_KEY: {
          actual: 'missing',
          used: null,
          scopes: { project: 'missing' as const, user: 'missing' as const, env: 'missing' as const },
        },
      },
    })
    mockDetectPluginInstallation.mockResolvedValue('plugin')
    mockDetectPluginLiveness.mockResolvedValue('inactive')
    mockDetectGitignoreStatus.mockResolvedValue('installed')
    mockConfigureStatusline.mockResolvedValue('written')
    mockKillZombieDaemons.mockResolvedValue([])
    mockIsAliasInRcFile.mockReturnValue(true)

    const { stdout, getOutput } = createStdout()
    const result = await runDoctor(projectDir, logger, stdout, {
      homeDir,
      fix: true,
    })
    const output = getOutput()
    expect(output).toContain('Requires manual action')
    expect(result.exitCode).toBe(1)
  })

  it('suggests --fix when unhealthy without fix flag', async () => {
    mockRunDoctorCheck.mockResolvedValue(unhealthyDoctorResult())
    mockDetectPluginInstallation.mockResolvedValue('none')
    mockDetectGitignoreStatus.mockResolvedValue('missing')

    const { stdout, getOutput } = createStdout()
    await runDoctor(projectDir, logger, stdout, { homeDir })
    expect(getOutput()).toContain('sidekick doctor --fix')
  })

  // --------------------------------------------------------------------------
  // --fix mode (filtered with --only)
  // --------------------------------------------------------------------------

  it('runs filtered fix with --only + --fix', async () => {
    mockDetectGitignoreStatus.mockResolvedValue('missing')
    mockInstallGitignoreSection.mockResolvedValue({ status: 'installed' })
    mockKillZombieDaemons.mockResolvedValue([])

    const { stdout, getOutput } = createStdout()
    const result = await runDoctor(projectDir, logger, stdout, {
      homeDir,
      only: 'gitignore',
      fix: true,
    })

    const output = getOutput()
    expect(output).toContain('Fixing detected issues')
    expect(mockInstallGitignoreSection).toHaveBeenCalled()
    // Plugin fix should NOT have been called (not in --only filter)
    expect(mockEnsurePluginInstalled).not.toHaveBeenCalled()
  })

  // --------------------------------------------------------------------------
  // Fix: Zombie daemons
  // --------------------------------------------------------------------------

  it('kills zombie daemons in fix mode', async () => {
    mockRunDoctorCheck.mockResolvedValue(unhealthyDoctorResult())
    mockDetectPluginInstallation.mockResolvedValue('plugin')
    mockDetectGitignoreStatus.mockResolvedValue('installed')
    mockConfigureStatusline.mockResolvedValue('written')
    mockKillZombieDaemons.mockResolvedValue([
      { pid: 1234, killed: true },
      { pid: 5678, killed: false, error: 'EPERM' },
    ])
    mockIsAliasInRcFile.mockReturnValue(true)

    const { stdout, getOutput } = createStdout()
    await runDoctor(projectDir, logger, stdout, {
      homeDir,
      fix: true,
    })
    const output = getOutput()
    expect(output).toContain('Killed 1 zombie daemon')
    expect(output).toContain('Failed to kill PID 5678')
  })

  // --------------------------------------------------------------------------
  // Fix: Gitignore error path
  // --------------------------------------------------------------------------

  it('reports gitignore fix failure', async () => {
    mockDetectGitignoreStatus.mockResolvedValue('missing')
    mockInstallGitignoreSection.mockResolvedValue({ status: 'error', error: 'Permission denied' })
    mockKillZombieDaemons.mockResolvedValue([])

    const { stdout, getOutput } = createStdout()
    await runDoctor(projectDir, logger, stdout, {
      homeDir,
      only: 'gitignore',
      fix: true,
    })
    expect(getOutput()).toContain('Failed to update .sidekick/.gitignore')
    expect(getOutput()).toContain('Permission denied')
  })

  // --------------------------------------------------------------------------
  // Fix: Gitignore legacy path
  // --------------------------------------------------------------------------

  it('reports legacy gitignore status with migration hint', async () => {
    mockDetectGitignoreStatus.mockResolvedValue('legacy')
    mockKillZombieDaemons.mockResolvedValue([])

    const { stdout, getOutput } = createStdout()
    await runDoctor(projectDir, logger, stdout, {
      homeDir,
      only: 'gitignore',
    })

    expect(getOutput()).toContain('legacy section found in root .gitignore')
    expect(getOutput()).toContain('sidekick doctor --fix --only=gitignore')
  })

  it('migrates legacy gitignore on --fix: installs new format and removes root section', async () => {
    mockDetectGitignoreStatus.mockResolvedValue('legacy')
    mockInstallGitignoreSection.mockResolvedValue({ status: 'installed' })
    mockRemoveLegacyGitignoreSection.mockResolvedValue(true)
    mockKillZombieDaemons.mockResolvedValue([])

    const { stdout, getOutput } = createStdout()
    await runDoctor(projectDir, logger, stdout, {
      homeDir,
      only: 'gitignore',
      fix: true,
    })

    expect(mockInstallGitignoreSection).toHaveBeenCalled()
    expect(mockRemoveLegacyGitignoreSection).toHaveBeenCalled()
    expect(getOutput()).toContain('Migrated to .sidekick/.gitignore')
  })

  it('removes redundant legacy section when already installed on new format', async () => {
    mockDetectGitignoreStatus.mockResolvedValue('installed')
    mockDetectLegacyGitignoreSection.mockResolvedValue(true)
    mockRemoveLegacyGitignoreSection.mockResolvedValue(true)
    mockKillZombieDaemons.mockResolvedValue([])

    const { stdout, getOutput } = createStdout()
    await runDoctor(projectDir, logger, stdout, {
      homeDir,
      only: 'gitignore',
      fix: true,
    })

    expect(mockDetectLegacyGitignoreSection).toHaveBeenCalled()
    expect(mockRemoveLegacyGitignoreSection).toHaveBeenCalled()
    expect(getOutput()).toContain('Removed legacy section from root .gitignore')
  })

  it('does not call removeLegacyGitignoreSection when legacy install fails', async () => {
    mockDetectGitignoreStatus.mockResolvedValue('legacy')
    mockInstallGitignoreSection.mockResolvedValue({ status: 'error', error: 'Permission denied' })
    mockKillZombieDaemons.mockResolvedValue([])

    const { stdout, getOutput } = createStdout()
    await runDoctor(projectDir, logger, stdout, {
      homeDir,
      only: 'gitignore',
      fix: true,
    })

    expect(mockRemoveLegacyGitignoreSection).not.toHaveBeenCalled()
    expect(getOutput()).toContain('Failed to create .sidekick/.gitignore')
    expect(getOutput()).toContain('Permission denied')
  })

  // --------------------------------------------------------------------------
  // Fix: Plugin installation error path
  // --------------------------------------------------------------------------

  it('reports plugin installation exception', async () => {
    // Need plugin to be detected as 'none' for fix to trigger
    mockDetectPluginInstallation.mockResolvedValue('none')
    mockEnsurePluginInstalled.mockRejectedValue(new Error('Network error'))
    mockKillZombieDaemons.mockResolvedValue([])
    mockRunDoctorCheck.mockResolvedValue(unhealthyDoctorResult())
    mockDetectGitignoreStatus.mockResolvedValue('installed')
    mockConfigureStatusline.mockResolvedValue('written')
    mockIsAliasInRcFile.mockReturnValue(true)

    const { stdout, getOutput } = createStdout()
    await runDoctor(projectDir, logger, stdout, {
      homeDir,
      fix: true,
    })
    expect(getOutput()).toContain('Plugin installation failed')
    expect(getOutput()).toContain('Network error')
  })

  // --------------------------------------------------------------------------
  // Fix: Statusline dev-mode skip
  // --------------------------------------------------------------------------

  it('reports statusline dev-mode skip during fix', async () => {
    mockRunDoctorCheck.mockResolvedValue(unhealthyDoctorResult())
    mockDetectPluginInstallation.mockResolvedValue('plugin')
    mockDetectGitignoreStatus.mockResolvedValue('installed')
    mockConfigureStatusline.mockResolvedValue('dev-mode') // dev-mode managed
    mockKillZombieDaemons.mockResolvedValue([])
    mockIsAliasInRcFile.mockReturnValue(true)

    const { stdout, getOutput } = createStdout()
    await runDoctor(projectDir, logger, stdout, {
      homeDir,
      fix: true,
    })
    expect(getOutput()).toContain('dev-mode (skipped)')
  })

  // --------------------------------------------------------------------------
  // Fix idempotency
  // --------------------------------------------------------------------------

  it('reports no fixable issues when everything already healthy in filtered mode', async () => {
    mockKillZombieDaemons.mockResolvedValue([])
    const { stdout, getOutput } = createStdout()
    const result = await runDoctor(projectDir, logger, stdout, {
      homeDir,
      only: 'zombies',
      fix: true,
    })
    expect(getOutput()).toContain('No fixable issues found')
    expect(result.exitCode).toBe(0)
  })

  // --------------------------------------------------------------------------
  // Session insights (--only=session-summary)
  // --------------------------------------------------------------------------

  describe('session-summary check', () => {
    it('reports session insights as disabled when session-summary.enabled is false', async () => {
      mockConfigGet.mockReturnValue({ value: { enabled: false, settings: {} } })
      const { stdout, getOutput } = createStdout()
      await runDoctor(projectDir, logger, stdout, { homeDir, only: 'session-summary' })
      const output = getOutput()
      expect(output).toContain('Session insights: disabled (reminders-only)')
      expect(output).toMatch(/⚠/)
    })

    it('reports per-output insight state when enabled with snarky on and resume off', async () => {
      mockConfigGet.mockReturnValue({
        value: { enabled: true, settings: { snarkyMessages: true, resumeMessages: false } },
      })
      const { stdout, getOutput } = createStdout()
      await runDoctor(projectDir, logger, stdout, { homeDir, only: 'session-summary' })
      const output = getOutput()
      expect(output).toContain('Session insights: analysis ✓')
      expect(output).toContain('snarky ✓')
      expect(output).toContain('resume ✗')
      expect(output).toMatch(/✓/)
    })

    it('reports resume enabled when resumeMessages is true', async () => {
      mockConfigGet.mockReturnValue({
        value: { enabled: true, settings: { snarkyMessages: false, resumeMessages: true } },
      })
      const { stdout, getOutput } = createStdout()
      await runDoctor(projectDir, logger, stdout, { homeDir, only: 'session-summary' })
      const output = getOutput()
      expect(output).toContain('snarky ✗')
      expect(output).toContain('resume ✓')
    })
  })

  // --------------------------------------------------------------------------
  // Statusline suppression correlation (session-summary × the statusline gate)
  //
  // Deliberately NOT mocked at the probe. The whole defect being fixed is that
  // doctor reported `snarky ✓` from config while a gate it never consulted
  // silently skipped every snarky call — and the trap in fixing it is consulting
  // only ONE of the gate's two signals, which would fire a false warning at
  // every user whose statusline renders under a command the detector cannot
  // recognise. A stubbed probe could not tell those apart, so
  // these run the real ClaudeCodeStatuslineProbe against a temp project + temp
  // home and drive it by real files: settings files for one signal, an on-disk
  // heartbeat for the other.
  // --------------------------------------------------------------------------

  describe('statusline suppression warning', () => {
    let tmpProject: string
    let tmpHome: string
    let savedClaudeConfigDir: string | undefined

    beforeEach(async () => {
      tmpProject = await mkdtemp(join(tmpdir(), 'sk-doctor-gate-project-'))
      tmpHome = await mkdtemp(join(tmpdir(), 'sk-doctor-gate-home-'))

      // claudeConfigDir() honours CLAUDE_CONFIG_DIR ahead of the injected home,
      // so an ambient value would let the developer's REAL ~/.claude decide the
      // verdict and the fixture below would be inert.
      savedClaudeConfigDir = process.env.CLAUDE_CONFIG_DIR
      delete process.env.CLAUDE_CONFIG_DIR

      // All three settings files exist and none of them names a statusline.
      // Present-but-empty, not absent: that yields a DEFINITIVE 'none' rather
      // than an unreadable-file result, which the gate fails open on.
      await mkdir(join(tmpHome, '.claude'), { recursive: true })
      await mkdir(join(tmpProject, '.claude'), { recursive: true })
      await writeFile(join(tmpHome, '.claude', 'settings.json'), JSON.stringify({}))
      await writeFile(join(tmpProject, '.claude', 'settings.json'), JSON.stringify({}))
      await writeFile(join(tmpProject, '.claude', 'settings.local.json'), JSON.stringify({}))
    })

    afterEach(async () => {
      if (savedClaudeConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR
      else process.env.CLAUDE_CONFIG_DIR = savedClaudeConfigDir
      await rm(tmpProject, { recursive: true, force: true })
      await rm(tmpHome, { recursive: true, force: true })
    })

    /**
     * Write a render heartbeat into THIS project's state directory under the
     * temp home. The directory is created explicitly rather than assumed: the
     * per-project state root is pruned periodically, and a test that depended on
     * it already existing would pass or fail for reasons unrelated to the gate.
     */
    async function writeHeartbeat(at: Date): Promise<string> {
      const dir = join(projectStateDir(tmpProject, tmpHome), 'state')
      await mkdir(dir, { recursive: true })
      const file = join(dir, 'statusline-heartbeat.json')
      await writeFile(file, JSON.stringify({ lastRenderedAt: at.toISOString() }))
      return file
    }

    it('warns and names the suppressing setting when snarky is on and neither signal finds a statusline', async () => {
      mockConfigGet.mockReturnValue({
        value: { enabled: true, settings: { snarkyMessages: true, resumeMessages: false } },
      })

      const { stdout, getOutput } = createStdout()
      await runDoctor(tmpProject, logger, stdout, { homeDir: tmpHome, only: 'session-summary' })

      const output = getOutput()
      // The old, misleading line is still there — the warning must correct it.
      expect(output).toContain('snarky ✓')
      expect(output).toContain('SUPPRESSED')
      expect(output).toContain('snarky')
      // Names the setting responsible, by dot-path, not just "a setting".
      expect(output).toContain('features.session-summary.settings.gateMessagesOnStatusline')
      // Says what is NOT affected, so nobody reads this as "titles are broken".
      expect(output).toContain('analysis always runs')
    })

    it('stays silent when a fresh render heartbeat proves a statusline exists, with no statusline in any settings file', async () => {
      mockConfigGet.mockReturnValue({
        value: { enabled: true, settings: { snarkyMessages: true, resumeMessages: false } },
      })
      // The wrapper case: the statusline renders, but no settings file names
      // sidekick. Only the heartbeat can tell doctor that.
      await writeHeartbeat(new Date())

      const { stdout, getOutput } = createStdout()
      await runDoctor(tmpProject, logger, stdout, { homeDir: tmpHome, only: 'session-summary' })

      const output = getOutput()
      expect(output).toContain('snarky ✓')
      expect(output).not.toContain('SUPPRESSED')
      expect(output).not.toContain('gateMessagesOnStatusline')
    })

    it('warns when the only heartbeat is older than the 7-day capability window', async () => {
      mockConfigGet.mockReturnValue({
        value: { enabled: true, settings: { snarkyMessages: true, resumeMessages: false } },
      })
      await writeHeartbeat(new Date(Date.now() - 8 * 24 * 60 * 60 * 1000))

      const { stdout, getOutput } = createStdout()
      await runDoctor(tmpProject, logger, stdout, { homeDir: tmpHome, only: 'session-summary' })

      expect(getOutput()).toContain('SUPPRESSED')
    })

    it('stays silent when a settings file does configure a sidekick statusline', async () => {
      mockConfigGet.mockReturnValue({
        value: { enabled: true, settings: { snarkyMessages: true, resumeMessages: false } },
      })
      await writeFile(
        join(tmpProject, '.claude', 'settings.local.json'),
        JSON.stringify({ statusLine: { type: 'command', command: 'npx @scotthamilton77/sidekick statusline' } })
      )

      const { stdout, getOutput } = createStdout()
      await runDoctor(tmpProject, logger, stdout, { homeDir: tmpHome, only: 'session-summary' })

      expect(getOutput()).not.toContain('SUPPRESSED')
    })

    it('stays silent when the gate is explicitly disabled — nothing is being suppressed', async () => {
      mockConfigGet.mockReturnValue({
        value: {
          enabled: true,
          settings: { snarkyMessages: true, resumeMessages: true, gateMessagesOnStatusline: false },
        },
      })

      const { stdout, getOutput } = createStdout()
      await runDoctor(tmpProject, logger, stdout, { homeDir: tmpHome, only: 'session-summary' })

      expect(getOutput()).not.toContain('SUPPRESSED')
    })

    it('stays silent when both snarky and resume are off — there is nothing to suppress', async () => {
      mockConfigGet.mockReturnValue({
        value: { enabled: true, settings: { snarkyMessages: false, resumeMessages: false } },
      })

      const { stdout, getOutput } = createStdout()
      await runDoctor(tmpProject, logger, stdout, { homeDir: tmpHome, only: 'session-summary' })

      expect(getOutput()).not.toContain('SUPPRESSED')
    })

    it('names resume too when resume is the enabled one', async () => {
      mockConfigGet.mockReturnValue({
        value: { enabled: true, settings: { snarkyMessages: false, resumeMessages: true } },
      })

      const { stdout, getOutput } = createStdout()
      await runDoctor(tmpProject, logger, stdout, { homeDir: tmpHome, only: 'session-summary' })

      const output = getOutput()
      expect(output).toContain('SUPPRESSED')
      expect(output).toContain('resume message enabled')
    })

    it('resolves an unset toggle against the feature defaults, for the mark line and the warning alike', async () => {
      // Every other fixture in this block sets both toggles explicitly, which
      // leaves the `?? DEFAULT_SESSION_SUMMARY_CONFIG.*` fallbacks — the whole
      // reason doctor imports the feature's defaults instead of hardcoding its
      // own — never executed. Deleting the snarky fallback failed nothing.
      //
      // The expectations below are written against the defaults symbolically,
      // not against today's values, so this stays honest if a default flips.
      mockConfigGet.mockReturnValue({ value: { enabled: true, settings: {} } })

      const { stdout, getOutput } = createStdout()
      await runDoctor(tmpProject, logger, stdout, { homeDir: tmpHome, only: 'session-summary' })

      const output = getOutput()
      const mark = (b: boolean): string => (b ? '✓' : '✗')
      expect(output).toContain(`snarky ${mark(DEFAULT_SESSION_SUMMARY_CONFIG.snarkyMessages)}`)
      expect(output).toContain(`resume ${mark(DEFAULT_SESSION_SUMMARY_CONFIG.resumeMessages)}`)

      // The SAME resolution feeds the suppression correlation, so the warning
      // must name exactly the toggles that defaulted on — snarky only, today.
      expect(output).toContain('snarky message enabled but SUPPRESSED')
      expect(output).not.toContain('snarky and resume')
    })

    it('does not change the exit code — a missing statusline is a legitimate configuration', async () => {
      mockConfigGet.mockReturnValue({
        value: { enabled: true, settings: { snarkyMessages: true, resumeMessages: false } },
      })

      const { stdout, getOutput } = createStdout()
      const result = await runDoctor(tmpProject, logger, stdout, { homeDir: tmpHome, only: 'session-summary' })

      expect(getOutput()).toContain('SUPPRESSED')
      expect(result.exitCode).toBe(0)
    })
  })

  // --------------------------------------------------------------------------
  // Cross-scope statusline advisory
  // --------------------------------------------------------------------------

  describe('cross-scope statusline advisory', () => {
    it('emits multi-scope advisory when statusline present at multiple scopes', async () => {
      mockDetectStatuslineScopes.mockResolvedValue(['user', 'project'])
      const { stdout, getOutput } = createStdout()
      await runDoctor(projectDir, logger, stdout, { homeDir, only: 'statusline' })
      const output = getOutput()
      expect(output).toContain('Sidekick statusline present at multiple scopes')
      expect(output).toContain('user')
      expect(output).toContain('project')
    })

    it('does not emit multi-scope advisory when statusline is at only one scope', async () => {
      mockDetectStatuslineScopes.mockResolvedValue(['user'])
      const { stdout, getOutput } = createStdout()
      await runDoctor(projectDir, logger, stdout, { homeDir, only: 'statusline' })
      const output = getOutput()
      expect(output).not.toContain('Sidekick statusline present at multiple scopes')
    })

    it('does not emit multi-scope advisory when no statusline scopes found', async () => {
      mockDetectStatuslineScopes.mockResolvedValue([])
      const { stdout, getOutput } = createStdout()
      await runDoctor(projectDir, logger, stdout, { homeDir, only: 'statusline' })
      const output = getOutput()
      expect(output).not.toContain('Sidekick statusline present at multiple scopes')
    })
  })

  // --------------------------------------------------------------------------
  // Legacy state cleanup (--only=legacy-state)
  //
  // Unlike other checks, legacy-state cleanup is NOT mocked: it runs real
  // filesystem logic against a temp project so the safety gate (live legacy
  // daemon pid) and config-preservation behavior are exercised end-to-end.
  // --------------------------------------------------------------------------

  describe('legacy-state cleanup', () => {
    let tmpProject: string

    async function seedLegacy(): Promise<string> {
      const sk = join(tmpProject, '.sidekick')
      await mkdir(join(sk, 'sessions'), { recursive: true })
      await mkdir(join(sk, 'state'), { recursive: true })
      await mkdir(join(sk, 'logs'), { recursive: true })
      await writeFile(join(sk, 'core.yaml'), 'logging: {}\n') // config — must survive
      await writeFile(join(sk, 'setup-status.json'), '{}')
      return sk
    }

    beforeEach(async () => {
      tmpProject = await mkdtemp(join(tmpdir(), 'sk-doctor-legacy-'))
      mockKillZombieDaemons.mockResolvedValue([])
    })
    afterEach(async () => {
      await rm(tmpProject, { recursive: true, force: true })
    })

    it('removes legacy state but preserves config on --fix --only=legacy-state', async () => {
      const sk = await seedLegacy()
      const { stdout, getOutput } = createStdout()
      await runDoctor(tmpProject, logger, stdout, {
        homeDir,
        only: 'legacy-state',
        fix: true,
      })

      const output = getOutput()
      expect(output).toContain('Removed')
      const left = await readdir(sk)
      expect(left).toContain('core.yaml') // config preserved
      expect(left).not.toContain('sessions')
      expect(left).not.toContain('state')
      expect(left).not.toContain('setup-status.json')
    })

    it('refuses removal and removes nothing when a legacy daemon is alive', async () => {
      const sk = await seedLegacy()
      await writeFile(join(sk, 'sidekickd.pid'), String(process.pid)) // this process IS alive

      const { stdout, getOutput } = createStdout()
      await runDoctor(tmpProject, logger, stdout, {
        homeDir,
        only: 'legacy-state',
        fix: true,
      })

      const output = getOutput()
      expect(output).toContain('Skipped')
      expect(output).toMatch(/daemon/i)
      const left = await readdir(sk)
      expect(left).toContain('sessions') // nothing deleted
      expect(left).toContain('state')
    })
  })

  describe('legacy-config check', () => {
    let tmpProject: string
    let tmpHome: string

    beforeEach(async () => {
      tmpProject = await mkdtemp(join(tmpdir(), 'sk-doctor-legacy-config-'))
      tmpHome = await mkdtemp(join(tmpdir(), 'sk-doctor-legacy-home-'))
      await mkdir(join(tmpProject, '.sidekick'), { recursive: true })
      await mkdir(join(tmpHome, '.sidekick'), { recursive: true })
      mockKillZombieDaemons.mockResolvedValue([])
    })
    afterEach(async () => {
      await rm(tmpProject, { recursive: true, force: true })
      await rm(tmpHome, { recursive: true, force: true })
    })

    it('reports clean when only current filenames are present', async () => {
      await writeFile(join(tmpProject, '.sidekick', 'core.yaml'), 'development:\n  enabled: true\n')
      await writeFile(join(tmpProject, '.sidekick', 'core.local.yaml'), 'development:\n  enabled: true\n')

      const { stdout, getOutput } = createStdout()
      await runDoctor(tmpProject, logger, stdout, { homeDir: tmpHome, only: 'legacy-config' })

      expect(getOutput()).toContain('✓ Legacy Config Files: none')
    })

    it('names the replacement file and says the legacy file is ignored entirely', async () => {
      await writeFile(join(tmpProject, '.sidekick', 'config.local.yaml'), 'development:\n  enabled: true\n')

      const { stdout, getOutput } = createStdout()
      await runDoctor(tmpProject, logger, stdout, { homeDir: tmpHome, only: 'legacy-config' })

      const output = getOutput()
      expect(output).toContain('⚠ Legacy Config Files:')
      expect(output).toContain(join(tmpProject, '.sidekick', 'config.local.yaml'))
      expect(output).toContain('IGNORED')
      expect(output).toContain('no effect')
      expect(output).toContain('core.local.yaml')
      expect(output).toContain('project scope')
    })

    it('detects legacy filenames in user scope as well as project scope', async () => {
      await writeFile(join(tmpHome, '.sidekick', 'config.yaml'), 'development:\n  enabled: true\n')
      await writeFile(join(tmpProject, '.sidekick', 'config.local.yaml'), 'development:\n  enabled: true\n')

      const { stdout, getOutput } = createStdout()
      await runDoctor(tmpProject, logger, stdout, { homeDir: tmpHome, only: 'legacy-config' })

      const output = getOutput()
      expect(output).toContain('2 files present but NOT read')
      expect(output).toContain(`user scope: Legacy config file "${join(tmpHome, '.sidekick', 'config.yaml')}"`)
      expect(output).toContain(
        `project scope: Legacy config file "${join(tmpProject, '.sidekick', 'config.local.yaml')}"`
      )
      expect(output).toContain('core.yaml')
    })

    it('counts against overall health and exits non-zero', async () => {
      await writeFile(join(tmpProject, '.sidekick', 'config.local.yaml'), 'development:\n  enabled: true\n')

      const { stdout, getOutput } = createStdout()
      const result = await runDoctor(tmpProject, logger, stdout, { homeDir: tmpHome })

      expect(getOutput()).toContain('⚠ Overall: needs attention')
      expect(result.exitCode).toBe(1)
    })

    it('reports as manual action under --fix and never renames the file', async () => {
      const legacyPath = join(tmpProject, '.sidekick', 'config.local.yaml')
      await writeFile(legacyPath, 'development:\n  enabled: true\n')

      const { stdout, getOutput } = createStdout()
      const result = await runDoctor(tmpProject, logger, stdout, {
        homeDir: tmpHome,
        only: 'legacy-config',
        fix: true,
      })

      const output = getOutput()
      expect(output).toContain('Requires manual action')
      expect(output).toContain(legacyPath)
      expect(output).toContain('Rename it to "core.local.yaml"')
      expect(result.exitCode).toBe(1)

      // The file must still be there under its old name — doctor reports, never renames.
      expect(await readdir(join(tmpProject, '.sidekick'))).toEqual(['config.local.yaml'])
    })
  })

  // --------------------------------------------------------------------------
  // Hidden projects
  // --------------------------------------------------------------------------

  /**
   * `isProjectHidden` is the REAL implementation here (the `@sidekick/core` mock
   * spreads `...actual`), driven by a real hidden-projects.yaml under a temp
   * home. `projectDir` does not exist on disk, so canonicalisation falls back to
   * the lexical form and matches exactly — no git subprocess, no fixture repo.
   */
  describe('hidden project', () => {
    let hiddenHome: string

    async function hideTheProject(): Promise<void> {
      await mkdir(join(hiddenHome, '.sidekick'), { recursive: true })
      await writeFile(join(hiddenHome, '.sidekick', 'hidden-projects.yaml'), `hidden:\n  - "${projectDir}"\n`)
    }

    beforeEach(async () => {
      hiddenHome = await mkdtemp(join(tmpdir(), 'sk-doctor-hidden-home-'))
    })

    afterEach(async () => {
      await rm(hiddenHome, { recursive: true, force: true })
    })

    // ---- F10: the liveness probe spends real money ----

    it('does NOT spawn the billed liveness probe', async () => {
      await hideTheProject()

      const { stdout, getOutput } = createStdout()
      await runDoctor(projectDir, logger, stdout, { homeDir: hiddenHome })

      // The spy, not the text: asserting on output alone passes against a
      // version that still spawns `claude -p` and then prints "skipped".
      expect(mockDetectPluginLiveness).not.toHaveBeenCalled()
      expect(getOutput()).toContain('Plugin Liveness: not probed')
    })

    it('DOES spawn it in a project that is not hidden', async () => {
      const { stdout } = createStdout()
      await runDoctor(projectDir, logger, stdout, { homeDir: hiddenHome })

      expect(mockDetectPluginLiveness).toHaveBeenCalled()
    })

    // ---- F9(a): --fix must not be silently dropped ----

    it('--fix runs global fixes and names the project-writing ones it skipped', async () => {
      await hideTheProject()
      mockRunDoctorCheck.mockResolvedValue(unhealthyDoctorResult())
      mockDetectGitignoreStatus.mockResolvedValue('missing')
      mockFindZombieDaemons.mockResolvedValue([{ pid: 4242, command: 'sidekickd' }])
      mockKillZombieDaemons.mockResolvedValue([{ projectDir, pid: 4242, killed: true }])

      const { stdout, getOutput } = createStdout()
      const result = await runDoctor(projectDir, logger, stdout, { homeDir: hiddenHome, fix: true })
      const output = getOutput()

      // A global fix ran...
      expect(mockKillZombieDaemons).toHaveBeenCalled()
      expect(output).toContain('Killed 1 zombie daemon')

      // ...and the project-writing one was skipped, by name.
      expect(mockInstallGitignoreSection).not.toHaveBeenCalled()
      expect(output).toContain('Skipping: Gitignore')

      // Hidden is a chosen state, not a failure.
      expect(result.exitCode).toBe(0)
    })

    it('--fix in a NOT-hidden project still writes the gitignore', async () => {
      mockRunDoctorCheck.mockResolvedValue(unhealthyDoctorResult())
      mockDetectGitignoreStatus.mockResolvedValue('missing')
      mockInstallGitignoreSection.mockResolvedValue({ status: 'created' })

      const { stdout } = createStdout()
      await runDoctor(projectDir, logger, stdout, { homeDir: hiddenHome, fix: true })

      expect(mockInstallGitignoreSection).toHaveBeenCalled()
    })

    // ---- Read-only diagnostics are never suppressed ----

    it('still runs and still exits 0', async () => {
      await hideTheProject()

      const { stdout, getOutput } = createStdout()
      const result = await runDoctor(projectDir, logger, stdout, { homeDir: hiddenHome })
      const output = getOutput()

      expect(output).toContain('THIS PROJECT IS HIDDEN')
      expect(output).toContain('~/.sidekick/hidden-projects.yaml')
      expect(output).toContain('Gitignore:')
      expect(output).toContain('Zombie Daemons:')
      expect(result.exitCode).toBe(0)
    })
  })
})
