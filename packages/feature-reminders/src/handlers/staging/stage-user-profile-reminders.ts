/**
 * Stage user profile reminders on SessionStart
 *
 * Stages the "user-profile" reminder when a user profile exists at
 * ~/.sidekick/user.yaml. Delivered on SessionStart only — see
 * USER_PROFILE_DELIVERY_HOOK.
 */
import type { RuntimeContext } from '@sidekick/core'
import { loadUserProfile, logEvent } from '@sidekick/core'
import { ReminderEvents } from '../../events.js'
import type { DaemonContext, HookName, SidekickEvent, HandlerContext } from '@sidekick/types'
import { isDaemonContext, isHookEvent, isSessionStartEvent } from '@sidekick/types'
import { resolveReminder, stageReminder } from '../../reminder-utils.js'
import { ReminderIds } from '../../types.js'

/**
 * Hooks whose staged `user-profile` copies this handler owns.
 * Wider than the delivery hook: sessions staged by an older build left a
 * `persistent: true` copy on UserPromptSubmit, and `persistent` is baked into
 * the staged JSON — such a copy is never consumed away, so it must be cleared
 * here or it lives forever.
 */
const USER_PROFILE_REMINDER_HOOKS: HookName[] = ['UserPromptSubmit', 'SessionStart']

/**
 * The hook that delivers the profile to Claude — SessionStart, once per session.
 *
 * Name, role and interests are static facts; unlike persona voice they do not
 * drift, so repeat injection buys nothing. It costs, though: a UserPromptSubmit
 * copy re-injects the whole interest list on every single turn, and works
 * against the line in `remember-your-persona.yaml` that tells Claude the
 * interests are audience information, not voice material.
 *
 * SessionStart is also the channel that re-establishes session context after
 * compaction (`startType: 'compact'`), so nothing is lost on long sessions.
 */
const USER_PROFILE_DELIVERY_HOOK: HookName = 'SessionStart'

/**
 * Stage user profile reminders for a session.
 * Loads ~/.sidekick/user.yaml and stages the reminder if profile exists.
 */
export async function stageUserProfileRemindersForSession(ctx: DaemonContext, sessionId: string): Promise<void> {
  const profile = loadUserProfile({ logger: ctx.logger })

  if (!profile) {
    const eventContext = { sessionId }
    for (const hook of USER_PROFILE_REMINDER_HOOKS) {
      await ctx.staging.deleteReminder(hook, ReminderIds.USER_PROFILE)
      logEvent(
        ctx.logger,
        ReminderEvents.reminderUnstaged(eventContext, {
          reminderName: ReminderIds.USER_PROFILE,
          hookName: hook,
          reason: 'no_user_profile',
        })
      )
    }
    return
  }

  const templateContext: Record<string, string> = {
    user_name: profile.name,
    user_role: profile.role,
    user_interests: profile.interests.join(', '),
  }

  const reminder = resolveReminder(ReminderIds.USER_PROFILE, {
    context: templateContext,
    assets: ctx.assets,
  })

  if (reminder) {
    for (const targetHook of USER_PROFILE_REMINDER_HOOKS) {
      if (targetHook === USER_PROFILE_DELIVERY_HOOK) {
        await stageReminder(ctx, targetHook, reminder)
      } else {
        await ctx.staging.deleteReminder(targetHook, ReminderIds.USER_PROFILE)
      }
    }
    ctx.logger.debug('Staged user profile reminders', { sessionId, userName: profile.name })
  } else {
    ctx.logger.warn('Failed to resolve user-profile reminder', { sessionId })
  }
}

/**
 * Register the user profile reminder staging handler.
 * Triggers on SessionStart to stage user profile reminders.
 */
export function registerStageUserProfileReminders(context: RuntimeContext): void {
  if (!isDaemonContext(context)) return

  context.handlers.register({
    id: 'reminders:stage-user-profile-reminders',
    priority: 39, // Run after persona reminders (priority 40)
    filter: { kind: 'hook', hooks: ['SessionStart'] },
    handler: async (event: SidekickEvent, ctx: HandlerContext) => {
      if (!isDaemonContext(ctx as unknown as RuntimeContext)) return
      if (!isHookEvent(event) || !isSessionStartEvent(event)) return

      const daemonCtx = ctx as unknown as DaemonContext
      const sessionId = event.context.sessionId

      await stageUserProfileRemindersForSession(daemonCtx, sessionId)
    },
  })
}
