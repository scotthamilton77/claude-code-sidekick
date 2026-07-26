/**
 * Stage default UserPromptSubmit reminder on SessionStart and BulkProcessingComplete
 *
 * Two entry points ensure the reminder is staged:
 * 1. SessionStart: Normal session initialization (startup, resume, clear)
 * 2. BulkProcessingComplete: Mid-session daemon restart after state cleanup
 *    (e.g., dev-mode.sh clean-all removes staging directory, then daemon
 *    restarts and reconstructs transcript - SessionStart doesn't fire mid-session)
 *
 * Throttle opt-in: Reminders are throttled by explicit `registerThrottledReminder`
 * calls in their originating handlers (not by YAML config). The YAML
 * `reminder_thresholds` map controls the re-staging interval (conversation
 * turns) but does not control which reminders are throttled.
 *
 * @see docs/design/FEATURE-REMINDERS.md §5.1
 */
import type { RuntimeContext } from '@sidekick/core'
import { logEvent } from '@sidekick/core'
import type { DaemonContext, StagingMetrics } from '@sidekick/types'
import { DecisionEvents, isDaemonContext, isHookEvent, isSessionStartEvent, isTranscriptEvent } from '@sidekick/types'
import { createStagingHandler } from './staging-handler-utils.js'
import { ReminderIds, getRemindersConfig } from '../../types.js'
import { resolveReminder, stageReminder } from '../../reminder-utils.js'
import { createRemindersState } from '../../state.js'
import { registerThrottledReminder, resetThrottleCounters } from './throttle-utils.js'

