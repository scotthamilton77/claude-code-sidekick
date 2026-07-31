/**
 * Tests that doctor reports the user's EFFECTIVE configuration.
 *
 * Deliberately UNMOCKED at `configGet`, which is the entire point. The sibling
 * suite (doctor.test.ts) replaces `configGet` with a stub, so it asserts on
 * whatever the stub was told to return — and therefore could not see that the
 * real call threw for every user on every run, because it was made without an
 * `AssetResolver` and `loadConfig` cannot validate a config it has no bundled
 * defaults for. A bare `catch` turned that into a silent fallback to defaults:
 * doctor told users who had disabled snarky messages that snarky was on.
 *
 * These tests therefore run the REAL config cascade against a real temp home
 * and temp project, driven by real YAML files on disk. Only a test that lets
 * the read actually happen can tell a working read from a swallowed throw.
 *
 * @see sidekick-bva9
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { PassThrough } from 'node:stream'
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createFakeLogger } from '@sidekick/testing-fixtures'
import type { MockedLogger } from '@sidekick/testing-fixtures'

import { runDoctor } from '../doctor.js'

function createStdout(): { stdout: NodeJS.WritableStream; getOutput: () => string } {
  const chunks: Buffer[] = []
  const stdout = new PassThrough()
  stdout.on('data', (chunk: Buffer) => chunks.push(chunk))
  return { stdout, getOutput: () => Buffer.concat(chunks).toString() }
}

describe('doctor session-summary check — effective config', () => {
  let logger: MockedLogger
  let tmpProject: string
  let tmpHome: string
  let savedClaudeConfigDir: string | undefined

  beforeEach(async () => {
    logger = createFakeLogger()
    tmpProject = await mkdtemp(join(tmpdir(), 'sk-doctor-effcfg-project-'))
    tmpHome = await mkdtemp(join(tmpdir(), 'sk-doctor-effcfg-home-'))
    await mkdir(join(tmpHome, '.sidekick'), { recursive: true })
    await mkdir(join(tmpProject, '.sidekick'), { recursive: true })

    // claudeConfigDir() honours CLAUDE_CONFIG_DIR ahead of the injected home,
    // so an ambient value would let the developer's REAL ~/.claude influence
    // the statusline probe these tests run through.
    savedClaudeConfigDir = process.env.CLAUDE_CONFIG_DIR
    delete process.env.CLAUDE_CONFIG_DIR
  })

  afterEach(async () => {
    if (savedClaudeConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR
    else process.env.CLAUDE_CONFIG_DIR = savedClaudeConfigDir
    await rm(tmpProject, { recursive: true, force: true })
    await rm(tmpHome, { recursive: true, force: true })
  })

  /** Every toggle inverted from its bundled default, so nothing can coincide. */
  const NON_DEFAULT_FEATURES_YAML = [
    'session-summary:',
    '  enabled: true',
    '  settings:',
    '    snarkyMessages: false', // default: true
    '    resumeMessages: true', // default: false
    '    gateMessagesOnStatusline: false', // default: true
    '',
  ].join('\n')

  it('reports the user-scope values, not the bundled defaults', async () => {
    await writeFile(join(tmpHome, '.sidekick', 'features.yaml'), NON_DEFAULT_FEATURES_YAML)

    const { stdout, getOutput } = createStdout()
    await runDoctor(tmpProject, logger, stdout, { homeDir: tmpHome, only: 'session-summary' })
    const output = getOutput()

    expect(output).toContain('snarky ✗')
    expect(output).toContain('resume ✓')
    // The defaults line, verbatim — what the bug printed for everyone.
    expect(output).not.toContain('snarky ✓  resume ✗')
    // gateMessagesOnStatusline: false was read too, so nothing is suppressed.
    expect(output).not.toContain('SUPPRESSED')
  })

  it('reports the project-scope values, not the bundled defaults (dual-scope)', async () => {
    await writeFile(join(tmpProject, '.sidekick', 'features.yaml'), NON_DEFAULT_FEATURES_YAML)

    const { stdout, getOutput } = createStdout()
    await runDoctor(tmpProject, logger, stdout, { homeDir: tmpHome, only: 'session-summary' })
    const output = getOutput()

    expect(output).toContain('snarky ✗')
    expect(output).toContain('resume ✓')
    expect(output).not.toContain('snarky ✓  resume ✗')
  })

  it('lets project scope override user scope', async () => {
    await writeFile(join(tmpHome, '.sidekick', 'features.yaml'), NON_DEFAULT_FEATURES_YAML)
    await writeFile(
      join(tmpProject, '.sidekick', 'features.yaml'),
      'session-summary:\n  settings:\n    snarkyMessages: true\n'
    )

    const { stdout, getOutput } = createStdout()
    await runDoctor(tmpProject, logger, stdout, { homeDir: tmpHome, only: 'session-summary' })
    const output = getOutput()

    // Project wins on the key it sets; user scope still supplies the rest.
    expect(output).toContain('snarky ✓')
    expect(output).toContain('resume ✓')
  })

  it('reports the master switch from config when the feature is disabled', async () => {
    await writeFile(join(tmpHome, '.sidekick', 'features.yaml'), 'session-summary:\n  enabled: false\n')

    const { stdout, getOutput } = createStdout()
    await runDoctor(tmpProject, logger, stdout, { homeDir: tmpHome, only: 'session-summary' })

    expect(getOutput()).toContain('Session insights: disabled (reminders-only)')
  })

  it('still reports defaults on a genuinely fresh install with no config', async () => {
    // No features.yaml at either scope. Defaults are the CORRECT answer here —
    // the bug was reporting them when they were not.
    const { stdout, getOutput } = createStdout()
    await runDoctor(tmpProject, logger, stdout, { homeDir: tmpHome, only: 'session-summary' })
    const output = getOutput()

    expect(output).toContain('snarky ✓')
    expect(output).toContain('resume ✗')
    expect(output).not.toContain('could not be read')
  })

  it('says so loudly when the config cannot be read, instead of masquerading as defaults', async () => {
    // Wrong type for a real key: this is what a config that will not load looks
    // like. Sidekick itself fails the same way, so the feature is not running.
    await writeFile(join(tmpHome, '.sidekick', 'features.yaml'), 'session-summary:\n  enabled: "yes please"\n')

    const { stdout, getOutput } = createStdout()
    const result = await runDoctor(tmpProject, logger, stdout, { homeDir: tmpHome, only: 'session-summary' })
    const output = getOutput()

    expect(output).toContain('configuration could not be read')
    expect(output).toContain('UNKNOWN, not defaults')
    // Names the offending key, so the user can act without guessing.
    expect(output).toContain('features.session-summary.enabled')
    // No toggle report at all — an unreadable config has no state to report.
    expect(output).not.toContain('snarky')
    // Visible in the log as well as on stdout, and doctor still exits cleanly.
    expect(logger.error).toHaveBeenCalled()
    expect(result.exitCode).toBe(0)
  })

  it('keeps other checks running when the config is unreadable', async () => {
    await writeFile(join(tmpHome, '.sidekick', 'features.yaml'), 'session-summary:\n  enabled: "yes please"\n')

    const { stdout, getOutput } = createStdout()
    await runDoctor(tmpProject, logger, stdout, { homeDir: tmpHome, only: 'session-summary,hidden' })
    const output = getOutput()

    expect(output).toContain('configuration could not be read')
    expect(output).toContain('Hidden: no')
  })
})
