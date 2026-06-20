/**
 * Session-type gating for reminder consumption (CLI-side).
 *
 * Persona and caveman reminders only make sense when a human is reading the
 * session. Non-interactive (claude -p) sessions get them suppressed unless
 * explicitly opted in via config. Behavioral reminders (pause-and-reflect,
 * verify-completion, etc.) are never gated here.
 *
 * Subagent ('agent') sessions are intentionally NOT gated here — subagents do not
 * consume persona/caveman reminders today (their carrier hooks never fire in a
 * subagent), and the opt-in subagent injection feature is tracked separately.
 *
 * @see docs/design/FEATURE-REMINDERS.md
 */

import type { SessionType } from '@sidekick/types'
import { ReminderIds } from '../../types.js'

/** Config flags that re-enable injection for otherwise-gated session types. */
export interface SessionTypeGateConfig {
  /** Inject persona reminders into non-interactive (claude -p) sessions. Default false. */
  injectPersonaIntoNonInteractiveSessions?: boolean
  /** Inject caveman reminders into non-interactive (claude -p) sessions. Default false. */
  injectCavemanIntoNonInteractiveSessions?: boolean
}

const PERSONA_REMINDERS: ReadonlySet<string> = new Set([ReminderIds.REMEMBER_YOUR_PERSONA, ReminderIds.PERSONA_CHANGED])

/**
 * Decide whether a staged reminder should be suppressed (not injected) given the
 * session type and config. Returns true to drop the reminder.
 */
export function suppressReminderForSessionType(
  reminderName: string,
  sessionType: SessionType | undefined,
  config: SessionTypeGateConfig
): boolean {
  // Only non-interactive sessions are gated here (see file header for why agent
  // and interactive sessions are left alone).
  if (sessionType !== 'non-interactive') return false

  if (PERSONA_REMINDERS.has(reminderName)) {
    return config.injectPersonaIntoNonInteractiveSessions !== true
  }
  if (reminderName === ReminderIds.CAVEMAN_MODE) {
    return config.injectCavemanIntoNonInteractiveSessions !== true
  }
  return false
}