export function registerStageDefaultUserPrompt(context: RuntimeContext): void {
  // Handler 1: Stage on SessionStart (normal flow)
  createStagingHandler(context, {
    id: 'reminders:stage-default-user-prompt',
    priority: 50,
    filter: { kind: 'hook', hooks: ['SessionStart'] },
    execute: (event) => {
      if (!isHookEvent(event) || !isSessionStartEvent(event)) return undefined

      // Stage on every session start (startup, resume, or clear)
      return {
        reminderId: ReminderIds.USER_PROMPT_SUBMIT,
        targetHook: 'UserPromptSubmit',
        skipIfExists: false, // Always stage on session start
        templateContext: { sessionId: event.context.sessionId },
      }
    },
  })

  // Handler 2: Stage after bulk transcript reconstruction (mid-session restart)
  // This handles the case where daemon restarts without a SessionStart event
  // (e.g., after dev-mode.sh clean-all removes the staging directory)
  createStagingHandler(context, {
    id: 'reminders:stage-default-user-prompt-after-bulk',
    priority: 50,
    filter: { kind: 'transcript', eventTypes: ['BulkProcessingComplete'] },
    execute: (event) => {
      if (!isTranscriptEvent(event)) return undefined

      // Only stage if not already present (SessionStart may have already staged it)
      return {
        reminderId: ReminderIds.USER_PROMPT_SUBMIT,
        targetHook: 'UserPromptSubmit',
        skipIfExists: true, // Don't duplicate if SessionStart already staged
        templateContext: { sessionId: event.context?.sessionId ?? 'unknown' },
      }
    },
  })

  // Daemon-only handlers: throttle registration, counter resets, and re-staging
  if (!isDaemonContext(context)) return

  // Handler 3: Register UPS reminder in throttle state on SessionStart
  context.handlers.register({
    id: 'reminders:throttle-register-ups-session-start',
    priority: 49,
    filter: { kind: 'hook', hooks: ['SessionStart'] },
    handler: async (event, ctx) => {
      if (!isHookEvent(event) || !isSessionStartEvent(event)) return
      if (!isDaemonContext(ctx as unknown as RuntimeContext)) return
      const handlerCtx = ctx as unknown as DaemonContext
      const sessionId = event.context.sessionId
      if (!sessionId) return
      await registerThrottledReminder(handlerCtx, sessionId, ReminderIds.USER_PROMPT_SUBMIT, 'UserPromptSubmit', {
        sessionId,
      })
    },
  })

  // Handler 4: Reset all throttle counters on SessionStart
  context.handlers.register({
    id: 'reminders:throttle-reset-session-start',
    priority: 48,
    filter: { kind: 'hook', hooks: ['SessionStart'] },
    handler: async (event, ctx) => {
      if (!isHookEvent(event) || !isSessionStartEvent(event)) return
      if (!isDaemonContext(ctx as unknown as RuntimeContext)) return
      const handlerCtx = ctx as unknown as DaemonContext
      const sessionId = event.context.sessionId
      if (!sessionId) return
      await resetThrottleCounters(handlerCtx, sessionId)
    },
  })

  // Handler 5: Reset all throttle counters on BulkProcessingComplete
  context.handlers.register({
    id: 'reminders:throttle-reset-bulk',
    priority: 49,
    filter: { kind: 'transcript', eventTypes: ['BulkProcessingComplete'] },
    handler: async (event, ctx) => {
      if (!isTranscriptEvent(event)) return
      if (event.metadata.isBulkProcessing) return
      if (!isDaemonContext(ctx as unknown as RuntimeContext)) return
      const handlerCtx = ctx as unknown as DaemonContext
      const sessionId = event.context?.sessionId
      if (!sessionId) return
      await resetThrottleCounters(handlerCtx, sessionId)
    },
  })

  // Handler 6: Generic throttle re-staging based on conversation turn count
  //
  // Unit: TURNS, not transcript messages. `metrics.turnCount` advances once per
  // real user prompt; a single agentic turn emits ~20-30 AssistantMessage events,
  // so counting messages made the interval roll over several times inside one
  // turn and the throttle could never suppress anything (sidekick-vctm).
  // `UserPrompt` events are also emitted for local-command stdout (e.g. /context)
  // which does NOT advance turnCount, so the anchor is compared against
  // `metrics.turnCount` rather than counting event arrivals.
  //
  // Content: the reminder is re-resolved from its YAML asset on every re-stage
  // using the template variables recorded at registration, so mid-session asset
  // edits take effect instead of replaying a SessionStart snapshot (sidekick-ua8r).
  context.handlers.register({
    id: 'reminders:throttle-restage',
    priority: 50,
    filter: { kind: 'transcript', eventTypes: ['UserPrompt'] },
    handler: async (event, ctx) => {
      if (!isTranscriptEvent(event)) return

      // Skip bulk replay
      if (event.metadata.isBulkProcessing) return

      if (!isDaemonContext(ctx as unknown as RuntimeContext)) return
      const handlerCtx = ctx as unknown as DaemonContext
      const sessionId = event.context?.sessionId
      if (!sessionId) return

      const remindersState = createRemindersState(handlerCtx.stateService)

      // Read all throttle entries
      const result = await remindersState.reminderThrottle.read(sessionId)
      const state = { ...result.data }

      if (Object.keys(state).length === 0) return

      // Read thresholds from config
      const config = getRemindersConfig(handlerCtx.config)
      const thresholds = config.reminder_thresholds ?? {}

      const metrics = event.metadata.metrics
      const turnCount = metrics.turnCount

      let changed = false

      for (const [reminderId, entry] of Object.entries(state)) {
        const typedEntry = entry
        const threshold = thresholds[reminderId]
        if (threshold === undefined) continue

        // Anchor the interval on the first turn seen after registration/reset.
        // Also re-anchor if the transcript's turn count moved backwards (fresh
        // transcript after a reconstruct) so the interval can never stall.
        // By design this makes the FIRST interval one turn longer than
        // `threshold`: the reminder is already staged at SessionStart, and this
        // anchoring pass consumes the first prompt without staging, so the
        // first re-stage lands `threshold` turns after that.
        const anchor = typedEntry.lastStagedTurnCount
        if (anchor === null || turnCount < anchor) {
          state[reminderId] = { ...typedEntry, lastStagedTurnCount: turnCount }
          changed = true
          continue
        }

        const turnsSince = turnCount - anchor
        if (turnsSince < threshold) continue

        // Re-resolve from the asset so the staged copy carries current text
        const reminder = resolveReminder(reminderId, {
          context: typedEntry.templateContext,
          assets: handlerCtx.assets,
          logger: handlerCtx.logger,
        })
        if (!reminder) {
          handlerCtx.logger.warn('Throttle: failed to resolve reminder for re-staging', {
            sessionId,
            reminderId,
          })
          // Advance the anchor anyway so a broken or missing asset is retried at
          // most once per interval. Holding the anchor put would re-enter this
          // branch on every subsequent UserPrompt event — and local-command
          // output (e.g. /context) emits UserPrompt WITHOUT advancing turnCount,
          // so the retry would be unbounded rather than once per turn. Once the
          // asset is repaired the next interval re-stages normally.
          state[reminderId] = { ...typedEntry, lastStagedTurnCount: turnCount }
          changed = true
          continue
        }

        // Log decision BEFORE staging (correct ordering: decide, then act)
        logEvent(
          handlerCtx.logger,
          DecisionEvents.decisionRecorded(
            { sessionId },
            {
              decision: 'staged',
              reason: [
                `turn count reached threshold (${turnsSince}/${threshold})`,
                `target hook: ${typedEntry.targetHook}`,
                `last staged at turn: ${anchor}`,
              ].join('; '),
              subsystem: 'reminder-throttle',
              title: `Re-stage ${reminderId} reminder`,
            }
          )
        )

        // Build stagedAt metrics from the triggering transcript event (consistent with createStagingHandler)
        const stagedAt: StagingMetrics = {
          timestamp: Date.now(),
          turnCount: metrics.turnCount,
          toolsThisTurn: metrics.toolsThisTurn,
          toolCount: metrics.toolCount,
        }
        await stageReminder(handlerCtx, typedEntry.targetHook, { ...reminder, stagedAt })
        state[reminderId] = { ...typedEntry, lastStagedTurnCount: turnCount }
        changed = true
        handlerCtx.logger.debug('Throttle: re-staged reminder', {
          sessionId,
          reminderId,
          turnsSince,
          threshold,
        })
      }

      if (changed) {
        await remindersState.reminderThrottle.write(sessionId, state)
      }
    },
  })
}
