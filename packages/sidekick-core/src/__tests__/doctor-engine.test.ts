import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import * as fs from 'node:fs/promises'
import * as path from 'node:path'
import * as os from 'node:os'
import type { UserSetupStatus, ProjectSetupStatus } from '@sidekick/types'
import { runDoctorCheck, type StatusFileIO } from '../doctor-engine.js'
import { SetupStatusService, USER_STATUS_FILENAME, PROJECT_STATUS_FILENAME } from '../setup-status-service.js'

describe('doctor-engine', () => {
  let tempDir: string
  let projectDir: string
  let homeDir: string
  let savedOpenRouterKey: string | undefined
  let savedOpenAIKey: string | undefined
  let savedClaudeConfigDir: string | undefined

  beforeEach(async () => {
    savedOpenRouterKey = process.env.OPENROUTER_API_KEY
    savedOpenAIKey = process.env.OPENAI_API_KEY
    delete process.env.OPENROUTER_API_KEY
    delete process.env.OPENAI_API_KEY
    // Neutralize any ambient CLAUDE_CONFIG_DIR so user-scope statusline detection
    // resolves under the injected homeDir rather than the developer's real config.
    savedClaudeConfigDir = process.env.CLAUDE_CONFIG_DIR
    delete process.env.CLAUDE_CONFIG_DIR

    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'doctor-engine-test-'))
    projectDir = path.join(tempDir, 'project')
    homeDir = path.join(tempDir, 'home')
    await fs.mkdir(projectDir, { recursive: true })
    await fs.mkdir(homeDir, { recursive: true })
  })

  afterEach(async () => {
    if (savedOpenRouterKey !== undefined) process.env.OPENROUTER_API_KEY = savedOpenRouterKey
    else delete process.env.OPENROUTER_API_KEY
    if (savedOpenAIKey !== undefined) process.env.OPENAI_API_KEY = savedOpenAIKey
    else delete process.env.OPENAI_API_KEY
    if (savedClaudeConfigDir !== undefined) process.env.CLAUDE_CONFIG_DIR = savedClaudeConfigDir
    else delete process.env.CLAUDE_CONFIG_DIR
    await fs.rm(tempDir, { recursive: true, force: true })
  })

  // Helpers to write raw files — the StatusFileIO implementation reads/writes these
  const writeEnvFile = async (scope: 'user' | 'project', content: string): Promise<void> => {
    const envPath =
      scope === 'user' ? path.join(homeDir, '.sidekick', '.env') : path.join(projectDir, '.sidekick', '.env')
    await fs.mkdir(path.dirname(envPath), { recursive: true })
    await fs.writeFile(envPath, content)
  }

  const writeClaudeSettings = async (scope: 'user' | 'project', settings: Record<string, unknown>): Promise<void> => {
    const settingsPath =
      scope === 'user'
        ? path.join(homeDir, '.claude', 'settings.json')
        : path.join(projectDir, '.claude', 'settings.local.json')
    await fs.mkdir(path.dirname(settingsPath), { recursive: true })
    await fs.writeFile(settingsPath, JSON.stringify(settings, null, 2))
  }

  const createUserStatus = (overrides?: Partial<UserSetupStatus>): UserSetupStatus => ({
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
    ...overrides,
  })

  const createProjectStatus = (overrides?: Partial<ProjectSetupStatus>): ProjectSetupStatus => ({
    version: 1,
    lastUpdatedAt: new Date().toISOString(),
    autoConfigured: false,
    statusline: 'user',
    apiKeys: {
      OPENROUTER_API_KEY: 'user',
      OPENAI_API_KEY: 'user',
    },
    gitignore: 'unknown',
    ...overrides,
  })

  /**
   * File-backed StatusFileIO implementation for testing.
   * Uses SetupStatusService (the real facade) so we don't duplicate Zod parsing.
   */
  function createFileIO(): StatusFileIO {
    const svc = new SetupStatusService(projectDir, { homeDir })
    return {
      getUserStatus: () => svc.getUserStatus(),
      getProjectStatus: () => svc.getProjectStatus(),
      writeUserStatus: (status) => svc.writeUserStatus(status),
      writeProjectStatus: (status) => svc.writeProjectStatus(status),
      updateUserStatus: (updates) => svc.updateUserStatus(updates),
      updateProjectStatus: (updates) => svc.updateProjectStatus(updates),
      getEffectiveApiKeyHealth: (key) => svc.getEffectiveApiKeyHealth(key),
      getStatuslineStatus: () => svc.getStatuslineStatus(),
    }
  }

  // Helper to write status files directly
  const writeUserStatus = async (status: UserSetupStatus): Promise<void> => {
    const p = path.join(homeDir, '.sidekick', USER_STATUS_FILENAME)
    await fs.mkdir(path.dirname(p), { recursive: true })
    await fs.writeFile(p, JSON.stringify(status, null, 2))
  }

  const writeProjectStatus = async (status: ProjectSetupStatus): Promise<void> => {
    const p = path.join(projectDir, '.sidekick', PROJECT_STATUS_FILENAME)
    await fs.mkdir(path.dirname(p), { recursive: true })
    await fs.writeFile(p, JSON.stringify(status, null, 2))
  }

  describe('runDoctorCheck', () => {
    it('detects statusline is configured when no cache exists', async () => {
      await writeClaudeSettings('user', {
        statusLine: { type: 'command', command: 'sidekick statusline' },
      })
      const io = createFileIO()
      const result = await runDoctorCheck(projectDir, homeDir, io, {})
      expect(result.statusline.actual).toBe('user')
      expect(result.statusline.cached).toBe('none')
      expect(result.statusline.fixed).toBe(true)
    })

    it('detects cache is correct and reports no fix needed', async () => {
      await writeClaudeSettings('user', {
        statusLine: { type: 'command', command: 'sidekick statusline' },
      })
      await writeUserStatus(createUserStatus({ statusline: 'user' }))
      const io = createFileIO()
      const result = await runDoctorCheck(projectDir, homeDir, io, {})
      expect(result.statusline.actual).toBe('user')
      expect(result.statusline.cached).toBe('user')
      expect(result.statusline.fixed).toBe(false)
    })

    it('detects API key exists when cache says missing', async () => {
      await writeEnvFile('user', 'OPENROUTER_API_KEY=sk-test-key\n')
      const io = createFileIO()
      const result = await runDoctorCheck(projectDir, homeDir, io, { skipValidation: true })
      expect(result.apiKeys.OPENROUTER_API_KEY.actual).toBe('healthy')
      expect(result.apiKeys.OPENROUTER_API_KEY.cached).toBe('missing')
      expect(result.apiKeys.OPENROUTER_API_KEY.fixed).toBe(true)
    })

    it('reports overall health correctly', async () => {
      await writeClaudeSettings('user', {
        statusLine: { type: 'command', command: 'sidekick statusline' },
      })
      await writeEnvFile('user', 'OPENROUTER_API_KEY=sk-test-key\n')
      const io = createFileIO()
      const result = await runDoctorCheck(projectDir, homeDir, io, { skipValidation: true })
      expect(result.overallHealth).toBe('healthy')
    })

    it('reports unhealthy when statusline not configured', async () => {
      const io = createFileIO()
      const result = await runDoctorCheck(projectDir, homeDir, io, { skipValidation: true })
      expect(result.overallHealth).toBe('unhealthy')
    })

    it('returns list of fixes made', async () => {
      await writeClaudeSettings('user', {
        statusLine: { type: 'command', command: 'sidekick statusline' },
      })
      await writeEnvFile('user', 'OPENROUTER_API_KEY=sk-test-key\n')
      const io = createFileIO()
      const result = await runDoctorCheck(projectDir, homeDir, io, { skipValidation: true })
      expect(result.fixes).toContain('Statusline was actually configured at user level (updated cache)')
      expect(result.fixes).toContain('OPENROUTER_API_KEY was actually present (updated cache)')
    })

    it('returns empty fixes when cache is accurate', async () => {
      const io = createFileIO()
      const result = await runDoctorCheck(projectDir, homeDir, io, { skipValidation: true })
      expect(result.fixes).toHaveLength(0)
    })

    it('updates project cache when API key found in project .env', async () => {
      await writeEnvFile('project', 'OPENROUTER_API_KEY=project-key\n')
      await writeUserStatus(
        createUserStatus({ apiKeys: { OPENROUTER_API_KEY: 'missing', OPENAI_API_KEY: 'not-required' } })
      )
      await writeProjectStatus(
        createProjectStatus({ apiKeys: { OPENROUTER_API_KEY: 'missing', OPENAI_API_KEY: 'user' } })
      )

      const io = createFileIO()
      await runDoctorCheck(projectDir, homeDir, io, { skipValidation: true })

      const projectStatus = await io.getProjectStatus()
      const apiKeyStatus = projectStatus?.apiKeys.OPENROUTER_API_KEY
      expect(typeof apiKeyStatus).toBe('object')
      if (typeof apiKeyStatus === 'object') {
        expect(apiKeyStatus.status).toBe('healthy')
        expect(apiKeyStatus.used).toBe('project')
      }
    })

    it('fixes cache when key is missing but cache says healthy', async () => {
      await writeUserStatus(
        createUserStatus({ apiKeys: { OPENROUTER_API_KEY: 'healthy', OPENAI_API_KEY: 'not-required' } })
      )

      const io = createFileIO()
      const result = await runDoctorCheck(projectDir, homeDir, io, { skipValidation: true })

      expect(result.apiKeys.OPENROUTER_API_KEY.fixed).toBe(true)
      expect(result.fixes).toContain('OPENROUTER_API_KEY was actually missing (updated cache)')
    })

    it('does not change cache when key is missing and cache says not-required', async () => {
      await writeUserStatus(
        createUserStatus({ apiKeys: { OPENROUTER_API_KEY: 'not-required', OPENAI_API_KEY: 'not-required' } })
      )

      const io = createFileIO()
      const result = await runDoctorCheck(projectDir, homeDir, io, { skipValidation: true })

      expect(result.apiKeys.OPENROUTER_API_KEY.fixed).toBe(false)
    })

    it('reports unhealthy when user setup-status file is missing', async () => {
      await writeClaudeSettings('project', {
        statusLine: { type: 'command', command: 'sidekick statusline' },
      })
      await writeEnvFile('project', 'OPENROUTER_API_KEY=sk-test-key\n')
      await writeProjectStatus(
        createProjectStatus({
          statusline: 'project',
          apiKeys: {
            OPENROUTER_API_KEY: {
              status: 'healthy',
              scopes: { project: 'healthy', user: 'missing', env: 'missing' },
              used: 'project',
            },
            OPENAI_API_KEY: 'not-required',
          },
        })
      )

      const io = createFileIO()
      const result = await runDoctorCheck(projectDir, homeDir, io, { skipValidation: true })

      expect(result.userSetupExists).toBe(false)
      expect(result.overallHealth).toBe('unhealthy')
    })

    it('reports which scope is used for project .env key', async () => {
      await writeEnvFile('project', 'OPENROUTER_API_KEY=sk-project-key\n')
      const io = createFileIO()
      const result = await runDoctorCheck(projectDir, homeDir, io, { skipValidation: true })
      expect(result.apiKeys.OPENROUTER_API_KEY.used).toBe('project')
    })

    it('reports null used when key is missing', async () => {
      const io = createFileIO()
      const result = await runDoctorCheck(projectDir, homeDir, io, { skipValidation: true })
      expect(result.apiKeys.OPENROUTER_API_KEY.used).toBeNull()
    })

    it('reconciles stale user status when project status is already correct', async () => {
      // Scenario: key exists at user scope, project status already says "healthy",
      // but user status still says "missing" (stale)
      await writeEnvFile('user', 'OPENROUTER_API_KEY=sk-test-key\n')
      await writeProjectStatus(
        createProjectStatus({
          apiKeys: {
            OPENROUTER_API_KEY: {
              status: 'healthy',
              scopes: { project: 'missing', user: 'healthy', env: 'missing' },
              used: 'user',
            },
            OPENAI_API_KEY: 'user',
          },
        })
      )
      await writeUserStatus(
        createUserStatus({
          apiKeys: { OPENROUTER_API_KEY: 'missing', OPENAI_API_KEY: 'not-required' },
        })
      )

      const io = createFileIO()
      const result = await runDoctorCheck(projectDir, homeDir, io, { skipValidation: true })

      // The user status file should have been updated
      const updatedUserStatus = await io.getUserStatus()
      expect(updatedUserStatus?.apiKeys.OPENROUTER_API_KEY).toMatchObject({
        status: 'healthy',
        used: 'user',
      })
      expect(result.fixes).toContain('Updated stale user setup-status with current API key status')
    })

    it('reconciles stale user status with old string format entries', async () => {
      // Scenario: user status has old string format "healthy" but key was removed
      await writeProjectStatus(
        createProjectStatus({
          apiKeys: { OPENROUTER_API_KEY: 'missing', OPENAI_API_KEY: 'user' },
        })
      )
      await writeUserStatus(
        createUserStatus({
          apiKeys: { OPENROUTER_API_KEY: 'healthy', OPENAI_API_KEY: 'not-required' },
        })
      )

      const io = createFileIO()
      const result = await runDoctorCheck(projectDir, homeDir, io, { skipValidation: true })

      // User status should be updated to missing since key is gone
      const updatedUserStatus = await io.getUserStatus()
      expect(updatedUserStatus?.apiKeys.OPENROUTER_API_KEY).toMatchObject({
        status: 'missing',
      })
      expect(result.fixes).toContain('Updated stale user setup-status with current API key status')
    })

    it('migrates legacy string "pending-validation" to object format even when status normalizes to same value', async () => {
      // Scenario: user status has legacy string 'pending-validation' which toScopeStatus() maps to 'missing'
      // Detected status is also 'missing' — but the format should still be upgraded to object
      await writeProjectStatus(
        createProjectStatus({
          apiKeys: { OPENROUTER_API_KEY: 'missing', OPENAI_API_KEY: 'user' },
        })
      )
      await writeUserStatus(
        createUserStatus({
          apiKeys: { OPENROUTER_API_KEY: 'pending-validation', OPENAI_API_KEY: 'not-required' },
        })
      )

      const io = createFileIO()
      const result = await runDoctorCheck(projectDir, homeDir, io, { skipValidation: true })

      const updatedUserStatus = await io.getUserStatus()
      // Should be migrated to object format even though normalized status matches
      expect(updatedUserStatus?.apiKeys.OPENROUTER_API_KEY).toMatchObject({
        status: 'missing',
        used: null,
        scopes: { user: 'missing', env: 'missing' },
      })
      expect(result.fixes).toContain('Updated stale user setup-status with current API key status')
    })

    it('migrates legacy string "healthy" to object format even when status matches', async () => {
      // Scenario: user status has legacy string 'healthy' and key actually exists (also healthy)
      // Status matches but format is still legacy string — should be upgraded to object
      await writeEnvFile('user', 'OPENROUTER_API_KEY=sk-test-key\n')
      await writeProjectStatus(
        createProjectStatus({
          apiKeys: { OPENROUTER_API_KEY: 'user', OPENAI_API_KEY: 'user' },
        })
      )
      await writeUserStatus(
        createUserStatus({
          apiKeys: { OPENROUTER_API_KEY: 'healthy', OPENAI_API_KEY: 'not-required' },
        })
      )

      const io = createFileIO()
      const result = await runDoctorCheck(projectDir, homeDir, io, { skipValidation: true })

      const updatedUserStatus = await io.getUserStatus()
      // Should be migrated to object format
      expect(updatedUserStatus?.apiKeys.OPENROUTER_API_KEY).toMatchObject({
        status: 'healthy',
        used: 'user',
      })
      expect(typeof updatedUserStatus?.apiKeys.OPENROUTER_API_KEY).toBe('object')
      expect(result.fixes).toContain('Updated stale user setup-status with current API key status')
    })

    it('does not migrate legacy string "not-required" — it is a user preference', async () => {
      // Scenario: user explicitly opted out with 'not-required' string — should be preserved
      await writeProjectStatus(
        createProjectStatus({
          apiKeys: { OPENROUTER_API_KEY: 'missing', OPENAI_API_KEY: 'user' },
        })
      )
      await writeUserStatus(
        createUserStatus({
          apiKeys: { OPENROUTER_API_KEY: 'not-required', OPENAI_API_KEY: 'not-required' },
        })
      )

      const io = createFileIO()
      const result = await runDoctorCheck(projectDir, homeDir, io, { skipValidation: true })

      const updatedUserStatus = await io.getUserStatus()
      // 'not-required' should be preserved as-is (it's a user preference, not a detection result)
      expect(updatedUserStatus?.apiKeys.OPENROUTER_API_KEY).toBe('not-required')
    })

    it('does not update user status when it already matches detected state', async () => {
      // Scenario: both project and user status are accurate
      await writeEnvFile('user', 'OPENROUTER_API_KEY=sk-test-key\n')
      await writeProjectStatus(
        createProjectStatus({
          apiKeys: {
            OPENROUTER_API_KEY: {
              status: 'healthy',
              scopes: { project: 'missing', user: 'healthy', env: 'missing' },
              used: 'user',
            },
            OPENAI_API_KEY: 'user',
          },
        })
      )
      await writeUserStatus(
        createUserStatus({
          apiKeys: {
            OPENROUTER_API_KEY: {
              used: 'user',
              status: 'healthy',
              scopes: { user: 'healthy', env: 'missing' },
            },
            OPENAI_API_KEY: 'not-required',
          },
        })
      )

      const io = createFileIO()
      const result = await runDoctorCheck(projectDir, homeDir, io, { skipValidation: true })

      // No stale user status fix should be reported
      expect(result.fixes).not.toContain('Updated stale user setup-status with current API key status')
    })

    it('reconciles user status when status matches but used/scopes metadata differs', async () => {
      // Scenario: key moved from env scope to user scope — status is still 'healthy'
      // but `used` and `scopes` are stale
      await writeEnvFile('user', 'OPENROUTER_API_KEY=sk-test-key\n')
      await writeProjectStatus(
        createProjectStatus({
          apiKeys: {
            OPENROUTER_API_KEY: {
              status: 'healthy',
              scopes: { project: 'missing', user: 'healthy', env: 'missing' },
              used: 'user',
            },
            OPENAI_API_KEY: 'user',
          },
        })
      )
      // User status says key is healthy via env, but actually it's now healthy via user
      await writeUserStatus(
        createUserStatus({
          apiKeys: {
            OPENROUTER_API_KEY: {
              used: 'env',
              status: 'healthy',
              scopes: { user: 'missing', env: 'healthy' },
            },
            OPENAI_API_KEY: 'not-required',
          },
        })
      )

      const io = createFileIO()
      const result = await runDoctorCheck(projectDir, homeDir, io, { skipValidation: true })

      // Metadata should be reconciled even though status was already 'healthy'
      const updatedUserStatus = await io.getUserStatus()
      expect(updatedUserStatus?.apiKeys.OPENROUTER_API_KEY).toMatchObject({
        status: 'healthy',
        used: 'user',
        scopes: { user: 'healthy', env: 'missing' },
      })
      expect(result.fixes).toContain('Updated stale user setup-status with current API key status')
    })
  })
})

