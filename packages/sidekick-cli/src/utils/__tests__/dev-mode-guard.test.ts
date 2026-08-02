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
// CLAUDE_CONFIG_DIR overrides the user-scope settings location, so the
// user-scope cases below would read the developer's real ~/.claude if it leaked
// in from the ambient environment.
let savedClaudeConfigDir: string | undefined
beforeEach(() => {
  stderrLines = []
  vi.spyOn(process.stderr, 'write').mockImplementation((chunk: unknown) => {
    stderrLines.push(String(chunk))
    return true
  })
  savedClaudeConfigDir = process.env.CLAUDE_CONFIG_DIR
  delete process.env.CLAUDE_CONFIG_DIR
})

const tmpDirs: string[] = []
afterEach(async () => {
  vi.restoreAllMocks()
  delete process.env.SIDEKICK_FORCE_PUBLISHED
  if (savedClaudeConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR
  else process.env.CLAUDE_CONFIG_DIR = savedClaudeConfigDir
  await Promise.all(tmpDirs.splice(0).map((d) => fs.rm(d, { recursive: true, force: true })))
})
async function tmp(): Promise<string> {
  const d = await fs.mkdtemp(path.join(os.tmpdir(), 'sk-guard-'))
  tmpDirs.push(d)
  return d
}
const DEV_HOOK_SETTINGS = JSON.stringify({
  hooks: {
    SessionStart: [{ hooks: [{ type: 'command', command: '$CLAUDE_PROJECT_DIR/scripts/dev-sidekick/session-start' }] }],
  },
})

/** Project scope: `<projectDir>/.claude/settings.local.json`. */
async function writeDevHooks(projectDir: string): Promise<void> {
  await fs.mkdir(path.join(projectDir, '.claude'), { recursive: true })
  await fs.writeFile(path.join(projectDir, '.claude', 'settings.local.json'), DEV_HOOK_SETTINGS)
}

/** User scope: `<homeDir>/.claude/settings.json`. */
async function writeUserDevHooks(homeDir: string): Promise<void> {
  await fs.mkdir(path.join(homeDir, '.claude'), { recursive: true })
  await fs.writeFile(path.join(homeDir, '.claude', 'settings.json'), DEV_HOOK_SETTINGS)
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
 * A caller holding only stdout, stderr and the exit code must be able to tell a
 * bail from a successful render of nothing; dev-mode-guard.ts explains why
 * stderr is the only channel that can carry that. These tests fail if the notice
 * is ever dropped, narrowed to one branch or one settings scope, or debounced
 * away — and pin the one case where its absence is deliberate.
 */
describe('checkDevModeConflict — bails are observable on stderr', () => {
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

  it('announces the fail-closed bail (project-scope markers, flag off)', async () => {
    const projectDir = await tmp()
    const homeDir = await tmp()
    await writeDevHooks(projectDir)

    expect(await checkDevModeConflict(projectDir, false, noopLogger, 'SessionStart', homeDir)).toBe('bail')

    expect(notices()).toHaveLength(1)
    expect(notices()[0]).toContain('SessionStart')
  })

  // Dev-mode hooks can be installed in either scope, and the guard must behave
  // identically in both. Project scope is covered above; this is the same bail
  // driven only by `<homeDir>/.claude/settings.json`, with a clean project.
  it('announces the fail-closed bail from user-scope markers just the same', async () => {
    const projectDir = await tmp()
    const homeDir = await tmp()
    await writeUserDevHooks(homeDir)

    expect(await checkDevModeConflict(projectDir, false, noopLogger, 'SessionStart', homeDir)).toBe('bail')

    expect(notices()).toHaveLength(1)
    expect(notices()[0]).toContain('SessionStart')
    expect(notices()[0]).toContain('--force-dev-mode')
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

  // Every proceed path, enumerated: a notice has to mean suppression and
  // nothing else, which only holds if none of them can emit one. An omission
  // here is visible as a missing case rather than as a passing test.
  it('stays silent on every proceed path', async () => {
    const projectDir = await tmp()
    const homeDir = await tmp()

    // 1. genuine published-only install: no flag, no markers
    expect(await checkDevModeConflict(projectDir, false, noopLogger, 'statusline', homeDir)).toBe('proceed')
    // 2. --force-dev-mode: the dev-sidekick wrappers' own path
    expect(await checkDevModeConflict(projectDir, true, noopLogger, 'statusline', homeDir)).toBe('proceed')

    // 3. SIDEKICK_FORCE_PUBLISHED=1: proceeds past markers that would otherwise
    //    bail, so it is only a real third path once the markers exist.
    await writeDevHooks(projectDir)
    process.env.SIDEKICK_FORCE_PUBLISHED = '1'
    expect(await checkDevModeConflict(projectDir, false, noopLogger, 'statusline', homeDir)).toBe('proceed')

    expect(notices()).toHaveLength(0)
  })

  it('goes silent rather than throwing when stderr refuses the write', async () => {
    const projectDir = await tmp()
    const homeDir = await tmp()
    await new SetupStatusService(projectDir, { homeDir }).setDevMode(true)
    vi.mocked(process.stderr.write).mockImplementation(() => {
      throw new Error('EPIPE')
    })

    // The statusline must never break the prompt; delivering the notice is
    // strictly less important than that. The cost is that this one bail is
    // indistinguishable from success, which is why no surface may claim that
    // suppression is *always* announced.
    expect(await checkDevModeConflict(projectDir, false, noopLogger, 'statusline', homeDir)).toBe('bail')
    expect(notices()).toHaveLength(0)
  })
})
