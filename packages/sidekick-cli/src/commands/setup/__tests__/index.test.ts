/**
 * Tests for setup/index.ts — interactive wizard.
 *
 * Tests the wizard's statusline yes/no flow with insight toggles.
 * Uses scripted stdin to drive the interactive prompts.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest'
import { PassThrough } from 'node:stream'
import { createFakeLogger } from '@sidekick/testing-fixtures'
import type { MockedLogger } from '@sidekick/testing-fixtures'

// ============================================================================
// Hoisted mocks
// ============================================================================

const {
  mockEnsurePluginInstalled,
  mockDetectShell,
  mockInstallAlias,
  mockConfigureStatusline,
  mockRemoveStatusline,
  mockDetectStatuslineScopes,
  mockWriteApiKeyToEnv,
  mockWritePersonaConfig,
  mockGetUserStatus,
  mockWriteUserStatus,
  mockGetProjectStatus,
  mockWriteProjectStatus,
  mockDetectAllApiKeys,
  mockGetDevMode,
  mockConfigSet,
  mockDetectGitignoreStatus,
  mockInstallGitignoreSection,
  mockIsAliasInRcFile,
  mockRunDoctor,
  mockHasScriptingFlags,
  mockRunScripted,
  mockBuildUserApiKeyStatus,
  mockBuildProjectApiKeyStatus,
} = vi.hoisted(() => ({
  mockEnsurePluginInstalled: vi.fn(),
  mockDetectShell: vi.fn(),
  mockInstallAlias: vi.fn(),
  mockConfigureStatusline: vi.fn(),
  mockRemoveStatusline: vi.fn(),
  mockDetectStatuslineScopes: vi.fn(),
  mockWriteApiKeyToEnv: vi.fn(),
  mockWritePersonaConfig: vi.fn(),
  mockGetUserStatus: vi.fn(),
  mockWriteUserStatus: vi.fn(),
  mockGetProjectStatus: vi.fn(),
  mockWriteProjectStatus: vi.fn(),
  mockDetectAllApiKeys: vi.fn(),
  mockGetDevMode: vi.fn(),
  mockConfigSet: vi.fn(),
  mockDetectGitignoreStatus: vi.fn(),
  mockInstallGitignoreSection: vi.fn(),
  mockIsAliasInRcFile: vi.fn(),
  mockRunDoctor: vi.fn(),
  mockHasScriptingFlags: vi.fn(),
  mockRunScripted: vi.fn(),
  mockBuildUserApiKeyStatus: vi.fn(),
  mockBuildProjectApiKeyStatus: vi.fn(),
}))

// ============================================================================
// Module mocks
// ============================================================================

vi.mock('@sidekick/core', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@sidekick/core')>()
  const MockSetupStatusService = vi.fn().mockImplementation(function () {
    return {
      getUserStatus: mockGetUserStatus,
      writeUserStatus: mockWriteUserStatus,
      getProjectStatus: mockGetProjectStatus,
      writeProjectStatus: mockWriteProjectStatus,
      detectAllApiKeys: mockDetectAllApiKeys,
      getDevMode: mockGetDevMode,
      buildUserApiKeyStatus: mockBuildUserApiKeyStatus,
      buildProjectApiKeyStatus: mockBuildProjectApiKeyStatus,
    }
  })
  const mock = MockSetupStatusService as any
  mock.userApiKeyStatusFromHealth = actual.SetupStatusService.userApiKeyStatusFromHealth
  mock.projectApiKeyStatusFromHealth = actual.SetupStatusService.projectApiKeyStatusFromHealth
  return {
    ...actual,
    SetupStatusService: MockSetupStatusService,
    detectGitignoreStatus: mockDetectGitignoreStatus,
    installGitignoreSection: mockInstallGitignoreSection,
    configSet: mockConfigSet,
  }
})

vi.mock('../plugin-installer.js', () => ({
  ensurePluginInstalled: mockEnsurePluginInstalled,
  getValidPluginScopes: vi.fn().mockReturnValue(['user', 'project', 'local']),
}))

vi.mock('../shell-alias.js', () => ({
  detectShell: mockDetectShell,
  installAlias: mockInstallAlias,
  isAliasInRcFile: mockIsAliasInRcFile,
}))

vi.mock('../user-profile-setup.js', () => ({
  runUserProfileStep: vi.fn().mockResolvedValue({ configured: false }),
}))

vi.mock('../helpers.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../helpers.js')>()
  return {
    ...actual,
    configureStatusline: mockConfigureStatusline,
    removeStatusline: mockRemoveStatusline,
    detectStatuslineScopes: mockDetectStatuslineScopes,
    writeApiKeyToEnv: mockWriteApiKeyToEnv,
    writePersonaConfig: mockWritePersonaConfig,
  }
})

vi.mock('../doctor.js', () => ({
  runDoctor: mockRunDoctor,
}))

vi.mock('../scripted.js', () => ({
  hasScriptingFlags: mockHasScriptingFlags,
  runScripted: mockRunScripted,
}))

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  return {
    ...actual,
    mkdir: vi.fn().mockResolvedValue(undefined),
    writeFile: vi.fn().mockResolvedValue(undefined),
  }
})

import { handleSetupCommand } from '../index.js'

// ============================================================================
// Test Helpers
// ============================================================================

function createStdout(): { stdout: NodeJS.WritableStream; getOutput: () => string } {
  const chunks: Buffer[] = []
  const stdout = new PassThrough()
  stdout.on('data', (chunk: Buffer) => chunks.push(chunk))
  return { stdout, getOutput: () => Buffer.concat(chunks).toString() }
}

/**
 * Create a PassThrough that emits the given lines as stdin input.
 * Each string becomes one line. After all lines are written, stdin ends.
 */