// ---------------------------------------------------------------------------
// Build-identity / dev-mode consistency tests
// These use a lightweight in-memory IO stub (no file-backed SetupStatusService)
// to keep them fast and isolated from the existing doctor-engine tests above.
// ---------------------------------------------------------------------------

function fakeIO(project: ProjectSetupStatus | null = null): StatusFileIO {
  return {
    getUserStatus: () => Promise.resolve(null),
    getProjectStatus: () => Promise.resolve(project),
    writeUserStatus: () => Promise.resolve(),
    writeProjectStatus: () => Promise.resolve(),
    updateUserStatus: () => Promise.resolve(),
    updateProjectStatus: () => Promise.resolve(),
    getEffectiveApiKeyHealth: () => Promise.resolve('missing' as const),
    getStatuslineStatus: () => Promise.resolve('none' as const),
  }
}

// Baseline-healthy IO stub: user setup exists, statusline configured, and the
// API key cache reports 'not-required'. With these, overallHealth depends ONLY
// on buildIdentity.verdict — so a 'dev-flag-off' verdict is the sole thing that
// can flip overallHealth to 'unhealthy'. (getEffectiveApiKeyHealth feeds the
// `cached` value; 'not-required' satisfies isApiKeyHealthy regardless of the
// detected actual key state in the test environment.)
function healthyFakeIO(project: ProjectSetupStatus | null = null): StatusFileIO {
  const userStatus: UserSetupStatus = {
    version: 1,
    lastUpdatedAt: new Date().toISOString(),
    preferences: {
      autoConfigureProjects: false,
      defaultStatuslineScope: 'user',
      defaultApiKeyScope: 'user',
    },
    statusline: 'user',
    apiKeys: {
      OPENROUTER_API_KEY: 'not-required',
      OPENAI_API_KEY: 'not-required',
    },
  }
  return {
    getUserStatus: () => Promise.resolve(userStatus),
    getProjectStatus: () => Promise.resolve(project),
    writeUserStatus: () => Promise.resolve(),
    writeProjectStatus: () => Promise.resolve(),
    updateUserStatus: () => Promise.resolve(),
    updateProjectStatus: () => Promise.resolve(),
    getEffectiveApiKeyHealth: () => Promise.resolve('not-required' as const),
    getStatuslineStatus: () => Promise.resolve('user' as const),
  }
}

