/**
 * Tests for dev-mode command handler.
 *
 * Verifies BEHAVIOR of handleDevModeCommand:
 * - enable: writes hooks to settings.local.json
 * - disable: removes hooks from settings
 * - status: shows current dev-mode state
 * - clean/clean-all: cleanup operations
 * - unknown subcommand: shows usage
 *
 * @see dev-mode.ts handleDevModeCommand
 */
import { Writable } from 'node:stream'
import { mkdir, writeFile, readFile, readdir, rm, access } from 'node:fs/promises'
import { constants } from 'node:fs'
import path from 'node:path'
import { describe, expect, test, vi, beforeEach, afterEach } from 'vitest'
import type { Logger } from '@sidekick/types'
import { createFakeLogger } from '@sidekick/testing-fixtures'
import os from 'node:os'
import { handleDevModeCommand } from '../dev-mode'
import { DaemonClient, PROJECT_STATUS_FILENAME, projectStateDir } from '@sidekick/core'

// Project setup-status now lives in the user-scoped state dir (~/.sidekick/projects/<id>),
// so the tests mock os.homedir() to a per-test temp home. This keeps the redirected path
// under the temp tree (no real ~/.sidekick pollution) and lets fixtures resolve it via
// projectStateDir(projectDir), which reads the mocked homedir.
// One shared homedir mock backs BOTH the namespace and default exports so every import
// style (named `{ homedir }`, namespace `* as os`, default `os`) resolves the same spy.
vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>()
  const homedir = vi.fn(actual.homedir)
  return { ...actual, homedir, default: { ...actual, homedir } }
})

// CollectingWritable to capture stdout output
class CollectingWritable extends Writable {
  data = ''

  _write(chunk: Buffer, _encoding: BufferEncoding, callback: (error?: Error | null) => void): void {
    this.data += chunk.toString()
    callback()
  }
}

// Mock @sidekick/core to avoid actual daemon operations
vi.mock('@sidekick/core', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@sidekick/core')>()
  return {
    ...actual,
    Logger: vi.fn(),
    DaemonClient: vi.fn().mockImplementation(function () {
      return { kill: vi.fn().mockResolvedValue({ killed: false }) }
    }),
    killAllDaemons: vi.fn().mockResolvedValue([]),
    getSocketPath: vi.fn((dir: string) => path.join(dir, '.sidekick', 'sidekickd.sock')),
    getTokenPath: vi.fn((dir: string) => path.join(dir, '.sidekick', 'sidekickd.token')),
    getLockPath: vi.fn((dir: string) => path.join(dir, '.sidekick', 'sidekickd.lock')),
    getUserDaemonsDir: vi.fn(() => '/tmp/claude/nonexistent-daemons-dir'),
  }
})

// Every script dev-mode expects under scripts/dev-sidekick/. Backs both the
// fixture that creates them and the status assertion that they are all listed.
const DEV_HOOK_SCRIPTS = [
  'session-start',
  'session-end',
  'user-prompt-submit',
  'pre-tool-use',
  'post-tool-use',
  'stop',
  'pre-compact',
  'post-compact',
  'subagent-start',
  'subagent-stop',
  'statusline',
]

const DEV_HOOKS_PATH = '$CLAUDE_PROJECT_DIR/scripts/dev-sidekick'

/** Shape of a Claude Code hook entry as it appears in settings and manifest fixtures. */
interface HookEntryFixture {
  matcher?: string
  hooks: Array<{ type: string; command: string }>
}

