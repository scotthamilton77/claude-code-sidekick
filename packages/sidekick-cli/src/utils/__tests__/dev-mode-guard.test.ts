import { describe, it, expect, afterEach, vi, beforeEach } from 'vitest'
import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import { SetupStatusService } from '@sidekick/core'
import { checkDevModeConflict } from '../dev-mode-guard.js'

const noopLogger = {
  trace: vi.fn(),
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  fatal: vi.fn(),
  child: () => noopLogger,
} as any

const tmpDirs: string[] = []
afterEach(async () => {
  delete process.env.SIDEKICK_FORCE_PUBLISHED
  await Promise.all(tmpDirs.splice(0).map((d) => fs.rm(d, { recursive: true, force: true })))
})
async function tmp(): Promise<string> {
  const d = await fs.mkdtemp(path.join(os.tmpdir(), 'sk-guard-'))
  tmpDirs.push(d)
  return d
}
async function writeDevHooks(projectDir: string): Promise<void> {
  await fs.mkdir(path.join(projectDir, '.claude'), { recursive: true })
  await fs.writeFile(
    path.join(projectDir, '.claude', 'settings.local.json'),
    JSON.stringify({
      hooks: {
        SessionStart: [
          { hooks: [{ type: 'command', command: '$CLAUDE_PROJECT_DIR/scripts/dev-sidekick/session-start' }] },
        ],
      },
    })
  )
}

describe('checkDevModeConflict — published hook (forceDevMode falsy)', () => {
  it('bails when devMode flag is true (healthy)', async () => {
    const projectDir = await tmp()
    const homeDir = await tmp()
    await new SetupStatusService(projectDir, { homeDir }).setDevMode(true)
    expect(await checkDevModeConflict(projectDir, false, noopLogger, 'SessionStart', homeDir)).toBe('bail')
  })

  it('FAILS CLOSED: bails when flag is off but dev markers are present', async () => {
    const projectDir = await tmp()
    const homeDir = await tmp()
    await writeDevHooks(projectDir) // markers present, but no devMode flag written
    expect(await checkDevModeConflict(projectDir, false, noopLogger, 'SessionStart', homeDir)).toBe('bail')
  })

  it('proceeds when no flag and no dev markers (genuine published-only install)', async () => {
    const projectDir = await tmp()
    const homeDir = await tmp()
    expect(await checkDevModeConflict(projectDir, false, noopLogger, 'SessionStart', homeDir)).toBe('proceed')
  })

  it('escape hatch SIDEKICK_FORCE_PUBLISHED=1 proceeds even with dev markers', async () => {
    const projectDir = await tmp()
    const homeDir = await tmp()
    await writeDevHooks(projectDir)
    process.env.SIDEKICK_FORCE_PUBLISHED = '1'
    expect(await checkDevModeConflict(projectDir, false, noopLogger, 'SessionStart', homeDir)).toBe('proceed')
  })
})

describe('checkDevModeConflict — stderr debounce', () => {
  // stderrWarned is module-level. Reset via module reload so this suite gets a fresh singleton.
  let freshCheck: typeof checkDevModeConflict

  beforeEach(async () => {
    vi.resetModules()
    const m = await import('../dev-mode-guard.js')
    freshCheck = m.checkDevModeConflict
  })

  const debounceTmpDirs: string[] = []
  afterEach(async () => {
    delete process.env.SIDEKICK_FORCE_PUBLISHED
    await Promise.all(debounceTmpDirs.splice(0).map((d) => fs.rm(d, { recursive: true, force: true })))
  })
  async function tmp2(): Promise<string> {
    const d = await fs.mkdtemp(path.join(os.tmpdir(), 'sk-guard-db-'))
    debounceTmpDirs.push(d)
    return d
  }

  it('debounces stderr to once per process but logs every call', async () => {
    const projectDir = await tmp2()
    const homeDir = await tmp2()
    await fs.mkdir(path.join(projectDir, '.claude'), { recursive: true })
    await fs.writeFile(
      path.join(projectDir, '.claude', 'settings.local.json'),
      JSON.stringify({
        hooks: {
          SessionStart: [
            { hooks: [{ type: 'command', command: '$CLAUDE_PROJECT_DIR/scripts/dev-sidekick/session-start' }] },
          ],
        },
      })
    )

    const stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
    const warnSpy = vi.fn()
    const testLogger = {
      trace: vi.fn(),
      debug: vi.fn(),
      info: vi.fn(),
      warn: warnSpy,
      error: vi.fn(),
      fatal: vi.fn(),
      child: () => testLogger,
    } as any

    await freshCheck(projectDir, false, testLogger, 'SessionStart', homeDir)
    await freshCheck(projectDir, false, testLogger, 'SessionStart', homeDir)

    expect(stderrSpy).toHaveBeenCalledTimes(1) // debounced — only once per process
    expect(warnSpy.mock.calls.length).toBeGreaterThanOrEqual(2) // once per call

    stderrSpy.mockRestore()
  })
})
