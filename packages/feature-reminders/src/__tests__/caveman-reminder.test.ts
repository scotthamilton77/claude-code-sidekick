/**
 * Tests for the caveman-mode reminder asset.
 *
 * Verifies the shipped assets/sidekick/reminders/caveman-mode.yaml resolves via
 * the public resolveReminder API and interpolates the {{caveman_directive}}
 * template variable into its additionalContext.
 *
 * @see docs/design/FEATURE-REMINDERS.md
 */
import { join } from 'node:path'
import { describe, it, expect } from 'vitest'
import { resolveReminder } from '../reminder-utils'
import { ReminderIds } from '../types'

// Repo's real shipped assets: src/__tests__ -> repo root is four levels up.
// Use __dirname (CommonJS global) not import.meta — tests are typechecked under
// tsconfig.base's module:CommonJS, which forbids import.meta (TS1343).
const repoAssetsDir = join(__dirname, '..', '..', '..', '..', 'assets', 'sidekick')

describe('caveman-mode reminder', () => {
  it('resolves the shipped asset and interpolates the directive', () => {
    const reminder = resolveReminder(ReminderIds.CAVEMAN_MODE, {
      context: { caveman_directive: 'TERSE_DIRECTIVE_MARKER' },
      assetsDir: repoAssetsDir,
    })

    expect(reminder).not.toBeNull()
    expect(reminder?.name).toBe('caveman-mode')
    expect(reminder?.additionalContext).toContain('TERSE_DIRECTIVE_MARKER')
  })
})