describe('handleDevModeCommand', () => {
  let stdout: CollectingWritable
  let logger: Logger
  let tempDir: string
  let homeDir: string

  // Resolve the project setup-status file in its redirected, user-scoped location.
  const setupStatusPathFor = (projectDir: string): string =>
    path.join(projectStateDir(projectDir), PROJECT_STATUS_FILENAME)

  beforeEach(async () => {
    stdout = new CollectingWritable()
    logger = createFakeLogger()
    // Use /tmp/claude for sandbox compatibility
    tempDir = `/tmp/claude/dev-mode-test-${Date.now()}`
    // Isolated temp home so the redirected project state dir stays under /tmp/claude.
    homeDir = `/tmp/claude/dev-mode-home-${Date.now()}`
    vi.mocked(os.homedir).mockReturnValue(homeDir)
    await mkdir(homeDir, { recursive: true })
    await mkdir(tempDir, { recursive: true })
    // Create minimal project structure
    await mkdir(path.join(tempDir, '.claude'), { recursive: true })
    // Runtime state (logs/sessions/state) lives in the user-scoped project state dir,
    // not <projectDir>/.sidekick (which is config-only).
    await mkdir(path.join(projectStateDir(tempDir), 'logs'), { recursive: true })
    await mkdir(path.join(projectStateDir(tempDir), 'state'), { recursive: true })
    await mkdir(path.join(tempDir, 'scripts', 'dev-sidekick'), { recursive: true })
    await mkdir(path.join(tempDir, 'packages', 'sidekick-cli', 'dist'), { recursive: true })
    // Create mock hook scripts
    for (const hook of DEV_HOOK_SCRIPTS) {
      const hookPath = path.join(tempDir, 'scripts', 'dev-sidekick', hook)
      await writeFile(hookPath, '#!/bin/bash\nexit 0')
    }
    // Create mock CLI binary
    await writeFile(path.join(tempDir, 'packages', 'sidekick-cli', 'dist', 'bin.js'), '')
    // Create mock plugin skill source directories with SKILL.md
    const skillSrcDir = path.join(tempDir, 'packages', 'sidekick-plugin', 'skills', 'sidekick-setup')
    await mkdir(skillSrcDir, { recursive: true })
    await writeFile(
      path.join(skillSrcDir, 'SKILL.md'),
      [
        '# Sidekick Setup Skill',
        '',
        '```bash',
        'npx @scotthamilton77/sidekick doctor',
        '```',
        '',
        'Run `npx @scotthamilton77/sidekick setup --force` to configure.',
        '',
      ].join('\n')
    )
    const personasSkillDir = path.join(tempDir, 'packages', 'sidekick-plugin', 'skills', 'sidekick-personas')
    await mkdir(personasSkillDir, { recursive: true })
    await writeFile(
      path.join(personasSkillDir, 'SKILL.md'),
      '# Sidekick Personas Skill\n\nRun `npx @scotthamilton77/sidekick persona list`.\n'
    )
  })

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true })
    await rm(homeDir, { recursive: true, force: true })
    vi.mocked(os.homedir).mockReset()
  })

  describe('unknown subcommand', () => {
    test('shows usage and returns exit code 1', async () => {
      const result = await handleDevModeCommand('unknown', tempDir, logger, stdout)

      expect(result.exitCode).toBe(1)
      expect(stdout.data).toContain('Unknown dev-mode subcommand: unknown')
      expect(stdout.data).toContain('Usage: sidekick dev-mode <command>')
      expect(stdout.data).toContain('enable')
      expect(stdout.data).toContain('disable')
      expect(stdout.data).toContain('status')
      expect(stdout.data).toContain('clean')
      expect(stdout.data).toContain('clean-all')
    })
  })

  describe('enable subcommand', () => {
    test('creates settings.local.json with hooks', async () => {
      const result = await handleDevModeCommand('enable', tempDir, logger, stdout)

      expect(result.exitCode).toBe(0)

      const settingsPath = path.join(tempDir, '.claude', 'settings.local.json')
      const content = await readFile(settingsPath, 'utf-8')
      const settings = JSON.parse(content)

      expect(settings.hooks).toBeDefined()
      expect(settings.hooks.SessionStart).toHaveLength(1)
      expect(settings.hooks.SessionStart[0].hooks[0].command).toContain('dev-sidekick/session-start')
      expect(settings.statusLine).toBeDefined()
      expect(settings.statusLine.command).toContain('dev-sidekick/statusline')
    })

    test('reports already enabled if hooks exist', async () => {
      // First enable
      await handleDevModeCommand('enable', tempDir, logger, stdout)
      stdout.data = '' // Clear

      // Second enable
      const result = await handleDevModeCommand('enable', tempDir, logger, stdout)

      expect(result.exitCode).toBe(0)
      expect(stdout.data).toContain('already enabled')
    })

    test('preserves existing settings when enabling', async () => {
      // Create settings with permissions
      const settingsPath = path.join(tempDir, '.claude', 'settings.local.json')
      await writeFile(
        settingsPath,
        JSON.stringify({
          permissions: { allow: ['Bash(git:*)'] },
        })
      )

      const result = await handleDevModeCommand('enable', tempDir, logger, stdout)

      expect(result.exitCode).toBe(0)
      const content = await readFile(settingsPath, 'utf-8')
      const settings = JSON.parse(content)
      expect(settings.permissions.allow).toContain('Bash(git:*)')
      expect(settings.hooks).toBeDefined()
    })

    test('returns error if hook scripts missing', async () => {
      // Remove a hook script
      await rm(path.join(tempDir, 'scripts', 'dev-sidekick', 'session-start'))

      const result = await handleDevModeCommand('enable', tempDir, logger, stdout)

      expect(result.exitCode).toBe(1)
      expect(stdout.data).toContain('missing')
    })

    test('registers SubagentStart and SubagentStop with matcher "*"', async () => {
      const result = await handleDevModeCommand('enable', tempDir, logger, stdout)

      expect(result.exitCode).toBe(0)

      const settingsPath = path.join(tempDir, '.claude', 'settings.local.json')
      const content = await readFile(settingsPath, 'utf-8')
      const settings = JSON.parse(content)

      expect(settings.hooks.SubagentStart).toHaveLength(1)
      expect(settings.hooks.SubagentStart[0].matcher).toBe('*')
      expect(settings.hooks.SubagentStart[0].hooks[0].command).toContain('dev-sidekick/subagent-start')

      expect(settings.hooks.SubagentStop).toHaveLength(1)
      expect(settings.hooks.SubagentStop[0].matcher).toBe('*')
      expect(settings.hooks.SubagentStop[0].hooks[0].command).toContain('dev-sidekick/subagent-stop')
    })

    test('tops up a pre-fix install missing SubagentStart/SubagentStop instead of no-op', async () => {
      // Simulate settings.local.json written by a dev-mode enable that predates
      // SubagentStart/SubagentStop support: all 8 legacy hooks + statusLine, but
      // no Subagent* entries.
      const settingsPath = path.join(tempDir, '.claude', 'settings.local.json')
      const devHooksPath = '$CLAUDE_PROJECT_DIR/scripts/dev-sidekick'
      const legacyHookType = (script: string, matcher?: string): unknown => [
        {
          ...(matcher ? { matcher } : {}),
          hooks: [{ type: 'command', command: `${devHooksPath}/${script}` }],
        },
      ]
      const legacySettings = {
        hooks: {
          SessionStart: legacyHookType('session-start'),
          SessionEnd: legacyHookType('session-end'),
          UserPromptSubmit: legacyHookType('user-prompt-submit'),
          PreToolUse: legacyHookType('pre-tool-use'),
          PostToolUse: legacyHookType('post-tool-use', '*'),
          Stop: legacyHookType('stop'),
          PreCompact: legacyHookType('pre-compact'),
          PostCompact: legacyHookType('post-compact'),
        },
        statusLine: { type: 'command', command: `${devHooksPath}/statusline` },
      }
      await writeFile(settingsPath, JSON.stringify(legacySettings, null, 2))

      const result = await handleDevModeCommand('enable', tempDir, logger, stdout)

      expect(result.exitCode).toBe(0)
      // Must top up, not report a no-op — the legacy install is genuinely incomplete.
      expect(stdout.data).not.toContain('already enabled')

      const content = await readFile(settingsPath, 'utf-8')
      const settings = JSON.parse(content)

      expect(settings.hooks.SubagentStart[0].hooks[0].command).toContain('dev-sidekick/subagent-start')
      expect(settings.hooks.SubagentStop[0].hooks[0].command).toContain('dev-sidekick/subagent-stop')
      // Pre-existing hooks are preserved untouched, not duplicated.
      expect(settings.hooks.SessionStart).toHaveLength(1)
      expect(settings.hooks.PostToolUse).toHaveLength(1)
    })

    test('re-enabling a fully up-to-date install still reports already enabled', async () => {
      await handleDevModeCommand('enable', tempDir, logger, stdout)
      stdout.data = ''

      const result = await handleDevModeCommand('enable', tempDir, logger, stdout)

      expect(result.exitCode).toBe(0)
      expect(stdout.data).toContain('already enabled')
    })

    // A Claude Code hook entry may hold more than one hook in its `hooks` array —
    // e.g. after another tool's hook is merged into the same entry. The dev-sidekick
    // hook is then not necessarily at index 0. enable must recognise it there,
    // exactly as isDevModeEnabled/doDisable/doStatus already do.
    test('recognises an installed dev hook that is not first in its entry (no re-install)', async () => {
      const settingsPath = path.join(tempDir, '.claude', 'settings.local.json')

      // Derive the fixture from a real install so it tracks HOOK_CONFIG automatically.
      await handleDevModeCommand('enable', tempDir, logger, stdout)
      const installed = JSON.parse(await readFile(settingsPath, 'utf-8')) as {
        hooks: Record<string, HookEntryFixture[]>
      }

      // Push every dev hook behind a co-located foreign hook in the same entry.
      for (const entries of Object.values(installed.hooks)) {
        for (const entry of entries) {
          entry.hooks.unshift({ type: 'command', command: 'echo other-tool' })
        }
      }
      await writeFile(settingsPath, JSON.stringify(installed, null, 2))
      const before = await readFile(settingsPath, 'utf-8')
      stdout.data = ''

      const result = await handleDevModeCommand('enable', tempDir, logger, stdout)

      expect(result.exitCode).toBe(0)
      expect(stdout.data).toContain('already enabled')
      // Short-circuited before any write: byte-identical, no duplicate appended.
      expect(await readFile(settingsPath, 'utf-8')).toBe(before)

      const after = JSON.parse(await readFile(settingsPath, 'utf-8'))
      expect(after.hooks.SessionStart).toHaveLength(1)
      expect(after.hooks.SessionStart[0].hooks).toHaveLength(2)
    })

    test('does not duplicate a non-first dev hook while topping up a partial install', async () => {
      const settingsPath = path.join(tempDir, '.claude', 'settings.local.json')
      const devHooksPath = '$CLAUDE_PROJECT_DIR/scripts/dev-sidekick'
      const foreignHook = { type: 'command', command: 'echo other-tool' }
      const devSessionStart = { type: 'command', command: `${devHooksPath}/session-start` }

      // Only SessionStart is wired, and its dev hook sits second in the entry.
      // Every other hook type is missing, so enable takes the top-up path rather
      // than the "already enabled" short-circuit — exercising hasHookEntry's
      // other call site.
      await writeFile(
        settingsPath,
        JSON.stringify({ hooks: { SessionStart: [{ hooks: [foreignHook, devSessionStart] }] } }, null, 2)
      )

      const first = await handleDevModeCommand('enable', tempDir, logger, stdout)
      expect(first.exitCode).toBe(0)
      // Idempotent under this entry shape too: a second run must not drift.
      const second = await handleDevModeCommand('enable', tempDir, logger, stdout)
      expect(second.exitCode).toBe(0)

      const settings = JSON.parse(await readFile(settingsPath, 'utf-8'))

      // The pre-existing entry is left exactly as it was — not duplicated, not reordered.
      expect(settings.hooks.SessionStart).toHaveLength(1)
      expect(settings.hooks.SessionStart[0].hooks).toEqual([foreignHook, devSessionStart])
      // Genuinely missing hooks were still added.
      expect(settings.hooks.SubagentStart).toHaveLength(1)
      expect(settings.hooks.SubagentStart[0].hooks[0].command).toBe(`${devHooksPath}/subagent-start`)
    })

    // A matcher decides which events a hook fires on, so an install carrying the
    // right command under the wrong matcher is not a complete install — it is a
    // hook wired to the wrong semantics. Completeness must be judged on both.
    test('repairs a dev hook installed under a stale matcher instead of judging it complete', async () => {
      const settingsPath = path.join(tempDir, '.claude', 'settings.local.json')

      // Start from a real install, then drift two matchers in opposite
      // directions: PostToolUse narrowed away from hooks.json's "*", and
      // SessionStart given a matcher hooks.json does not declare at all.
      await handleDevModeCommand('enable', tempDir, logger, stdout)
      const installed = JSON.parse(await readFile(settingsPath, 'utf-8'))
      installed.hooks.PostToolUse[0].matcher = 'Bash'
      installed.hooks.SessionStart[0].matcher = '*'
      await writeFile(settingsPath, JSON.stringify(installed, null, 2))
      stdout.data = ''

      const result = await handleDevModeCommand('enable', tempDir, logger, stdout)

      expect(result.exitCode).toBe(0)
      expect(stdout.data).not.toContain('already enabled')

      const settings = JSON.parse(await readFile(settingsPath, 'utf-8'))

      // Corrected in place — one entry per type, no second copy of the command
      // stranded under the stale matcher.
      expect(settings.hooks.PostToolUse).toHaveLength(1)
      expect(settings.hooks.PostToolUse[0].matcher).toBe('*')
      expect(settings.hooks.PostToolUse[0].hooks).toEqual([
        { type: 'command', command: `${DEV_HOOKS_PATH}/post-tool-use` },
      ])

      expect(settings.hooks.SessionStart).toHaveLength(1)
      expect(settings.hooks.SessionStart[0].matcher).toBeUndefined()
      expect(settings.hooks.SessionStart[0].hooks).toEqual([
        { type: 'command', command: `${DEV_HOOKS_PATH}/session-start` },
      ])

      // The repaired install is now genuinely complete by the same predicate.
      stdout.data = ''
      await handleDevModeCommand('enable', tempDir, logger, stdout)
      expect(stdout.data).toContain('already enabled')
    })

    test('a no-op enable writes no settings backup', async () => {
      const backupCount = async (): Promise<number> =>
        (await readdir(path.join(tempDir, '.claude'))).filter((f) => f.startsWith('settings.local.json.backup.')).length

      // The first enable creates settings.local.json, so there is nothing to
      // back up yet — any backup on disk afterwards came from the second run.
      await handleDevModeCommand('enable', tempDir, logger, stdout)
      expect(await backupCount()).toBe(0)
      stdout.data = ''

      const result = await handleDevModeCommand('enable', tempDir, logger, stdout)

      expect(result.exitCode).toBe(0)
      expect(stdout.data).toContain('already enabled')
      expect(await backupCount()).toBe(0)
    })

    test('an enable that changes settings still backs up the previous file', async () => {
      const settingsPath = path.join(tempDir, '.claude', 'settings.local.json')
      const original = JSON.stringify({ permissions: { allow: ['Bash(git:*)'] } }, null, 2)
      await writeFile(settingsPath, original)

      const result = await handleDevModeCommand('enable', tempDir, logger, stdout)

      expect(result.exitCode).toBe(0)
      const backups = (await readdir(path.join(tempDir, '.claude'))).filter((f) =>
        f.startsWith('settings.local.json.backup.')
      )
      expect(backups).toHaveLength(1)
      expect(await readFile(path.join(tempDir, '.claude', backups[0]), 'utf-8')).toBe(original)
    })

    test('sets devMode flag to true in project setup-status.json', async () => {
      const result = await handleDevModeCommand('enable', tempDir, logger, stdout)

      expect(result.exitCode).toBe(0)

      // Check that devMode was set in .sidekick/setup-status.json
      const setupStatusPath = setupStatusPathFor(tempDir)
      const content = await readFile(setupStatusPath, 'utf-8')
      const status = JSON.parse(content)
      expect(status.devMode).toBe(true)
    })

    test('installs gitignore entries during enable', async () => {
      const result = await handleDevModeCommand('enable', tempDir, logger, stdout)

      expect(result.exitCode).toBe(0)

      // Verify .sidekick/.gitignore was created (new format, config-only entries)
      const gitignoreContent = await readFile(path.join(tempDir, '.sidekick', '.gitignore'), 'utf-8')
      expect(gitignoreContent).toContain('.env')
      expect(gitignoreContent).toContain('.env.local')
      expect(gitignoreContent).toContain('*.local.yaml')
    })

    test('gitignore install is idempotent on re-enable', async () => {
      // First enable
      await handleDevModeCommand('enable', tempDir, logger, stdout)
      stdout.data = ''
      // Second enable — gitignore should still exist and not be duplicated
      await handleDevModeCommand('enable', tempDir, logger, stdout)
      const gitignoreContent = await readFile(path.join(tempDir, '.sidekick', '.gitignore'), 'utf-8')
      // The managed header should appear exactly once
      const matches = gitignoreContent.match(/# Sidekick — managed file/g)
      expect(matches).toHaveLength(1)
    })

    test('creates setup-status.json with statusline local and gitignore installed', async () => {
      const result = await handleDevModeCommand('enable', tempDir, logger, stdout)

      expect(result.exitCode).toBe(0)

      const setupStatusPath = setupStatusPathFor(tempDir)
      const content = await readFile(setupStatusPath, 'utf-8')
      const status = JSON.parse(content)
      expect(status.devMode).toBe(true)
      expect(status.statusline).toBe('local')
      expect(status.gitignore).toBe('installed')
    })

    test('copies SKILL.md and transforms npx @scotthamilton77/sidekick to pnpm sidekick', async () => {
      const result = await handleDevModeCommand('enable', tempDir, logger, stdout)

      expect(result.exitCode).toBe(0)

      // Verify the skill was copied and transformed
      const destSkillMd = path.join(tempDir, '.claude', 'skills', 'sidekick-setup', 'SKILL.md')
      const content = await readFile(destSkillMd, 'utf-8')

      // Should have replaced npx @scotthamilton77/sidekick with pnpm sidekick
      expect(content).toContain('pnpm sidekick doctor')
      expect(content).toContain('pnpm sidekick setup --force')
      // Should NOT contain the original npx references
      expect(content).not.toContain('npx @scotthamilton77/sidekick')
    })

    test('copies all plugin skills dynamically, not just sidekick-setup', async () => {
      const result = await handleDevModeCommand('enable', tempDir, logger, stdout)

      expect(result.exitCode).toBe(0)

      // Verify sidekick-personas skill was also copied and transformed
      const destPersonasMd = path.join(tempDir, '.claude', 'skills', 'sidekick-personas', 'SKILL.md')
      const content = await readFile(destPersonasMd, 'utf-8')

      expect(content).toContain('# Sidekick Personas Skill')
      expect(content).toContain('pnpm sidekick persona list')
      expect(content).not.toContain('npx @scotthamilton77/sidekick')
    })

    test('disable removes all dynamically copied plugin skills', async () => {
      // Enable dev-mode to copy skills into .claude/skills/
      const enableResult = await handleDevModeCommand('enable', tempDir, logger, stdout)
      expect(enableResult.exitCode).toBe(0)

      const destSetupSkill = path.join(tempDir, '.claude', 'skills', 'sidekick-setup', 'SKILL.md')
      const destPersonasSkill = path.join(tempDir, '.claude', 'skills', 'sidekick-personas', 'SKILL.md')

      // Sanity-check that both skills exist after enable
      await access(destSetupSkill, constants.F_OK)
      await access(destPersonasSkill, constants.F_OK)

      stdout.data = ''

      // Disable and verify all copied skills are removed
      const disableResult = await handleDevModeCommand('disable', tempDir, logger, stdout)
      expect(disableResult.exitCode).toBe(0)

      await expect(access(destSetupSkill, constants.F_OK)).rejects.toMatchObject({ code: 'ENOENT' })
      await expect(access(destPersonasSkill, constants.F_OK)).rejects.toMatchObject({ code: 'ENOENT' })
    })

    test('updates existing setup-status.json to local statusline and installed gitignore', async () => {
      // Create an existing setup-status.json with different values
      const setupStatusPath = setupStatusPathFor(tempDir)
      await mkdir(path.dirname(setupStatusPath), { recursive: true })
      await writeFile(
        setupStatusPath,
        JSON.stringify({
          version: 1,
          lastUpdatedAt: new Date().toISOString(),
          autoConfigured: true,
          statusline: 'user',
          apiKeys: { OPENROUTER_API_KEY: 'missing', OPENAI_API_KEY: 'missing' },
          gitignore: 'unknown',
          devMode: false,
        })
      )

      const result = await handleDevModeCommand('enable', tempDir, logger, stdout)

      expect(result.exitCode).toBe(0)

      const content = await readFile(setupStatusPath, 'utf-8')
      const status = JSON.parse(content)
      expect(status.devMode).toBe(true)
      expect(status.statusline).toBe('local')
      expect(status.gitignore).toBe('installed')
      // Should preserve autoConfigured
      expect(status.autoConfigured).toBe(true)
    })

    // options.homeDir is dev-mode's only injection point for the user-scoped
    // state root. Every other test lets it default to the mocked os.homedir(),
    // which cannot tell "threaded through" apart from "silently dropped".
    test('enable and disable honour an injected homeDir over the ambient one', async () => {
      const injectedHome = `${homeDir}-injected`
      await mkdir(injectedHome, { recursive: true })
      const injectedStatusPath = path.join(projectStateDir(tempDir, injectedHome), PROJECT_STATUS_FILENAME)

      try {
        const enableResult = await handleDevModeCommand('enable', tempDir, logger, stdout, { homeDir: injectedHome })
        expect(enableResult.exitCode).toBe(0)
        expect(JSON.parse(await readFile(injectedStatusPath, 'utf-8')).devMode).toBe(true)
        // Nothing leaked into the ambient home's project state dir.
        await expect(access(setupStatusPathFor(tempDir), constants.F_OK)).rejects.toMatchObject({ code: 'ENOENT' })

        const disableResult = await handleDevModeCommand('disable', tempDir, logger, stdout, { homeDir: injectedHome })
        expect(disableResult.exitCode).toBe(0)
        expect(JSON.parse(await readFile(injectedStatusPath, 'utf-8')).devMode).toBe(false)
        await expect(access(setupStatusPathFor(tempDir), constants.F_OK)).rejects.toMatchObject({ code: 'ENOENT' })
      } finally {
        await rm(injectedHome, { recursive: true, force: true })
      }
    })
  })

  describe('disable subcommand', () => {
    test('removes dev-sidekick from settings', async () => {
      // First enable
      await handleDevModeCommand('enable', tempDir, logger, stdout)
      stdout.data = ''

      // Then disable
      const result = await handleDevModeCommand('disable', tempDir, logger, stdout)

      expect(result.exitCode).toBe(0)
      // Output says either "removed" or "removing" (when file becomes empty)
      expect(stdout.data).toMatch(/removed|removing/i)

      const settingsPath = path.join(tempDir, '.claude', 'settings.local.json')
      try {
        await access(settingsPath, constants.F_OK)
        // File exists - check hooks are removed
        const content = await readFile(settingsPath, 'utf-8')
        const settings = JSON.parse(content)
        expect(settings.hooks).toBeUndefined()
        expect(settings.statusLine).toBeUndefined()
      } catch {
        // File was deleted (empty settings) - that's also valid
      }
    })

    test('preserves non-hook settings when disabling', async () => {
      // Create settings with permissions and hooks
      const settingsPath = path.join(tempDir, '.claude', 'settings.local.json')
      await writeFile(
        settingsPath,
        JSON.stringify({
          permissions: { allow: ['Bash(git:*)'] },
          hooks: {
            SessionStart: [
              { hooks: [{ type: 'command', command: '$CLAUDE_PROJECT_DIR/scripts/dev-sidekick/session-start' }] },
            ],
          },
          statusLine: { type: 'command', command: '$CLAUDE_PROJECT_DIR/scripts/dev-sidekick/statusline' },
        })
      )

      const result = await handleDevModeCommand('disable', tempDir, logger, stdout)

      expect(result.exitCode).toBe(0)
      const content = await readFile(settingsPath, 'utf-8')
      const settings = JSON.parse(content)
      expect(settings.permissions.allow).toContain('Bash(git:*)')
      expect(settings.hooks).toBeUndefined()
    })

    test('removes SubagentStart and SubagentStop hooks', async () => {
      // First enable
      await handleDevModeCommand('enable', tempDir, logger, stdout)
      stdout.data = ''

      // Then disable
      const result = await handleDevModeCommand('disable', tempDir, logger, stdout)

      expect(result.exitCode).toBe(0)

      const settingsPath = path.join(tempDir, '.claude', 'settings.local.json')
      try {
        await access(settingsPath, constants.F_OK)
        const content = await readFile(settingsPath, 'utf-8')
        const settings = JSON.parse(content)
        expect(settings.hooks?.SubagentStart).toBeUndefined()
        expect(settings.hooks?.SubagentStop).toBeUndefined()
      } catch {
        // File was deleted (empty settings) — also proves removal.
      }
    })

    // Companion to the enable-side non-first-hook tests: status and disable must
    // agree with enable about what "installed" means for a multi-hook entry.
    // The fate of the co-located foreign hook is deliberately left unasserted.
    test('status reports and disable removes a dev hook that is not first in its entry', async () => {
      const settingsPath = path.join(tempDir, '.claude', 'settings.local.json')
      const devHooksPath = '$CLAUDE_PROJECT_DIR/scripts/dev-sidekick'
      await writeFile(
        settingsPath,
        JSON.stringify({
          hooks: {
            SessionStart: [
              {
                hooks: [
                  { type: 'command', command: 'echo other-tool' },
                  { type: 'command', command: `${devHooksPath}/session-start` },
                ],
              },
            ],
          },
        })
      )

      const statusResult = await handleDevModeCommand('status', tempDir, logger, stdout)
      expect(statusResult.exitCode).toBe(0)
      expect(stdout.data).toContain('ENABLED')
      expect(stdout.data).toContain('dev-sidekick/session-start')
      stdout.data = ''

      const disableResult = await handleDevModeCommand('disable', tempDir, logger, stdout)
      expect(disableResult.exitCode).toBe(0)
      expect(stdout.data).not.toMatch(/not currently enabled/i)

      try {
        const content = await readFile(settingsPath, 'utf-8')
        expect(content).not.toContain('dev-sidekick')
      } catch {
        // File removed because nothing was left — also proves removal.
      }
    })

    test('reports not enabled if no hooks', async () => {
      const result = await handleDevModeCommand('disable', tempDir, logger, stdout)

      expect(result.exitCode).toBe(0)
      // When no settings file exists, says "nothing to disable"
      expect(stdout.data).toMatch(/nothing to disable|not currently enabled/i)
    })

    test('sets devMode flag to false in project setup-status.json', async () => {
      // First enable
      await handleDevModeCommand('enable', tempDir, logger, stdout)
      stdout.data = ''

      // Then disable
      const result = await handleDevModeCommand('disable', tempDir, logger, stdout)

      expect(result.exitCode).toBe(0)

      // Check that devMode was set to false in .sidekick/setup-status.json
      const setupStatusPath = setupStatusPathFor(tempDir)
      const content = await readFile(setupStatusPath, 'utf-8')
      const status = JSON.parse(content)
      expect(status.devMode).toBe(false)
    })

    test('removes gitignore entries when no plugin installed', async () => {
      // Enable (installs .sidekick/.gitignore)
      await handleDevModeCommand('enable', tempDir, logger, stdout)
      stdout.data = ''

      // Verify .sidekick/.gitignore exists after enable
      const gitignoreContent = await readFile(path.join(tempDir, '.sidekick', '.gitignore'), 'utf-8')
      expect(gitignoreContent).toContain('.env')

      // Disable
      const result = await handleDevModeCommand('disable', tempDir, logger, stdout)

      expect(result.exitCode).toBe(0)

      // .sidekick/.gitignore should be removed (no plugin — uninstall removes it)
      await expect(readFile(path.join(tempDir, '.sidekick', '.gitignore'), 'utf-8')).rejects.toMatchObject({
        code: 'ENOENT',
      })
    })

    test('preserves gitignore entries when plugin is detected', async () => {
      // Enable (installs gitignore)
      await handleDevModeCommand('enable', tempDir, logger, stdout)
      stdout.data = ''

      // Simulate plugin being detected by setting pluginDetected flag
      const setupStatusPath = setupStatusPathFor(tempDir)
      const status = JSON.parse(await readFile(setupStatusPath, 'utf-8'))
      status.pluginDetected = true
      await writeFile(setupStatusPath, JSON.stringify(status, null, 2))

      // Disable
      const result = await handleDevModeCommand('disable', tempDir, logger, stdout)

      expect(result.exitCode).toBe(0)
      expect(stdout.data).toContain('plugin')

      // .sidekick/.gitignore should be preserved (plugin detected — don't remove gitignore)
      const gitignoreContent = await readFile(path.join(tempDir, '.sidekick', '.gitignore'), 'utf-8')
      expect(gitignoreContent).toContain('.env')
    })

    test('kills running daemon during disable', async () => {
      // Configure DaemonClient mock to report a killed daemon
      const mockKill = vi.fn().mockResolvedValue({ killed: true, pid: 12345 })
      vi.mocked(DaemonClient).mockImplementation(function () {
        return { kill: mockKill } as any
      })

      // Enable first
      await handleDevModeCommand('enable', tempDir, logger, stdout)
      stdout.data = ''

      // Disable
      const result = await handleDevModeCommand('disable', tempDir, logger, stdout)

      expect(result.exitCode).toBe(0)
      expect(mockKill).toHaveBeenCalled()
      expect(stdout.data).toContain('Killed daemon')
      expect(stdout.data).toContain('12345')

      // Restore default mock behavior for other tests
      vi.mocked(DaemonClient).mockImplementation(function () {
        return { kill: vi.fn().mockResolvedValue({ killed: false }) } as any
      })
    })

    test('does not log kill message when no daemon running during disable', async () => {
      // Enable first
      await handleDevModeCommand('enable', tempDir, logger, stdout)
      stdout.data = ''

      // Disable (default mock returns killed: false)
      const result = await handleDevModeCommand('disable', tempDir, logger, stdout)

      expect(result.exitCode).toBe(0)
      expect(stdout.data).not.toContain('Killed daemon')
    })
  })

  describe('status subcommand', () => {
    test('shows disabled when no settings', async () => {
      const result = await handleDevModeCommand('status', tempDir, logger, stdout)

      expect(result.exitCode).toBe(0)
      expect(stdout.data).toContain('Dev-Mode Status')
      expect(stdout.data).toContain('DISABLED')
    })

    test('shows enabled and reports every hook type enable registered', async () => {
      await handleDevModeCommand('enable', tempDir, logger, stdout)
      const settings = JSON.parse(await readFile(path.join(tempDir, '.claude', 'settings.local.json'), 'utf-8'))
      stdout.data = ''

      const result = await handleDevModeCommand('status', tempDir, logger, stdout)

      expect(result.exitCode).toBe(0)
      expect(stdout.data).toContain('ENABLED')
      // Expectations are derived from what enable actually wrote, so a hook type
      // added to HOOK_CONFIG is covered here without editing this test. The
      // "- <type>: " prefix keeps Stop from being satisfied by SubagentStop.
      const hookTypes = Object.keys(settings.hooks)
      expect(hookTypes).toHaveLength(10)
      for (const hookType of hookTypes) {
        expect(stdout.data).toContain(`- ${hookType}: `)
      }
      expect(stdout.data).toContain('- statusLine: ')
    })

    test('shows CLI build status', async () => {
      const result = await handleDevModeCommand('status', tempDir, logger, stdout)

      expect(result.exitCode).toBe(0)
      expect(stdout.data).toContain('CLI build:')
    })

    test('lists every dev hook script', async () => {
      const result = await handleDevModeCommand('status', tempDir, logger, stdout)

      expect(result.exitCode).toBe(0)
      // Leading space anchors each name to its own line: " stop" cannot be
      // satisfied by "subagent-stop".
      for (const hook of DEV_HOOK_SCRIPTS) {
        expect(stdout.data).toContain(` ${hook}`)
      }
    })
  })

  describe('clean subcommand', () => {
    test('truncates log files in the user-scoped project state dir', async () => {
      // Create a log file with content in the redirected state location
      const logPath = path.join(projectStateDir(tempDir), 'logs', 'cli.log')
      await writeFile(logPath, 'some log content\n')

      const result = await handleDevModeCommand('clean', tempDir, logger, stdout, { force: true })

      expect(result.exitCode).toBe(0)
      expect(stdout.data).toContain('Truncated')
      const content = await readFile(logPath, 'utf-8')
      expect(content).toBe('')
    })

    test('cleans state files in the user-scoped project state dir', async () => {
      // Create state files in the redirected state location
      const statePath = path.join(projectStateDir(tempDir), 'state', 'test.json')
      await writeFile(statePath, '{}')

      const result = await handleDevModeCommand('clean', tempDir, logger, stdout, { force: true })

      expect(result.exitCode).toBe(0)
      expect(stdout.data).toContain('state')
      // The redirected state file is removed (cleanStateFolder unlinks contents).
      await expect(access(statePath, constants.F_OK)).rejects.toMatchObject({ code: 'ENOENT' })
    })

    test('shows --force in help', async () => {
      const result = await handleDevModeCommand('help', tempDir, logger, stdout)

      expect(result.exitCode).toBe(0)
      expect(stdout.data).toContain('--force')
      expect(stdout.data).toContain('Skip confirmation prompts')
    })
  })

  describe('clean-all subcommand', () => {
    test('removes logs directory with --force', async () => {
      const result = await handleDevModeCommand('clean-all', tempDir, logger, stdout, { force: true })

      expect(result.exitCode).toBe(0)
      expect(stdout.data).toContain('Removed')
    })

    test('removes sessions directory with --force', async () => {
      // Create sessions dir in the redirected state location
      const sessionsDir = path.join(projectStateDir(tempDir), 'sessions')
      await mkdir(sessionsDir, { recursive: true })
      await mkdir(path.join(sessionsDir, 'session-123'), { recursive: true })

      const result = await handleDevModeCommand('clean-all', tempDir, logger, stdout, { force: true })

      expect(result.exitCode).toBe(0)
      expect(stdout.data).toContain('session')
      expect(stdout.data).toContain('Removed')
      await expect(access(sessionsDir, constants.F_OK)).rejects.toMatchObject({ code: 'ENOENT' })
    })

    test('skips session cleanup without confirmation', async () => {
      // Create sessions dir in the redirected state location
      const sessionsDir = path.join(projectStateDir(tempDir), 'sessions')
      await mkdir(sessionsDir, { recursive: true })
      await mkdir(path.join(sessionsDir, 'session-123'), { recursive: true })

      // Create a mock stdin that immediately closes (simulates non-interactive)
      const { Readable } = await import('node:stream')
      const mockStdin = new Readable({ read() {} })
      mockStdin.push(null) // EOF immediately

      const result = await handleDevModeCommand('clean-all', tempDir, logger, stdout, { stdin: mockStdin })

      expect(result.exitCode).toBe(0)
      expect(stdout.data).toContain('Skipping session cleanup')
    })

    test('removes setup-status.json with --force', async () => {
      // Enable dev-mode first (creates .sidekick/setup-status.json)
      await handleDevModeCommand('enable', tempDir, logger, stdout)
      stdout.data = ''

      // Verify setup-status.json exists
      const setupStatusPath = setupStatusPathFor(tempDir)
      await access(setupStatusPath, constants.F_OK) // throws if not exists

      // Run clean-all
      const result = await handleDevModeCommand('clean-all', tempDir, logger, stdout, { force: true })

      expect(result.exitCode).toBe(0)

      // Verify setup-status.json was removed
      await expect(access(setupStatusPath, constants.F_OK)).rejects.toThrow()
    })
  })

  // Guards dev-mode's hook wiring against packages/sidekick-plugin/hooks/hooks.json —
  // what Claude Code actually invokes for published-plugin users. Drift between the
  // two is silent: the hook simply never fires.
  describe('hook parity with the published plugin manifest', () => {
    const manifestPath = path.join(__dirname, '..', '..', '..', '..', 'sidekick-plugin', 'hooks', 'hooks.json')
    const settingsPathFor = (dir: string): string => path.join(dir, '.claude', 'settings.local.json')

    /**
     * Matcher registered for each hook type, keyed by type. `marker` picks the
     * entry belonging to the side under test (dev script vs published package),
     * so a co-located foreign hook cannot stand in for it. Absent and empty
     * matchers mean the same thing to Claude Code, so both normalise to
     * undefined.
     */
    const matchersFor = (
      hooks: Record<string, HookEntryFixture[]> | undefined,
      marker: string
    ): Record<string, string | undefined> =>
      Object.fromEntries(
        Object.entries(hooks ?? {}).map(([type, entries]) => [
          type,
          entries.find((e) => e.hooks.some((h) => h.command.includes(marker)))?.matcher || undefined,
        ])
      )

    test('every hook type registered by dev-mode enable matches hooks.json, and vice versa', async () => {
      const result = await handleDevModeCommand('enable', tempDir, logger, stdout)
      expect(result.exitCode).toBe(0)

      const settings = JSON.parse(await readFile(settingsPathFor(tempDir), 'utf-8'))
      const devModeHookTypes = new Set(Object.keys(settings.hooks ?? {}))

      const manifest = JSON.parse(await readFile(manifestPath, 'utf-8'))
      const manifestHookTypes = new Set(Object.keys(manifest.hooks ?? {}))

      expect(devModeHookTypes).toEqual(manifestHookTypes)

      // The statusline is a settings-file concern and only a settings-file
      // concern: Claude Code accepts only `hooks` and `modules` in a plugin's
      // hooks.json, so a statusLine there is silently ignored. Dev-mode registers one in
      // settings.local.json; the manifest must not grow one.
      expect(settings.statusLine).toBeDefined()
      expect(manifest.statusLine).toBeUndefined()
    })

    // Agreeing on which hook types exist is not enough: a hook registered under
    // the wrong matcher fires on a different set of events than the published
    // plugin's, which is the same drift one level down.
    test('every hook type registers the same matcher as hooks.json', async () => {
      const result = await handleDevModeCommand('enable', tempDir, logger, stdout)
      expect(result.exitCode).toBe(0)

      const settings = JSON.parse(await readFile(settingsPathFor(tempDir), 'utf-8'))
      const manifest = JSON.parse(await readFile(manifestPath, 'utf-8'))

      const devModeMatchers = matchersFor(settings.hooks, 'dev-sidekick')
      const manifestMatchers = matchersFor(manifest.hooks, '@scotthamilton77/sidekick')

      expect(devModeMatchers).toEqual(manifestMatchers)
      // Guard the guard: an all-undefined map would pass the comparison above
      // while asserting nothing about the matchers that actually matter.
      expect(devModeMatchers.PostToolUse).toBe('*')
      expect(devModeMatchers.SubagentStart).toBe('*')
      expect(devModeMatchers.SubagentStop).toBe('*')
    })
  })
})