describe('runDoctorCheck — build-identity', () => {
  const tmpDirs: string[] = []
  afterEach(async () => {
    await Promise.all(tmpDirs.splice(0).map((d) => fs.rm(d, { recursive: true, force: true })))
  })
  async function tmp(): Promise<string> {
    const d = await fs.mkdtemp(path.join(os.tmpdir(), 'sk-doc-bi-'))
    tmpDirs.push(d)
    return d
  }
  async function withDevHooks(projectDir: string): Promise<void> {
    await fs.mkdir(path.join(projectDir, '.claude'), { recursive: true })
    await fs.writeFile(
      path.join(projectDir, '.claude', 'settings.local.json'),
      JSON.stringify({
        hooks: { Stop: [{ hooks: [{ type: 'command', command: 'scripts/dev-sidekick/stop' }] }] },
      })
    )
  }
  // Merge a sidekick statusLine command into the project's settings.local.json so
  // detectActualStatusline() resolves to 'project' (not 'none'). isStatuslineHealthy
  // is derived from real file detection, not the IO stub, so a baseline-healthy
  // state requires writing a real statusline config. Preserves any existing keys
  // (e.g. the dev hooks written by withDevHooks).
  async function withStatusline(projectDir: string): Promise<void> {
    const settingsPath = path.join(projectDir, '.claude', 'settings.local.json')
    await fs.mkdir(path.join(projectDir, '.claude'), { recursive: true })
    let existing: Record<string, unknown> = {}
    try {
      existing = JSON.parse(await fs.readFile(settingsPath, 'utf-8')) as Record<string, unknown>
    } catch {
      // No existing settings file — start fresh.
    }
    await fs.writeFile(settingsPath, JSON.stringify({ ...existing, statusLine: { command: 'sidekick statusline' } }))
  }

  it('verdict "dev-flag-off" when dev hooks present but flag false', async () => {
    const pd = await tmp()
    const hd = await tmp()
    await withDevHooks(pd)
    const result = await runDoctorCheck(pd, hd, fakeIO({ devMode: false } as unknown as ProjectSetupStatus), {
      skipValidation: true,
    })
    expect(result.buildIdentity.devHooksRegistered).toBe(true)
    expect(result.buildIdentity.devModeFlag).toBe(false)
    expect(result.buildIdentity.verdict).toBe('dev-flag-off')
  })

  it('flips overallHealth from healthy to "unhealthy" solely because verdict is "dev-flag-off"', async () => {
    // Baseline-healthy IO: every non-buildIdentity health input is satisfied
    // (user setup exists, statusline configured, API key not-required). Adding
    // dev hooks with the devMode flag OFF yields a 'dev-flag-off' verdict, which
    // must be the ONLY reason overallHealth becomes 'unhealthy'.
    const pd = await tmp()
    const hd = await tmp()
    await withDevHooks(pd)
    await withStatusline(pd)
    const result = await runDoctorCheck(pd, hd, healthyFakeIO({ devMode: false } as unknown as ProjectSetupStatus), {
      skipValidation: true,
    })
    // Confirm the baseline is genuinely healthy aside from the verdict gate.
    expect(result.userSetupExists).toBe(true)
    expect(result.statusline.actual).not.toBe('none')
    expect(result.apiKeys.OPENROUTER_API_KEY.cached).toBe('not-required')
    // The verdict gate is the deciding factor.
    expect(result.buildIdentity.verdict).toBe('dev-flag-off')
    expect(result.overallHealth).toBe('unhealthy')
  })

  it('keeps overallHealth "healthy" when baseline is healthy and verdict is "dev-consistent"', async () => {
    // Same baseline-healthy IO, but devMode flag ON + dev hooks + dev build
    // yields a 'dev-consistent' verdict, so the verdict gate does NOT trip and
    // overallHealth stays 'healthy'. This is the control proving the previous
    // test's 'unhealthy' is attributable to the verdict, not the baseline.
    const pd = await tmp()
    const hd = await tmp()
    await withDevHooks(pd)
    await withStatusline(pd)
    const result = await runDoctorCheck(pd, hd, healthyFakeIO({ devMode: true } as unknown as ProjectSetupStatus), {
      skipValidation: true,
    })
    expect(result.buildIdentity.verdict).toBe('dev-consistent')
    expect(result.overallHealth).toBe('healthy')
  })

  it('verdict "dev-consistent" requires dev hooks, devMode flag, and a dev build', async () => {
    const pd = await tmp()
    const hd = await tmp()
    await withDevHooks(pd)
    // In the vitest environment computeBuildIdentity() returns a 'dev:...' identity,
    // so isDevBuild is true here — all three conditions are satisfied.
    const result = await runDoctorCheck(pd, hd, fakeIO({ devMode: true } as unknown as ProjectSetupStatus), {
      skipValidation: true,
    })
    expect(result.buildIdentity.devHooksRegistered).toBe(true)
    expect(result.buildIdentity.devModeFlag).toBe(true)
    expect(result.buildIdentity.isDevBuild).toBe(true)
    expect(result.buildIdentity.verdict).toBe('dev-consistent')
  })

  it('verdict "published" when no dev hooks present', async () => {
    const pd = await tmp()
    const hd = await tmp()
    const result = await runDoctorCheck(pd, hd, fakeIO(null), { skipValidation: true })
    expect(result.buildIdentity.devHooksRegistered).toBe(false)
    expect(result.buildIdentity.verdict).toBe('published')
  })

  it('reports the running build identity string', async () => {
    const result = await runDoctorCheck(await tmp(), await tmp(), fakeIO(null), { skipValidation: true })
    expect(typeof result.buildIdentity.identity).toBe('string')
    expect(result.buildIdentity.identity.length).toBeGreaterThan(0)
  })
})
