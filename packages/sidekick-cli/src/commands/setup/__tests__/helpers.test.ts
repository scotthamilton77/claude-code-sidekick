/**
 * Tests for helpers.ts — shared setup helper functions.
 */

import { describe, it, expect, beforeEach } from 'vitest'
import * as os from 'node:os'
import * as path from 'node:path'
import * as fs from 'node:fs/promises'
import { classifyStatusLine, configureStatusline, removeStatusline } from '../helpers.js'
import { readSettingsFile, writeSettingsFile } from '../../../utils/settings.js'

describe('classifyStatusLine', () => {
  it('returns "none" when existing is undefined', () => {
    expect(classifyStatusLine(undefined)).toBe('none')
  })

  it('returns "none" when existing has no command', () => {
    expect(classifyStatusLine({})).toBe('none')
  })

  it('returns "dev-mode" when command includes dev-sidekick', () => {
    expect(classifyStatusLine({ command: '/path/to/dev-sidekick statusline' })).toBe('dev-mode')
  })

  it('returns "sidekick" when command includes @scotthamilton77/sidekick', () => {
    expect(
      classifyStatusLine({ command: 'npx @scotthamilton77/sidekick statusline --project-dir=$CLAUDE_PROJECT_DIR' })
    ).toBe('sidekick')
  })

  it('returns "sidekick" when command includes "sidekick statusline"', () => {
    expect(classifyStatusLine({ command: 'sidekick statusline --some-flag' })).toBe('sidekick')
  })

  it('returns "foreign" when command is unrecognized', () => {
    expect(classifyStatusLine({ command: 'some-other-tool statusline' })).toBe('foreign')
  })
})

describe('configureStatusline detection', () => {
  let dir: string
  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'sl-'))
  })

  it('does not overwrite a foreign statusline (returns "foreign")', async () => {
    const p = path.join(dir, 'settings.json')
    await writeSettingsFile(p, { statusLine: { type: 'command', command: '~/me.sh' } })
    const result = await configureStatusline(p)
    expect(result).toBe('foreign')
    const after = await readSettingsFile(p)
    expect((after.statusLine as { command: string }).command).toBe('~/me.sh')
  })

  it('writes when none present (returns "written")', async () => {
    const p = path.join(dir, 'settings.json')
    expect(await configureStatusline(p)).toBe('written')
    const after = await readSettingsFile(p)
    expect((after.statusLine as { command: string }).command).toContain('@scotthamilton77/sidekick')
  })

  it('removeStatusline removes only sidekick entry', async () => {
    const p = path.join(dir, 'settings.json')
    await writeSettingsFile(p, {
      statusLine: { type: 'command', command: 'npx @scotthamilton77/sidekick statusline' },
      other: 1,
    })
    expect(await removeStatusline(p)).toBe('removed')
    const after = await readSettingsFile(p)
    expect(after.statusLine).toBeUndefined()
    expect(after.other).toBe(1)
  })

  it('removeStatusline leaves a foreign entry', async () => {
    const p = path.join(dir, 'settings.json')
    await writeSettingsFile(p, { statusLine: { type: 'command', command: '~/me.sh' } })
    expect(await removeStatusline(p)).toBe('foreign')
    const after = await readSettingsFile(p)
    expect((after.statusLine as { command: string }).command).toBe('~/me.sh')
  })
})
