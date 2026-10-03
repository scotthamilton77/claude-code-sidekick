/**
 * Verification-category gating for reminder consumption (CLI-side).
 *
 * Staging skips a disabled verification category, but per-tool VC reminders staged
 * before the category was disabled stay on disk until consumed. The CLI loads config
 * fresh on every hook, so gating here makes `verification_tools.<category>.enabled: false`
 * take effect on the very next Stop. A daemon reaction to the config change would race
 * that Stop: the file watcher reloads asynchronously, often after the agent has stopped.
 *
 * @see docs/design/FEATURE-REMINDERS.md §5.3
 */

import type { StagedReminder } from '@sidekick/types'
import { ReminderIds, TOOL_REMINDER_MAP, VC_TOOL_REMINDER_IDS, type VerificationToolsMap } from '../../types.js'

const VC_TOOL_IDS: ReadonlySet<string> = new Set(VC_TOOL_REMINDER_IDS)

/**
 * Split staged reminders into those to inject and those withdrawn because their
 * verification category is disabled. The verify-completion wrapper is withdrawn with
 * its children when no enabled per-tool reminder remains, so it never blocks alone
 * on steps the user has turned off.
 */
export function partitionDisabledVerificationReminders(
  reminders: StagedReminder[],
  verificationTools: VerificationToolsMap
): { kept: StagedReminder[]; withdrawn: StagedReminder[] } {
  const disabledIds = new Set(
    Object.entries(verificationTools)
      .filter(([, toolConfig]) => !toolConfig.enabled)
      .map(([toolName]) => TOOL_REMINDER_MAP[toolName])
  )
  const withdrawn = reminders.filter((r) => disabledIds.has(r.name))
  if (withdrawn.length === 0) return { kept: reminders, withdrawn }

  let kept = reminders.filter((r) => !disabledIds.has(r.name))
  if (!kept.some((r) => VC_TOOL_IDS.has(r.name))) {
    withdrawn.push(...kept.filter((r) => r.name === ReminderIds.VERIFY_COMPLETION))
    kept = kept.filter((r) => r.name !== ReminderIds.VERIFY_COMPLETION)
  }
  return { kept, withdrawn }
}
