import { describe, it, expect, afterEach, vi, beforeEach } from 'vitest'
import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import { SetupStatusService } from '@sidekick/core'
import { checkDevModeConflict, DEV_MODE_SUPPRESSION_PREFIX } from '../dev-mode-guard.js'

const noopLogger = {
  trace: vi.fn(),
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  fatal: vi.fn(),
  child: () => noopLogger,
} as any

// The guard writes its suppression notice straight to process.stderr. Captured
// (not just muted) so every suite can assert on it; restored in afterEach.
let stderrLines: string[] = []
beforeEach(() => {
  stderrLines = []
  vi.spyOn(process.stderr, 'write').mockImplementation((chunk: unknown) => {
    stderrLines.push(String(chunk))
    return true
  })
})

const tmpDirs: string[] = []
afterEach(async () => {
  vi.restoreAllMocks()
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

/**
 * The defect this suite exists to pin (sidekick-6sjj): a bail writes only a
 * no-op payload and exit 0, which is byte-identical to a successful render of
 * nothing. A caller holding just stdout/stderr/exit code then reads
 * suppression as success. stderr is the only channel that can carry the
 * difference — stdout is the statusline's prompt line and the hooks' response
 * protocol, and a non-zero exit would mislabel a legitimate configuration as
 * an error. So: every bail, on every path, announces itself on stderr.
 *
 * These tests fail if that notice is ever dropped, narrowed to one branch, or
 * debounced away.
 */
describe('checkDevModeConflict — every bail is observable on stderr', () => {
  function notices(): string[] {
    return stderrLines.filter((l) => l.startsWith(DEV_MODE_SUPPRESSION_PREFIX))
  }

  it('announces the healthy bail (devMode flag on) — not just the fail-closed one', async () => {
    const projectDir = await tmp()
    const homeDir = await tmp()
    await new SetupStatusService(projectDir, { homeDir }).setDevMode(true)

    expect(await checkDevModeConflict(projectDir, false, noopLogger, 'statusline', homeDir)).toBe('bail')

    expect(notices()).toHaveLength(1)
    // Names the suppressed command and the remedy, so the notice is actionable
    // on its own without a trip to the logs.
    expect(notices()[0]).toContain('statusline')
    expect(notices()[0]).toContain('--force-dev-mode')
  })

  it('announces the fail-closed bail (markers present, flag off)', async () => {
    const projectDir = await tmp()
    const homeDir = await tmp()
    await writeDevHooks(projectDir)

    expect(await checkDevModeConflict(projectDir, false, noopLogger, 'SessionStart', homeDir)).toBe('bail')

    expect(notices()).toHaveLength(1)
    expect(notices()[0]).toContain('SessionStart')
  })

  it('announces once per bail — never debounced across invocations', async () => {
    const projectDir = await tmp()
    const homeDir = await tmp()
    await new SetupStatusService(projectDir, { homeDir }).setDevMode(true)

    await checkDevModeConflict(projectDir, false, noopLogger, 'statusline', homeDir)
    await checkDevModeConflict(projectDir, false, noopLogger, 'statusline', homeDir)

    // A process-wide debounce would silence the second caller, which is exactly
    // the "suppression looks like success" defect for that caller.
    expect(notices()).toHaveLength(2)
  })

  it('stays silent when proceeding — the notice means suppression, nothing else', async () => {
    const projectDir = await tmp()
    const homeDir = await tmp()

    expect(await checkDevModeConflict(projectDir, false, noopLogger, 'statusline', homeDir)).toBe('proceed')
    expect(await checkDevModeConflict(projectDir, true, noopLogger, 'statusline', homeDir)).toBe('proceed')

    expect(notices()).toHaveLength(0)
  })

  it('survives a broken stderr rather than breaking the caller', async () => {
    const projectDir = await tmp()
    const homeDir = await tmp()
    await new SetupStatusService(projectDir, { homeDir }).setDevMode(true)
    vi.mocked(process.stderr.write).mockImplementation(() => {
      throw new Error('EPIPE')
    })

    // The statusline must never break the prompt; delivering the notice is
    // strictly less important than that.
    expect(await checkDevModeConflict(projectDir, false, noopLogger, 'statusline', homeDir)).toBe('bail')
  })
})
