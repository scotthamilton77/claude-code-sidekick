/**
 * Doctor migration check — deprecated google/gemini-2.0-flash-lite-001 in user
 * llm.yaml overrides.
 *
 * Per AC #6 of bead sidekick-eo4z: doctor must WARN when a user-overridden
 * llm.yaml (user or project scope) references the deprecated model that
 * Google sunsets in June 2026.
 *
 * Tests use real fs (tmpdir) for the llm.yaml fixture and mock the heavyweight
 * doctor dependencies (matching the pattern in doctor.test.ts) so runDoctor
 * completes synchronously and we can assert on its stdout output.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import * as fs from 'node:fs/promises'
import * as path from 'node:path'
import * as os from 'node:os'
import { PassThrough } from 'node:stream'
import type { Logger } from '@sidekick/types'
import { createFakeLogger, type MockedLogger } from '@sidekick/testing-fixtures'

// ============================================================================
// Hoisted mocks — mirror the structure used by doctor.test.ts so runDoctor
// terminates without making real network/fs calls beyond the llm.yaml read
// that the new check needs to perform.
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
}))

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
    detectLegacyGitignoreSection: mockDetectLegacyGitignoreSection,
    removeLegacyGitignoreSection: mockRemoveLegacyGitignoreSection,
    findZombieDaemons: mockFindZombieDaemons,
    killZombieDaemons: mockKillZombieDaemons,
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
  }
})

import { runDoctor } from '../doctor.js'

// ============================================================================
// Test helpers
// ============================================================================

const DEPRECATED_MODEL = 'google/gemini-2.0-flash-lite-001'
const EXPECTED_WARNING =
  "Your llm.yaml references google/gemini-2.0-flash-lite-001, which Google deprecates in June 2026. Sidekick's default has moved to google/gemini-2.5-flash-lite. Update your override or accept the new default."

function createStdout(): { stdout: NodeJS.WritableStream; getOutput: () => string } {
  const chunks: Buffer[] = []
  const stdout = new PassThrough()
  stdout.on('data', (chunk: Buffer) => chunks.push(chunk))
  return { stdout, getOutput: () => Buffer.concat(chunks).toString() }
}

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

/**
 * Write a single-profile llm.yaml fixture under the given scope directory.
 * `section` selects either the `profiles:` or `fallbackProfiles:` map.
 */
async function writeLlmYaml(scopeDir: string, section: 'profiles' | 'fallbackProfiles', model: string): Promise<void> {
  const profileName = section === 'profiles' ? 'fast-lite' : 'fast-lite-fallback'
  const yaml = [
    `${section}:`,
    `  ${profileName}:`,
    '    provider: openrouter',
    `    model: ${model}`,
    '    temperature: 0.2',
    '    maxTokens: 2048',
    '    timeout: 30',
    '    timeoutMaxRetries: 2',
    '',
  ].join('\n')
  await fs.writeFile(path.join(scopeDir, '.sidekick', 'llm.yaml'), yaml)
}

// ============================================================================
// Tests
// ============================================================================

describe('runDoctor — deprecated gemini-2.0-flash-lite-001 migration check', () => {
  let logger: MockedLogger
  let tempDir: string
  let projectDir: string
  let homeDir: string

  beforeEach(async () => {
    logger = createFakeLogger()

    // Reset mocks (vi.fn() inside hoisted blocks needs explicit clearing)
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

    // Default healthy state (so the rest of doctor doesn't add noise)
    mockRunDoctorCheck.mockResolvedValue(healthyDoctorResult())
    mockDetectPluginInstallation.mockResolvedValue('plugin')
    mockDetectPluginLiveness.mockResolvedValue('active')
    mockDetectGitignoreStatus.mockResolvedValue('installed')
    mockFindZombieDaemons.mockResolvedValue([])
    mockGetUserStatus.mockResolvedValue(null)
    mockDetectShell.mockReturnValue({ name: 'zsh', rcFile: '.zshrc' })
    mockIsAliasInRcFile.mockReturnValue(true)

    // Real fs scratch dirs for llm.yaml fixtures
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'doctor-llm-migration-'))
    projectDir = path.join(tempDir, 'project')
    homeDir = path.join(tempDir, 'home')
    await fs.mkdir(path.join(projectDir, '.sidekick'), { recursive: true })
    await fs.mkdir(path.join(homeDir, '.sidekick'), { recursive: true })
  })

  afterEach(async () => {
    await fs.rm(tempDir, { recursive: true, force: true })
  })

  it('WARNs when user llm.yaml references deprecated google/gemini-2.0-flash-lite-001', async () => {
    await writeLlmYaml(homeDir, 'profiles', DEPRECATED_MODEL)

    const { stdout, getOutput } = createStdout()
    await runDoctor(projectDir, logger, stdout, { homeDir })

    const output = getOutput()
    expect(output).toContain(EXPECTED_WARNING)
  })

  it('does NOT warn when llm.yaml has no reference to the deprecated model', async () => {
    await writeLlmYaml(homeDir, 'profiles', 'google/gemini-2.5-flash-lite')

    const { stdout, getOutput } = createStdout()
    await runDoctor(projectDir, logger, stdout, { homeDir })

    const output = getOutput()
    expect(output).not.toContain(DEPRECATED_MODEL)
    expect(output).not.toContain('deprecates in June 2026')
    expect(output).toContain('✓ LLM Config: no deprecated models referenced')
  })

  it('WARNs when project-scope llm.yaml references the deprecated model under fallbackProfiles', async () => {
    await writeLlmYaml(projectDir, 'fallbackProfiles', DEPRECATED_MODEL)

    const { stdout, getOutput } = createStdout()
    await runDoctor(projectDir, logger, stdout, { homeDir })

    const output = getOutput()
    expect(output).toContain(EXPECTED_WARNING)
  })

  it('does NOT print the success line when an llm.yaml fails to parse (avoids misleading ✓)', async () => {
    // Write a syntactically invalid YAML that tryReadYaml will throw on.
    await fs.writeFile(
      path.join(homeDir, '.sidekick', 'llm.yaml'),
      'profiles:\n  fast-lite:\n    model: [unterminated\n'
    )

    const { stdout, getOutput } = createStdout()
    await runDoctor(projectDir, logger, stdout, { homeDir })

    const output = getOutput()
    // The misleading success line must not appear when we couldn't actually
    // verify the file's contents.
    expect(output).not.toContain('✓ LLM Config: no deprecated models referenced')
    // Operator should see an unknown / parse-failure WARN line instead.
    expect(output).toMatch(/LLM Config.*could not be parsed|⚠ LLM Config/i)
  })
})
