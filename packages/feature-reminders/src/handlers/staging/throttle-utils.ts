/**
 * Shared throttle utilities for reminder staging handlers
 *
 * Extracted from stage-default-user-prompt.ts to avoid cross-handler
 * dependencies (e.g., persona staging importing from UPS staging).
 *
 * @see docs/design/FEATURE-REMINDERS.md
 */
import type { DaemonContext, HookName, ReminderThrottleState, ThrottleTemplateContext } from '@sidekick/types'
import { createRemindersState } from '../../state.js'

/**
 * Register a reminder in the throttle state.
 * Called by originating handlers when they first stage a throttle-eligible reminder.
 *
 * Stores the target hook and the template variables needed to re-resolve the
 * reminder later — deliberately NOT the resolved text. The re-stage handler
 * re-reads the YAML asset every time, so mid-session edits to reminder assets
 * take effect on the next re-stage instead of replaying a SessionStart snapshot.
 *
 * The turn anchor starts as `null`; the re-stage handler sets it to the current
 * `metrics.turnCount` on the first user prompt it observes.
 */
export async function registerThrottledReminder(
  ctx: DaemonContext,
  sessionId: string,
  reminderId: string,
  targetHook: HookName,
  templateContext: ThrottleTemplateContext = {}
): Promise<void> {
  const remindersState = createRemindersState(ctx.stateService)
  const result = await remindersState.reminderThrottle.read(sessionId)
  const state = { ...result.data }
  state[reminderId] = {
    lastStagedTurnCount: null,
    targetHook,
    templateContext,
  }
  await remindersState.reminderThrottle.write(sessionId, state)
}

/**
 * Reset all throttle counters for a session.
 * Called on SessionStart and BulkProcessingComplete to restart throttle intervals.
 *
 * Clearing the anchor (rather than zeroing a counter) re-arms the lazy
 * re-anchor in the re-stage handler: the interval restarts from the next user
 * prompt, whatever the transcript's turn count happens to be.
 */
export async function resetThrottleCounters(ctx: DaemonContext, sessionId: string): Promise<void> {
  const remindersState = createRemindersState(ctx.stateService)
  const result = await remindersState.reminderThrottle.read(sessionId)
  const state: ReminderThrottleState = { ...result.data }
  for (const key of Object.keys(state)) {
    state[key] = { ...state[key], lastStagedTurnCount: null }
  }
  await remindersState.reminderThrottle.write(sessionId, state)
}
