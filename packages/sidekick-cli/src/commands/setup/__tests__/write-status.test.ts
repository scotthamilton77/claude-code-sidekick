import { describe, it, expect, afterEach, vi } from 'vitest'
import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import { SetupStatusService } from '@sidekick/core'
import { runWriteStatus } from '../write-status.js'

const logger = {
  trace: vi.fn() as any,
  debug: vi.fn() as any,
  info: vi.fn() as any,
  warn: vi.fn() as any,
  error: vi.fn() as any,
  fatal: vi.fn() as any,
  child: () => logger,
} as any

const tmpDirs: string[] = []
afterEach(async () => {
  await Promise.all(tmpDirs.splice(0).map((d) => fs.rm(d, { recursive: true, force: true })))
})
async function tmp(): Promise<string> {
  const d = await fs.mkdtemp(path.join(os.tmpdir(), 'sk-ws-'))
  tmpDirs.push(d)
  return d
}

describe('runWriteStatus', () => {
  it('writes both status files and preserves an existing devMode flag', async () => {
    const projectDir = await tmp()
    const homeDir = await tmp()
    const svc = new SetupStatusService(projectDir, { homeDir })
    await svc.setDevMode(true) // pre-existing dev-mode state

    const chunks: string[] = []
    const out = {
      write: (chunk: string) => {
        chunks.push(chunk)
        return true
      },
    } as unknown as NodeJS.WritableStream

    const res = await runWriteStatus(projectDir, logger, out, { homeDir })
    expect(res.exitCode).toBe(0)

    const user = await svc.getUserStatus()
    const project = await svc.getProjectStatus()
    expect(user).not.toBeNull()
    expect(project).not.toBeNull()
    expect(project?.devMode).toBe(true) // preserved, not clobbered
  })

  it('preserves pluginDetected flags from existing status', async () => {
    const projectDir = await tmp()
    const homeDir = await tmp()
    const svc = new SetupStatusService(projectDir, { homeDir })

    // Pre-write status files with pluginDetected set
    await svc.writeUserStatus({
      version: 1,
      lastUpdatedAt: new Date().toISOString(),
      preferences: { autoConfigureProjects: false, defaultStatuslineScope: 'user', defaultApiKeyScope: 'user' },
      statusline: 'none',
      apiKeys: {
        OPENROUTER_API_KEY: {
          used: null,
          status: 'not-required',
          scopes: { user: 'not-required', env: 'not-required' },
        },
        OPENAI_API_KEY: { used: null, status: 'not-required', scopes: { user: 'not-required', env: 'not-required' } },
      },
      pluginDetected: true,
    })
    await svc.writeProjectStatus({
      version: 1,
      lastUpdatedAt: new Date().toISOString(),
      autoConfigured: true,
      statusline: 'none',
      apiKeys: {
        OPENROUTER_API_KEY: {
          used: null,
          status: 'not-required',
          scopes: { project: 'not-required', user: 'not-required', env: 'not-required' },
        },
        OPENAI_API_KEY: {
          used: null,
          status: 'not-required',
          scopes: { project: 'not-required', user: 'not-required', env: 'not-required' },
        },
      },
      gitignore: 'installed',
      pluginDetected: true,
    })

    const out = { write: (_: string) => true } as unknown as NodeJS.WritableStream
    const res = await runWriteStatus(projectDir, logger, out, { homeDir })
    expect(res.exitCode).toBe(0)

    const user = await svc.getUserStatus()
    const project = await svc.getProjectStatus()
    expect(user?.pluginDetected).toBe(true)
    expect(project?.pluginDetected).toBe(true)
    // autoConfigured preserved
    expect(project?.autoConfigured).toBe(true)
    // gitignore preserved
    expect(project?.gitignore).toBe('installed')
  })

  it('preserves a not-required API key opt-out instead of overwriting it', async () => {
    const projectDir = await tmp()
    const homeDir = await tmp()
    const svc = new SetupStatusService(projectDir, { homeDir })

    // User opted out of OPENAI at user scope; project also recorded not-required.
    await svc.writeUserStatus({
      version: 1,
      lastUpdatedAt: new Date().toISOString(),
      preferences: { autoConfigureProjects: false, defaultStatuslineScope: 'user', defaultApiKeyScope: 'user' },
      statusline: 'none',
      apiKeys: {
        OPENROUTER_API_KEY: 'missing',
        OPENAI_API_KEY: 'not-required',
      },
    })
    await svc.writeProjectStatus({
      version: 1,
      lastUpdatedAt: new Date().toISOString(),
      autoConfigured: true,
      statusline: 'none',
      apiKeys: {
        OPENROUTER_API_KEY: 'missing',
        OPENAI_API_KEY: 'not-required',
      },
      gitignore: 'installed',
    })

    const out = { write: (_: string) => true } as unknown as NodeJS.WritableStream
    const res = await runWriteStatus(projectDir, logger, out, { homeDir })
    expect(res.exitCode).toBe(0)

    const user = await svc.getUserStatus()
    const project = await svc.getProjectStatus()
    // not-required opt-out preserved verbatim, not clobbered by detection
    expect(user?.apiKeys.OPENAI_API_KEY).toBe('not-required')
    expect(project?.apiKeys.OPENAI_API_KEY).toBe('not-required')
  })

  it('preserves a project user-delegation marker instead of overwriting it', async () => {
    const projectDir = await tmp()
    const homeDir = await tmp()
    const svc = new SetupStatusService(projectDir, { homeDir })

    await svc.writeProjectStatus({
      version: 1,
      lastUpdatedAt: new Date().toISOString(),
      autoConfigured: true,
      statusline: 'none',
      apiKeys: {
        OPENROUTER_API_KEY: 'user', // project defers to user scope
        OPENAI_API_KEY: 'missing',
      },
      gitignore: 'installed',
    })

    const out = { write: (_: string) => true } as unknown as NodeJS.WritableStream
    const res = await runWriteStatus(projectDir, logger, out, { homeDir })
    expect(res.exitCode).toBe(0)

    const project = await svc.getProjectStatus()
    // 'user' delegation marker preserved, not clobbered by detection
    expect(project?.apiKeys.OPENROUTER_API_KEY).toBe('user')
  })

  it('writes status files from scratch when no prior state exists', async () => {
    const projectDir = await tmp()
    const homeDir = await tmp()

    const chunks: string[] = []
    const out = {
      write: (chunk: string) => {
        chunks.push(chunk)
        return true
      },
    } as unknown as NodeJS.WritableStream

    const res = await runWriteStatus(projectDir, logger, out, { homeDir })
    expect(res.exitCode).toBe(0)

    const svc = new SetupStatusService(projectDir, { homeDir })
    const user = await svc.getUserStatus()
    const project = await svc.getProjectStatus()
    expect(user).not.toBeNull()
    expect(project).not.toBeNull()
    // No devMode set — should remain undefined
    expect(project?.devMode).toBeUndefined()
    expect(chunks.join('')).toContain('statusline=')
  })
})
