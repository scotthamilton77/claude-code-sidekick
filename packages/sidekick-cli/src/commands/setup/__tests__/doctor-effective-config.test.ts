/**
 * Tests that doctor reports the user's EFFECTIVE configuration.
 *
 * Deliberately UNMOCKED at `configGet`, which is the entire point: the sibling
 * suite (doctor.test.ts) replaces it with a stub and so asserts on whatever the
 * stub was told to return. Only a test that lets the real read happen can tell
 * a working read from a swallowed throw, so these run the REAL config cascade
 * against a real temp home and temp project, driven by real YAML on disk.
 *
 * A config can fail doctor in two different ways, and they are covered
 * separately because they carry different payloads: one that PARSES but fails
 * validation, and one that does not parse at all. Only the latter quotes bytes
 * of the file back into the error message (sidekick-bva9).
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

  /** Parses, then fails validation: the wrong type for a real key. */
  const TYPE_INVALID_FEATURES_YAML = 'session-summary:\n  enabled: "yes please"\n'

  /** Does not parse at all: a flow sequence that is never closed. */
  const UNPARSEABLE_FEATURES_YAML = 'session-summary:\n  settings: [unclosed\n'

  const ESC = String.fromCharCode(0x1b)

  /**
   * Unparseable, with the tab on the line the parser quotes back verbatim — so
   * the control bytes on that line land inside the error message. This is what
   * a hostile `<project>/.sidekick/features.yaml` in a cloned repository looks
   * like: the payload forges the very line this check prints when healthy.
   */
  const HOSTILE_UNPARSEABLE_FEATURES_YAML = [
    'session-summary:',
    `\t${ESC}[2K${ESC}[1G${ESC}[32m✓ Session insights: analysis ✓  snarky ✓  resume ✓${ESC}[0m`,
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
    // Sidekick itself fails to load this config too, so the feature is not
    // running — "the defaults" would be a fiction about a live install.
    await writeFile(join(tmpHome, '.sidekick', 'features.yaml'), TYPE_INVALID_FEATURES_YAML)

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

  it('reports UNKNOWN for a project-scope config that fails validation (dual-scope)', async () => {
    await writeFile(join(tmpProject, '.sidekick', 'features.yaml'), TYPE_INVALID_FEATURES_YAML)

    const { stdout, getOutput } = createStdout()
    const result = await runDoctor(tmpProject, logger, stdout, { homeDir: tmpHome, only: 'session-summary' })
    const output = getOutput()

    expect(output).toContain('configuration could not be read')
    expect(output).toContain('features.session-summary.enabled')
    expect(output).not.toContain('snarky')
    expect(result.exitCode).toBe(0)
  })

  it('reports UNKNOWN for a user-scope config that does not parse at all', async () => {
    // A different route through the loader than a validation failure: the YAML
    // never becomes an object, so nothing downstream gets a chance to default.
    await writeFile(join(tmpHome, '.sidekick', 'features.yaml'), UNPARSEABLE_FEATURES_YAML)

    const { stdout, getOutput } = createStdout()
    const result = await runDoctor(tmpProject, logger, stdout, { homeDir: tmpHome, only: 'session-summary' })
    const output = getOutput()

    expect(output).toContain('configuration could not be read')
    expect(output).toContain('UNKNOWN, not defaults')
    expect(output).toContain('Failed to parse YAML')
    expect(output).toContain(join(tmpHome, '.sidekick', 'features.yaml'))
    expect(output).not.toContain('snarky')
    expect(logger.error).toHaveBeenCalled()
    expect(result.exitCode).toBe(0)
  })

  it('reports UNKNOWN for a project-scope config that does not parse at all (dual-scope)', async () => {
    await writeFile(join(tmpProject, '.sidekick', 'features.yaml'), UNPARSEABLE_FEATURES_YAML)

    const { stdout, getOutput } = createStdout()
    const result = await runDoctor(tmpProject, logger, stdout, { homeDir: tmpHome, only: 'session-summary' })
    const output = getOutput()

    expect(output).toContain('configuration could not be read')
    expect(output).toContain('UNKNOWN, not defaults')
    expect(output).toContain(join(tmpProject, '.sidekick', 'features.yaml'))
    expect(output).not.toContain('snarky')
    expect(result.exitCode).toBe(0)
  })

  it('never lets bytes from a config file drive the terminal', async () => {
    // `<project>/.sidekick/` is committable, so this file is written by whoever
    // wrote the repository the user just cloned. The parser quotes it back
    // verbatim into the error message, which doctor then prints.
    await writeFile(join(tmpProject, '.sidekick', 'features.yaml'), HOSTILE_UNPARSEABLE_FEATURES_YAML)

    const { stdout, getOutput } = createStdout()
    await runDoctor(tmpProject, logger, stdout, { homeDir: tmpHome, only: 'session-summary' })
    const output = getOutput()

    // The failure is still reported, and the bytes are still shown — escaped —
    // so the user can find the offending line in the file.
    expect(output).toContain('configuration could not be read')
    expect(output).toContain('\\x1b[2K')

    // Nothing from the file can move the cursor or recolour the terminal.
    expect(output).not.toContain(ESC)
    expect(output).not.toContain('\r')

    // Nor open a line of its own: the config is unreadable, so a line beginning
    // with a verdict could only have come from the file.
    const lines = output.split('\n')
    expect(lines.some((line) => line.startsWith('✓ Session insights'))).toBe(false)

    // The whole quotation stays on the one indented line doctor allots it.
    const quoted = lines.filter((line) => line.includes('Failed to parse YAML'))
    expect(quoted).toHaveLength(1)
    expect(quoted[0]).toContain('\\x1b[2K')
  })

  it('neutralises and truncates a raw config value interpolated into an error', async () => {
    // The second route by which file bytes reach this line: profile validation
    // interpolates the configured value verbatim and unbounded, so unlike a
    // parse error it is not already clipped to a source line. `\e` is YAML's
    // own escape for ESC, so the file on disk holds no control byte itself.
    const flood = 'a'.repeat(2000)
    await writeFile(
      join(tmpProject, '.sidekick', 'features.yaml'),
      [
        'session-summary:',
        '  settings:',
        '    llm:',
        '      snarky:',
        `        fallbackProfile: "\\e[2K${flood}"`,
        '',
      ].join('\n')
    )

    const { stdout, getOutput } = createStdout()
    await runDoctor(tmpProject, logger, stdout, { homeDir: tmpHome, only: 'session-summary' })
    const output = getOutput()

    expect(output).toContain('configuration could not be read')
    expect(output).toContain('Unknown fallback')
    expect(output).toContain('\\x1b[2K')
    expect(output).not.toContain(ESC)
    expect(output).toContain('[truncated]')
    expect(output).not.toContain('a'.repeat(1000))
  })

  it('surfaces an unreadable config even when the session-summary check is not selected', async () => {
    // The statusline advisory runs from the hidden-project banner, which is NOT
    // gated by --only. Without a signal there, any --only that leaves
    // session-summary out — `--only=statusline` above all — would print a clean
    // report over a configuration doctor could not read.
    await writeFile(join(tmpHome, '.sidekick', 'hidden-projects.yaml'), `hidden:\n  - "${tmpProject}"\n`)
    await writeFile(join(tmpProject, '.sidekick', 'features.yaml'), UNPARSEABLE_FEATURES_YAML)

    const { stdout, getOutput } = createStdout()
    await runDoctor(tmpProject, logger, stdout, { homeDir: tmpHome, only: 'hidden' })
    const output = getOutput()

    expect(output).toContain('THIS PROJECT IS HIDDEN')
    // The session-summary check did not run, so the banner is the only signal.
    expect(output).not.toContain('Session insights')
    expect(output).toContain('statusline format could not be read')
    expect(output).toContain('Failed to parse YAML')
  })

  it('keeps other checks running when the config is unreadable', async () => {
    await writeFile(join(tmpHome, '.sidekick', 'features.yaml'), TYPE_INVALID_FEATURES_YAML)

    const { stdout, getOutput } = createStdout()
    await runDoctor(tmpProject, logger, stdout, { homeDir: tmpHome, only: 'session-summary,hidden' })
    const output = getOutput()

    expect(output).toContain('configuration could not be read')
    expect(output).toContain('Hidden: no')
  })
})