function createStdin(lines: string[]): NodeJS.ReadableStream {
  const stdin = new PassThrough()
  for (const line of lines) {
    stdin.write(line + '\n')
  }
  stdin.end()
  return stdin
}

const projectDir = '/test/project'
const homeDir = '/test/home'

// ============================================================================
// Wizard — Statusline Tests
// ============================================================================

describe('wizard statusline flow', () => {
  let logger: MockedLogger

  beforeEach(() => {
    logger = createFakeLogger()

    // Clear all hoisted mocks
    mockEnsurePluginInstalled.mockClear()
    mockDetectShell.mockClear()
    mockInstallAlias.mockClear()
    mockConfigureStatusline.mockClear()
    mockRemoveStatusline.mockClear()
    mockDetectStatuslineScopes.mockClear()
    mockWriteApiKeyToEnv.mockClear()
    mockWritePersonaConfig.mockClear()
    mockGetUserStatus.mockClear()
    mockWriteUserStatus.mockClear()
    mockGetProjectStatus.mockClear()
    mockWriteProjectStatus.mockClear()
    mockDetectAllApiKeys.mockClear()
    mockGetDevMode.mockClear()
    mockConfigSet.mockClear()
    mockDetectGitignoreStatus.mockClear()
    mockInstallGitignoreSection.mockClear()
    mockIsAliasInRcFile.mockClear()
    mockHasScriptingFlags.mockClear()
    mockRunScripted.mockClear()
    mockBuildUserApiKeyStatus.mockClear()
    mockBuildProjectApiKeyStatus.mockClear()

    // Defaults
    mockHasScriptingFlags.mockReturnValue(false)
    mockGetDevMode.mockResolvedValue(false)
    mockEnsurePluginInstalled.mockResolvedValue({ pluginScope: 'user', pluginAction: 'installed' })
    mockConfigureStatusline.mockResolvedValue('written')
    mockRemoveStatusline.mockResolvedValue('removed')
    mockDetectStatuslineScopes.mockResolvedValue([])
    mockDetectGitignoreStatus.mockResolvedValue('installed')
    mockInstallGitignoreSection.mockResolvedValue({ status: 'installed' })
    mockGetProjectStatus.mockResolvedValue(null)
    mockWriteProjectStatus.mockResolvedValue(undefined)
    mockWriteUserStatus.mockResolvedValue(undefined)
    mockGetUserStatus.mockResolvedValue(null)
    mockDetectAllApiKeys.mockResolvedValue({
      project: { found: false, status: 'missing' },
      user: { found: false, status: 'missing' },
      env: { found: false, status: 'missing' },
    })
    mockBuildUserApiKeyStatus.mockReturnValue('missing')
    mockBuildProjectApiKeyStatus.mockReturnValue({ status: 'missing' })
    mockDetectShell.mockReturnValue({ name: 'zsh', rcFile: '.zshrc' })
    mockIsAliasInRcFile.mockReturnValue(false)
    mockInstallAlias.mockReturnValue('installed')
    mockConfigSet.mockReturnValue({ domain: 'features', path: [], value: false, filePath: '/tmp/features.yaml' })
  })

  // --------------------------------------------------------------------------
  // Statusline "no" path
  // --------------------------------------------------------------------------

  it('says "no" to statusline → prints insights-disabled message, calls configSet to disable both features', async () => {
    // Stdin sequence for the wizard:
    // 1. "Enable Sidekick statusline? [Y/n]" → "n"
    // 2. gitignore already installed (skipped)
    // 3. "Configure API key now?" → "n"
    // 4. "Enable persona features?" → "n"
    // 5. "Auto-configure?" → "1" (auto)
    // 6. "Add shell alias?" → "2" (no)
    const stdin = createStdin(['n', 'n', 'n', '1', '2'])
    const { stdout, getOutput } = createStdout()

    await handleSetupCommand(projectDir, logger, stdout, {
      homeDir,
      stdin,
    })

    const output = getOutput()
    expect(output).toContain('Insights only render in the statusline')
    expect(mockConfigSet).toHaveBeenCalledWith(
      'features.statusline.enabled',
      'false',
      expect.objectContaining({ scope: 'user' })
    )
    expect(mockConfigSet).toHaveBeenCalledWith(
      'features.session-summary.enabled',
      'false',
      expect.objectContaining({ scope: 'user' })
    )
  })

  it('says "no" to statusline with project-scope detected → disables features at project AND user scope', async () => {
    // Sidekick statusline was configured at project scope. Config precedence is
    // local > project > user, so disabling only at user scope leaves the project
    // override in place and insights keep burning tokens. The disable must be
    // written at every detected scope plus user as a baseline.
    mockDetectStatuslineScopes.mockResolvedValue(['project'])

    const stdin = createStdin(['n', 'n', 'n', '1', '2'])
    const { stdout } = createStdout()

    await handleSetupCommand(projectDir, logger, stdout, {
      homeDir,
      stdin,
    })

    // statusline disabled at both project and user scope
    expect(mockConfigSet).toHaveBeenCalledWith(
      'features.statusline.enabled',
      'false',
      expect.objectContaining({ scope: 'project' })
    )
    expect(mockConfigSet).toHaveBeenCalledWith(
      'features.statusline.enabled',
      'false',
      expect.objectContaining({ scope: 'user' })
    )
    // session-summary disabled at both project and user scope
    expect(mockConfigSet).toHaveBeenCalledWith(
      'features.session-summary.enabled',
      'false',
      expect.objectContaining({ scope: 'project' })
    )
    expect(mockConfigSet).toHaveBeenCalledWith(
      'features.session-summary.enabled',
      'false',
      expect.objectContaining({ scope: 'user' })
    )
  })

  it('says "no" to statusline → writeStatusFiles records statusline: none in setup status', async () => {
    // When the user declines the statusline, the persisted setup status must
    // record statusline: 'none' — not the default/selected scope — so downstream
    // health checks do not think statusline is configured.
    const stdin = createStdin(['n', 'n', 'n', '1', '2'])
    const { stdout } = createStdout()

    await handleSetupCommand(projectDir, logger, stdout, {
      homeDir,
      stdin,
    })

    expect(mockWriteUserStatus).toHaveBeenCalledWith(expect.objectContaining({ statusline: 'none' }))
    expect(mockWriteProjectStatus).toHaveBeenCalledWith(expect.objectContaining({ statusline: 'none' }))
  })

  it('says "no" to statusline → calls detectStatuslineScopes and attempts removal of found scopes', async () => {
    mockDetectStatuslineScopes.mockResolvedValue(['user'])
    mockRemoveStatusline.mockResolvedValue('removed')

    const stdin = createStdin(['n', 'n', 'n', '1', '2'])
    const { stdout, getOutput } = createStdout()

    await handleSetupCommand(projectDir, logger, stdout, {
      homeDir,
      stdin,
    })

    expect(mockDetectStatuslineScopes).toHaveBeenCalled()
    expect(mockRemoveStatusline).toHaveBeenCalled()
    const output = getOutput()
    expect(output).toContain('removed')
  })

  it('says "yes" to statusline then selects user scope → configureStatusline called', async () => {
    // Stdin sequence:
    // 1. "Enable Sidekick statusline? [Y/n]" → "" (default yes)
    // 2. "Where should sidekick configure your statusline?" → "1" (user)
    // 3. "Enable session analysis?" → "" (default yes)
    // 4. "Enable snarky comments?" → "" (default yes)
    // 5. "Enable resume messages?" → "" (default no)
    // 6. gitignore already installed (skipped)
    // 7. API key step → "n"
    // 8. Personas → "n"
    // 9. Auto-config → "1"
    // 10. Shell alias → "2"
    const stdin = createStdin(['', '1', '', '', '', 'n', 'n', '1', '2'])
    const { stdout } = createStdout()

    await handleSetupCommand(projectDir, logger, stdout, {
      homeDir,
      stdin,
    })

    expect(mockConfigureStatusline).toHaveBeenCalled()
  })

  it('says "yes" to statusline then enables all insights via configSet', async () => {
    // "yes" to statusline, scope=1 (user)
    // session-analysis: "y"
    // snarky: "y"
    // resume: "n"
    const stdin = createStdin(['', '1', 'y', 'y', 'n', 'n', 'n', '1', '2'])
    const { stdout } = createStdout()

    await handleSetupCommand(projectDir, logger, stdout, {
      homeDir,
      stdin,
    })

    expect(mockConfigSet).toHaveBeenCalledWith('features.session-summary.enabled', 'true', expect.any(Object))
    expect(mockConfigSet).toHaveBeenCalledWith(
      'features.session-summary.settings.snarkyMessages',
      'true',
      expect.any(Object)
    )
    expect(mockConfigSet).toHaveBeenCalledWith(
      'features.session-summary.settings.resumeMessages',
      'false',
      expect.any(Object)
    )
  })

  it('says "yes" to statusline then disables insights via configSet', async () => {
    // "yes" to statusline, scope=1 (user)
    // session-analysis: "n"
    // snarky: "n"
    // resume: "" (default no)
    const stdin = createStdin(['', '1', 'n', 'n', '', 'n', 'n', '1', '2'])
    const { stdout } = createStdout()

    await handleSetupCommand(projectDir, logger, stdout, {
      homeDir,
      stdin,
    })

    expect(mockConfigSet).toHaveBeenCalledWith('features.session-summary.enabled', 'false', expect.any(Object))
    expect(mockConfigSet).toHaveBeenCalledWith(
      'features.session-summary.settings.snarkyMessages',
      'false',
      expect.any(Object)
    )
    expect(mockConfigSet).toHaveBeenCalledWith(
      'features.session-summary.settings.resumeMessages',
      'false',
      expect.any(Object)
    )
  })

  it('says "yes" to statusline with foreign entry → warns about non-Sidekick statusline', async () => {
    mockConfigureStatusline.mockResolvedValue('foreign')

    // "yes" to statusline, scope=1 (user)
    // session-analysis: "" (yes)
    // snarky: "" (yes)
    // resume: "" (no)
    const stdin = createStdin(['', '1', '', '', '', 'n', 'n', '1', '2'])
    const { stdout, getOutput } = createStdout()

    await handleSetupCommand(projectDir, logger, stdout, {
      homeDir,
      stdin,
    })

    const output = getOutput()
    expect(output).toContain('non-Sidekick statusline')
  })
})
