/**
 * Config-load diagnostics must survive the CLI bootstrap ordering problem.
 *
 * bootstrapRuntime has to load configuration BEFORE it can build the real
 * logger (level and rotation come from that config), so for a long time it
 * passed no logger at all and every diagnostic the loader emitted was
 * discarded by `options.logger?.warn(...)`. A legacy-named config file is the
 * expensive case: the cascade ignores it outright, so its settings silently
 * have no effect and nothing anywhere says so.
 *
 * These tests deliberately do NOT mock @sidekick/core — the whole point is to
 * exercise the real config loader, the real logger, and the real log file.
 *
 * @see runtime.ts bootstrapRuntime — configBootLogger / drainTo
 */
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { PassThrough } from 'node:stream'
import { describe, expect, test, beforeEach, afterEach } from 'vitest'

import { bootstrapRuntime } from '../runtime'
import { projectStateDir } from '@sidekick/core'

/**
 * Read every log file in the run's log dir. The file destination rotates via
 * pino-roll, which numbers its files (sidekick.1.log), so globbing the
 * directory is more honest than assuming the unrotated name.
 */
function readLogDir(logDir: string): string {
  if (!existsSync(logDir)) return ''
  return readdirSync(logDir)
    .map((f) => readFileSync(join(logDir, f), 'utf8'))
    .join('\n')
}

async function waitForLogContaining(logDir: string, needle: string, timeoutMs = 5000): Promise<string> {
  const deadline = Date.now() + timeoutMs
  let contents = ''
  while (Date.now() < deadline) {
    contents = readLogDir(logDir)
    if (contents.includes(needle)) return contents
    await new Promise((r) => setTimeout(r, 50))
  }
  return contents
}

describe('bootstrapRuntime config diagnostics', () => {
  let projectDir: string
  let homeDir: string
  let stderr: PassThrough

  beforeEach(() => {
    projectDir = mkdtempSync(join(tmpdir(), 'sidekick-cfgdiag-project-'))
    homeDir = mkdtempSync(join(tmpdir(), 'sidekick-cfgdiag-home-'))
    mkdirSync(join(projectDir, '.sidekick'), { recursive: true })
    mkdirSync(join(homeDir, '.sidekick'), { recursive: true })
    stderr = new PassThrough()
    stderr.resume()
  })

  afterEach(() => {
    rmSync(projectDir, { recursive: true, force: true })
    rmSync(homeDir, { recursive: true, force: true })
  })

  test('legacy config filename reaches the CLI log file', async () => {
    const legacyPath = join(projectDir, '.sidekick', 'config.local.yaml')
    writeFileSync(legacyPath, 'development:\n  enabled: true\n')

    const runtime = bootstrapRuntime({
      projectDir,
      homeDir,
      command: 'test',
      enableFileLogging: true,
      stderrSink: stderr,
    })
    await runtime.logger.flush()

    const logDir = join(projectStateDir(projectDir, homeDir), 'logs')
    const contents = await waitForLogContaining(logDir, 'IGNORED')

    expect(contents).toContain('IGNORED')
    expect(contents).toContain(legacyPath)
    expect(contents).toContain('core.local.yaml')

    // Level 40 is pino's `warn` — the diagnostic must not be demoted to debug,
    // or it would be filtered out at the default log level.
    const warnLine = contents
      .split('\n')
      .filter((l) => l.includes('IGNORED'))
      .map((l) => JSON.parse(l) as { level: number; scope: string })[0]
    expect(warnLine.level).toBe(40)
    expect(warnLine.scope).toBe('project')
  })

  test('legacy config filename counts toward the statusline warning indicator', () => {
    writeFileSync(join(projectDir, '.sidekick', 'config.local.yaml'), 'development:\n  enabled: true\n')

    const runtime = bootstrapRuntime({
      projectDir,
      homeDir,
      command: 'test',
      enableFileLogging: false,
      stderrSink: stderr,
    })

    // Proves the record was replayed into the HOOKABLE logger specifically.
    // The loggerFacade path could never satisfy this: it wraps a separate
    // LogManager that the counting hook does not see.
    expect(runtime.getLogCounts().warnings).toBeGreaterThanOrEqual(1)
  })

  test('a clean project logs no legacy warning and no spurious warning count', async () => {
    writeFileSync(join(projectDir, '.sidekick', 'core.local.yaml'), 'development:\n  enabled: true\n')

    const runtime = bootstrapRuntime({
      projectDir,
      homeDir,
      command: 'test',
      enableFileLogging: true,
      stderrSink: stderr,
    })
    await runtime.logger.flush()

    const logDir = join(projectStateDir(projectDir, homeDir), 'logs')
    await waitForLogContaining(logDir, 'Runtime bootstrap complete', 2000)

    expect(readLogDir(logDir)).not.toContain('IGNORED')
    expect(runtime.getLogCounts().warnings).toBe(0)
  })

  test('user-scope legacy filename is reported too', async () => {
    const legacyPath = join(homeDir, '.sidekick', 'config.yaml')
    writeFileSync(legacyPath, 'logging:\n  level: debug\n')

    const runtime = bootstrapRuntime({
      projectDir,
      homeDir,
      command: 'test',
      enableFileLogging: true,
      stderrSink: stderr,
    })
    await runtime.logger.flush()

    const logDir = join(projectStateDir(projectDir, homeDir), 'logs')
    const contents = await waitForLogContaining(logDir, 'IGNORED')

    expect(contents).toContain(legacyPath)
    expect(contents).toContain('core.yaml')
  })
})
