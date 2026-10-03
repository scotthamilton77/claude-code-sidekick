/**
 * The blocking verify-completion reminder tells the agent how to handle a
 * verification step that does not apply to the project. The config snippet it
 * hands out is pulled from the rendered text and run through the real config
 * cascade, so a snippet with a wrong key path fails here.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createAssetResolver, createConfigService } from '@sidekick/core'
import { resolveReminder } from '../reminder-utils'
import { getRemindersConfig, ReminderIds, TOOL_REMINDER_MAP, VerificationToolsMapSchema } from '../types'

const defaultAssetsDir = join(__dirname, '../../../../assets/sidekick')
const CATEGORIES = Object.keys(TOOL_REMINDER_MAP)

function renderVerifyCompletion(assetsRoot: string): string {
  const assets = createAssetResolver({ defaultAssetsDir, projectRoot: assetsRoot, homeDir: assetsRoot })
  const reminder = resolveReminder(ReminderIds.VERIFY_COMPLETION, { assets })
  if (!reminder?.additionalContext) throw new Error('verify-completion did not render')
  return reminder.additionalContext
}

/** The indented YAML block starting at `reminders:`, dedented, up to the next blank line. */
function extractSnippet(text: string): string {
  const lines = text.split('\n')
  const start = lines.findIndex((l) => /^\s*reminders:\s*$/.test(l))
  if (start === -1) throw new Error('no reminders: snippet in rendered text')
  const indent = lines[start].length - lines[start].trimStart().length
  const end = lines.findIndex((l, i) => i > start && l.trim() === '')
  return lines
    .slice(start, end === -1 ? undefined : end)
    .map((l) => l.slice(indent))
    .join('\n')
}

describe('verify-completion not-applicable guidance', () => {
  let root: string
  let projectRoot: string
  let homeDir: string

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'vc-guidance-'))
    projectRoot = join(root, 'project')
    homeDir = join(root, 'home')
    mkdirSync(join(projectRoot, '.sidekick'), { recursive: true })
    mkdirSync(homeDir, { recursive: true })
  })

  afterEach(() => {
    rmSync(root, { recursive: true, force: true })
  })

  it('tells the agent not to fake or self-disable a step, and to get explicit user consent first', () => {
    const text = renderVerifyCompletion(root)

    expect(text).toContain('genuinely does not apply to this project')
    expect(text).toContain('never fake it and never disable it on your own')
    expect(text).toContain('Tell the user which step does not apply and why')
    expect(text).toContain('ask for their explicit consent')
    expect(text).toContain('Only after they agree')
    expect(text).toContain('`.sidekick/features.yaml`')
    expect(text).toContain('`.sidekick/features.local.yaml`')
    expect(extractSnippet(text)).toContain('enabled: false')
  })

  for (const file of ['features.yaml', 'features.local.yaml']) {
    for (const category of CATEGORIES) {
      it(`the rendered snippet in .sidekick/${file} disables only ${category}`, () => {
        const snippet = extractSnippet(renderVerifyCompletion(root)).replace(/^(\s*)lint:/m, `$1${category}:`)
        writeFileSync(join(projectRoot, '.sidekick', file), snippet)

        const assets = createAssetResolver({ defaultAssetsDir, projectRoot, homeDir })
        const config = createConfigService({ projectRoot, homeDir, assets })
        const tools = getRemindersConfig(config).verification_tools ?? {}

        expect(VerificationToolsMapSchema.safeParse(tools).success).toBe(true)
        for (const other of CATEGORIES) {
          expect(tools[other].enabled, other).toBe(other !== category)
        }
        expect(tools[category].patterns.length).toBeGreaterThan(0)
      })
    }
  }
})
