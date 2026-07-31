/**
 * Explaining hidden-project suppression to a user with a custom statusline format.
 *
 * Hiding a project blanks {personaName}, {title}, {summary} and {logs}. The only
 * thing on the rendered line that says so is the {hidden} token — and that token
 * lives in the two BUNDLED default formats. Overriding `format:` is the
 * statusline's primary documented customisation, so a user who has done it loses
 * four tokens with nothing on screen to explain it.
 *
 * Sidekick does not fix that by editing the user's format string: overriding an
 * explicit configuration in order to apologise for overriding an explicit
 * configuration is the same surprise twice. The explanation travels a channel a
 * custom format cannot swallow. This file pins the condition being detected and
 * the fact that the channel fires.
 *
 * @see packages/sidekick-cli/src/commands/statusline.ts
 * @see formatShowsHiddenAffordance in packages/feature-statusline/src/formatter.ts
 */
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Writable } from 'node:stream'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Mock } from 'vitest'

import { createAssetResolver, createConfigService, getDefaultAssetsDir } from '@sidekick/core'
import { handleStatuslineCommand } from '../../commands/statusline.js'

/** Substring identifying the advisory. Matching the message, not the level. */
const ADVISORY = 'unexplained by the configured statusline format'

/** A format a user might plausibly write. Note: no {hidden}. */
const CUSTOM_FORMAT_WITHOUT_TOKEN = '{model} | {tokenPercentageActual} | {cwd}'

class CollectingWritable extends Writable {
  data = ''
  _write(chunk: Buffer, _e: BufferEncoding, cb: (err?: Error | null) => void): void {
    this.data += chunk.toString()
    cb()
  }
}

/**
 * A Logger whose methods are still Mocks — `advisoryFired()` below reads
 * `.mock.calls`, which `Logger` does not expose.
 */
type FakeLogger = Record<'trace' | 'debug' | 'info' | 'warn' | 'error' | 'fatal' | 'child', Mock>

function createFakeLogger(): FakeLogger {
  return {
    trace: vi.fn(),
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    fatal: vi.fn(),
    child: vi.fn(),
  }
}

describe('hidden-project suppression the statusline cannot explain', () => {
  let tmpRoot: string
  let homeDir: string
  let projectRoot: string
  let logger: ReturnType<typeof createFakeLogger>

  function hideThisProject(): void {
    mkdirSync(join(homeDir, '.sidekick'), { recursive: true })
    writeFileSync(join(homeDir, '.sidekick', 'hidden-projects.yaml'), `hidden:\n  - "${projectRoot}"\n`)
  }

  function setUserStatuslineFormat(format: string): void {
    mkdirSync(join(homeDir, '.sidekick'), { recursive: true })
    writeFileSync(join(homeDir, '.sidekick', 'features.yaml'), `statusline:\n  settings:\n    format: "${format}"\n`)
  }

  /** Real asset cascade + real config cascade, exactly as the CLI builds them. */
  function realConfigService(): ReturnType<typeof createConfigService> {
    const assets = createAssetResolver({
      defaultAssetsDir: getDefaultAssetsDir(),
      projectRoot,
      homeDir,
    })
    return createConfigService({ projectRoot, homeDir, assets })
  }

  async function renderStatusline(): Promise<string> {
    const stdout = new CollectingWritable()
    const assets = createAssetResolver({
      defaultAssetsDir: getDefaultAssetsDir(),
      projectRoot,
      homeDir,
    })
    await handleStatuslineCommand(projectRoot, logger as never, stdout, {
      // 'current' skips the persona-file poll, which is not what this file tests.
      sessionId: 'current',
      configService: realConfigService(),
      assets,
      homeDir,
    })
    return stdout.data
  }

  /** Did the advisory fire? Checked across every level so the test is not level-coupled. */
  function advisoryFired(): boolean {
    const calls = [...logger.info.mock.calls, ...logger.warn.mock.calls, ...logger.debug.mock.calls]
    return JSON.stringify(calls).includes(ADVISORY)
  }

  beforeEach(() => {
    tmpRoot = realpathSync.native(mkdtempSync(join(tmpdir(), 'sk-hidden-statusline-')))
    homeDir = join(tmpRoot, 'home')
    projectRoot = join(tmpRoot, 'client-repo')
    mkdirSync(homeDir, { recursive: true })
    mkdirSync(projectRoot, { recursive: true })
    logger = createFakeLogger()
  })

  afterEach(() => {
    rmSync(tmpRoot, { recursive: true, force: true })
    vi.restoreAllMocks()
  })

  it('fires the advisory when the project is hidden and the user format drops {hidden}', async () => {
    hideThisProject()
    setUserStatuslineFormat(CUSTOM_FORMAT_WITHOUT_TOKEN)

    const rendered = await renderStatusline()

    expect(advisoryFired()).toBe(true)
    // The premise: nothing on the rendered line says "hidden".
    expect(rendered).not.toContain('hidden')
  })

  it('names the remedy and the tokens that went missing', async () => {
    hideThisProject()
    setUserStatuslineFormat(CUSTOM_FORMAT_WITHOUT_TOKEN)

    await renderStatusline()

    const serialised = JSON.stringify(logger.info.mock.calls)
    expect(serialised).toContain('{hidden}')
    expect(serialised).toContain('features.statusline.settings.format')
    for (const token of ['personaName', 'title', 'summary', 'logs']) {
      expect(serialised, `token ${token}`).toContain(token)
    }
  })

  it('stays silent for a hidden project on the bundled default format', async () => {
    // Same code path, one variable changed: no user override at all. This is
    // what proves the advisory keys on the FORMAT and not merely on hiding —
    // and it pins statusline.defaults.yaml as carrying the token, since that is
    // the format the cascade resolves here.
    hideThisProject()

    await renderStatusline()

    expect(advisoryFired()).toBe(false)
  })

  it('the bundled YAML default really does carry the token', async () => {
    // Direct statement of what the previous test relies on, so a regression in
    // the shipped default fails with a legible message rather than by making
    // the advisory silently correct.
    const { formatShowsHiddenAffordance } = await import('@sidekick/feature-statusline')
    const resolved = realConfigService().getFeature<{ format?: string }>('statusline').settings.format

    expect(resolved).toBeTypeOf('string')
    expect(formatShowsHiddenAffordance(resolved!)).toBe(true)
  })

  it('stays silent when the project is NOT hidden, custom format or not', async () => {
    setUserStatuslineFormat(CUSTOM_FORMAT_WITHOUT_TOKEN)

    await renderStatusline()

    expect(advisoryFired()).toBe(false)
  })

  it('does not rewrite the user format to explain itself', async () => {
    // The constraint this whole design exists to respect: the configured format
    // is rendered as written, hidden or not.
    hideThisProject()
    setUserStatuslineFormat(CUSTOM_FORMAT_WITHOUT_TOKEN)

    const rendered = await renderStatusline()

    // {model} is the first token in the custom format; nothing was prepended.
    expect(rendered.trimStart().startsWith('|')).toBe(false)
    expect(rendered).not.toContain('hidden')
  })
})
