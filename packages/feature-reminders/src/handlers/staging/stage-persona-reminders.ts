/**
 * Stage persona reminders on SessionStart
 *
 * Stages the throttle-managed "remember-your-persona" reminder when the active
 * persona is not "disabled" and the injectPersonaIntoClaude config is true.
 *
 * Delivery vs. reinforcement: each call stages ONE initial copy, on the hook
 * that will actually carry it to Claude (SessionStart for the session-start
 * path, UserPromptSubmit for mid-session re-stages). Recurring anti-drift
 * reinforcement is a separate mechanism — the UserPromptSubmit throttle
 * registered by `registerThrottledReminder`.
 *
 * Also exports a re-staging function for use when persona changes mid-session.
 *
 * @see docs/plans/2026-02-16-persona-injection.md
 */
import type { RuntimeContext } from '@sidekick/core'
import {
  createPersonaLoader,
  getDefaultPersonasDir,
  logEvent,
  LogEvents,
  SessionStateAccessor,
  toErrorMessage,
} from '@sidekick/core'
import { buildCavemanDirective, CavemanModeDescriptor, resolveCavemanLevel } from '@sidekick/feature-session-summary'
import { ReminderEvents } from '../../events.js'
import type {
  CavemanLevel,
  CavemanModeState,
  DaemonContext,
  HookName,
  Logger,
  PersonaDefinition,
  SidekickEvent,
  HandlerContext,
} from '@sidekick/types'
import {
  isDaemonContext,
  isHookEvent,
  isSessionStartEvent,
  LastStagedPersonaSchema,
  SessionPersonaStateSchema,
} from '@sidekick/types'
import { resolveReminder, stageReminder } from '../../reminder-utils.js'
import { ReminderIds } from '../../types.js'
import { registerThrottledReminder } from './throttle-utils.js'

/**
 * Re-stage persona reminders for all active sessions.
 * Called by daemon when `injectPersonaIntoClaude` config changes mid-session.
 *
 * Uses ctxFactory pattern to avoid passing daemon internals directly.
 */
export async function restagePersonaRemindersForActiveSessions(
  ctxFactory: (sessionId: string) => Promise<DaemonContext>,
  sessionIds: string[],
  logger: Logger
): Promise<void> {
  logger.info('Re-staging persona reminders for active sessions', { count: sessionIds.length })
  for (const sessionId of sessionIds) {
    try {
      const ctx = await ctxFactory(sessionId)
      await stagePersonaRemindersForSession(ctx, sessionId)
    } catch (err) {
      logger.error('Failed to restage persona reminders', {
        sessionId,
        error: toErrorMessage(err),
      })
    }
  }
}

/** Minimal type for reading session-summary config without cross-feature import */
interface PersonaInjectionConfig {
  personas?: {
    injectPersonaIntoClaude?: boolean
    cavemanMode?: CavemanLevel
    injectPersonaIntoNonInteractiveSessions?: boolean
    injectCavemanIntoNonInteractiveSessions?: boolean
  }
}

/**
 * Hooks whose staged persona/caveman copies these handlers own (cleanup domain).
 * Wider than the delivery hook of any single staging call — see `deliveryHook`
 * on StagePersonaOptions — so a copy left on either hook can always be cleared.
 */
const PERSONA_REMINDER_HOOKS: HookName[] = ['UserPromptSubmit', 'SessionStart']

/** Options for {@link stagePersonaRemindersForSession} */
export interface StagePersonaOptions {
  /** Whether to stage the one-shot "persona-changed" reminder */
  includeChangedReminder?: boolean
  /**
   * Hook that carries the *initial* copy of the persona/caveman block to Claude.
   *
   * Defaults to `UserPromptSubmit`: mid-session re-stages (persona change,
   * caveman toggle, `injectPersonaIntoClaude` toggle) have no SessionStart hook
   * to ride on, so UserPromptSubmit is their only delivery channel.
   *
   * The SessionStart handler passes `'SessionStart'`. That hook's own response
   * already delivers the block, so also staging a UserPromptSubmit copy would
   * repeat the same text on the user's very first prompt.
   *
   * This does NOT weaken long-session persona reinforcement: reinforcement runs
   * off the UserPromptSubmit throttle registered below (re-staged every
   * `reminder_thresholds['remember-your-persona']` conversation messages), which
   * is independent of the initial delivery hook.
   */
  deliveryHook?: HookName
}

/**
 * Remove all persona-related reminders from staging.
 * Used when persona injection is disabled or no active persona exists.
 * Records the cleared state for change detection when a prior staging exists.
 */
async function clearPersonaReminders(ctx: DaemonContext, sessionId: string): Promise<void> {
  const eventContext = { sessionId }
  for (const hook of PERSONA_REMINDER_HOOKS) {
    await ctx.staging.deleteReminder(hook, ReminderIds.REMEMBER_YOUR_PERSONA)
    logEvent(
      ctx.logger,
      ReminderEvents.reminderUnstaged(eventContext, {
        reminderName: ReminderIds.REMEMBER_YOUR_PERSONA,
        hookName: hook,
        reason: 'persona_cleared',
      })
    )
  }
  await ctx.staging.deleteReminder('UserPromptSubmit', ReminderIds.PERSONA_CHANGED)
  logEvent(
    ctx.logger,
    ReminderEvents.reminderUnstaged(eventContext, {
      reminderName: ReminderIds.PERSONA_CHANGED,
      hookName: 'UserPromptSubmit',
      reason: 'persona_cleared',
    })
  )

  // Record that persona was explicitly cleared (distinguishes from never-staged)
  const lastStaged = await readLastStagedPersona(ctx, sessionId)
  if (lastStaged !== null) {
    await writeLastStagedPersona(ctx, sessionId, null)
  }
}

/**
 * Read the session's caveman mode state.
 * Returns null when caveman has never been set for the session.
 */
async function readCavemanState(ctx: DaemonContext, sessionId: string): Promise<CavemanModeState | null> {
  const accessor = new SessionStateAccessor(ctx.stateService, CavemanModeDescriptor)
  const result = await accessor.read(sessionId)
  return result.data
}

/**
 * Remove the caveman-mode reminder from staging across persona hooks.
 * Mirror of clearPersonaReminders, but targets the caveman-mode reminder.
 * Used when caveman is off so a stale caveman directive does not linger.
 */
async function clearCavemanReminder(ctx: DaemonContext, sessionId: string): Promise<void> {
  const eventContext = { sessionId }
  for (const hook of PERSONA_REMINDER_HOOKS) {
    await ctx.staging.deleteReminder(hook, ReminderIds.CAVEMAN_MODE)
    logEvent(
      ctx.logger,
      ReminderEvents.reminderUnstaged(eventContext, {
        reminderName: ReminderIds.CAVEMAN_MODE,
        hookName: hook,
        reason: 'caveman_cleared',
      })
    )
  }
}

/**
 * Suppress the persona-voice reminders so the caveman directive stands alone.
 * Unlike clearPersonaReminders, this does NOT clear last-staged-persona state and
 * does NOT log 'persona_cleared': in caveman mode the persona remains selected, only
 * its reminder is replaced. Clearing the state would corrupt persona-change detection
 * when caveman is later turned off (it would look like the persona changed from none).
 */
async function suppressPersonaRemindersForCaveman(ctx: DaemonContext, sessionId: string): Promise<void> {
  const eventContext = { sessionId }
  for (const hook of PERSONA_REMINDER_HOOKS) {
    await ctx.staging.deleteReminder(hook, ReminderIds.REMEMBER_YOUR_PERSONA)
    logEvent(
      ctx.logger,
      ReminderEvents.reminderUnstaged(eventContext, {
        reminderName: ReminderIds.REMEMBER_YOUR_PERSONA,
        hookName: hook,
        reason: 'replaced_by_caveman',
      })
    )
  }
  await ctx.staging.deleteReminder('UserPromptSubmit', ReminderIds.PERSONA_CHANGED)
  logEvent(
    ctx.logger,
    ReminderEvents.reminderUnstaged(eventContext, {
      reminderName: ReminderIds.PERSONA_CHANGED,
      hookName: 'UserPromptSubmit',
      reason: 'replaced_by_caveman',
    })
  )
}

/**
 * Build persona template context from a PersonaDefinition.
 * Inlined here rather than importing the session-summary builder to keep the
 * persona-reminder shape owned by this handler.
 */
function buildPersonaTemplateContext(persona: PersonaDefinition): Record<string, string> {
  return {
    persona_name: persona.display_name,
    persona_theme: persona.theme,
    persona_tone: persona.tone_traits.join(', '),
    persona_personality: persona.personality_traits.join(', '),
    persona_snarky_examples: (persona.snarky_examples ?? []).map((ex) => `- "${ex}"`).join('\n'),
  }
}

/**
 * Load the session's active persona from state.
 * Returns null if no persona is set or persona ID is "disabled".
 */
async function loadPersonaForSession(ctx: DaemonContext, sessionId: string): Promise<PersonaDefinition | null> {
  const personaStatePath = ctx.stateService.sessionStatePath(sessionId, 'session-persona.json')
  const result = await ctx.stateService.read(personaStatePath, SessionPersonaStateSchema, null)

  if (!result.data) return null
  if (result.data.persona_id === 'disabled') return null

  const loader = createPersonaLoader({
    defaultPersonasDir: getDefaultPersonasDir(),
    projectRoot: ctx.paths.projectDir,
    logger: ctx.logger,
  })

  const personas = loader.discover()
  return personas.get(result.data.persona_id) ?? null
}

/**
 * Read the last-staged persona state for change detection.
 * Returns null if no state file exists (never staged).
 */
async function readLastStagedPersona(
  ctx: DaemonContext,
  sessionId: string
): Promise<{ personaId: string | null } | null> {
  const path = ctx.stateService.sessionStatePath(sessionId, 'last-staged-persona.json')
  const result = await ctx.stateService.read(path, LastStagedPersonaSchema, null)
  return result.data
}

/**
 * Write last-staged persona state after staging.
 */
async function writeLastStagedPersona(ctx: DaemonContext, sessionId: string, personaId: string | null): Promise<void> {
  const path = ctx.stateService.sessionStatePath(sessionId, 'last-staged-persona.json')
  await ctx.stateService.write(path, { personaId }, LastStagedPersonaSchema)
}

/**
 * Check if persona injection is enabled in config.
 * Defaults to true if not explicitly set.
 */
function isPersonaInjectionEnabled(ctx: DaemonContext): boolean {
  const featureConfig = ctx.config.getFeature<PersonaInjectionConfig>('session-summary')
  return featureConfig.settings?.personas?.injectPersonaIntoClaude ?? true
}

/**
 * Detect persona change and stage a one-shot "persona-changed" reminder if needed.
 * Compares the current persona against the last-staged state to determine
 * whether a genuine mid-session change occurred (vs. initial staging).
 */
async function stagePersonaChangedIfNeeded(
  ctx: DaemonContext,
  sessionId: string,
  persona: PersonaDefinition,
  templateContext: Record<string, string>
): Promise<void> {
  const lastStaged = await readLastStagedPersona(ctx, sessionId)
  const isGenuineChange =
    lastStaged !== null && // null = never staged (initialization) → skip
    lastStaged.personaId !== persona.id // different persona (including null→X for cleared→persona)

  if (!isGenuineChange) {
    ctx.logger.debug('Skipping persona-changed one-shot', {
      sessionId,
      reason: lastStaged === null ? 'first staging (initialization)' : 'same persona',
      personaId: persona.id,
    })
    return
  }

  logEvent(
    ctx.logger,
    LogEvents.personaChanged(
      { sessionId },
      {
        personaFrom: lastStaged.personaId ?? 'none',
        personaTo: persona.id,
        reason: 'mid_session_change',
      }
    )
  )

  const changedReminder = resolveReminder(ReminderIds.PERSONA_CHANGED, {
    context: templateContext,
    assets: ctx.assets,
    logger: ctx.logger,
  })
  if (changedReminder) {
    await stageReminder(ctx, 'UserPromptSubmit', changedReminder)
  } else {
    ctx.logger.warn('Failed to resolve persona-changed reminder', {
      reminderId: ReminderIds.PERSONA_CHANGED,
      sessionId,
    })
  }
}

/**
 * Stage persona reminders for a session.
 * Exported for use by daemon when persona changes mid-session.
 *
 * @param ctx - Daemon context
 * @param sessionId - Session to stage reminders for
 * @param options - See {@link StagePersonaOptions}
 */
export async function stagePersonaRemindersForSession(
  ctx: DaemonContext,
  sessionId: string,
  options?: StagePersonaOptions
): Promise<void> {
  const deliveryHook: HookName = options?.deliveryHook ?? 'UserPromptSubmit'
  // Caveman mode: when active, replace the persona-voice reminder with a compact
  // caveman directive — regardless of the injection toggle or persona presence.
  const cavemanState = await readCavemanState(ctx, sessionId)
  const cavemanLevel = resolveCavemanLevel(
    cavemanState,
    ctx.config.getFeature<PersonaInjectionConfig>('session-summary').settings?.personas?.cavemanMode
  )
  if (cavemanLevel !== 'off') {
    await suppressPersonaRemindersForCaveman(ctx, sessionId)
    const cavemanTemplateContext = { caveman_directive: buildCavemanDirective(cavemanLevel) }
    const reminder = resolveReminder(ReminderIds.CAVEMAN_MODE, {
      context: cavemanTemplateContext,
      assets: ctx.assets,
      logger: ctx.logger,
    })
    if (reminder) {
      await stageReminder(ctx, deliveryHook, reminder)
      // Reinforcement always rides UserPromptSubmit, whichever hook delivered first.
      await registerThrottledReminder(
        ctx,
        sessionId,
        ReminderIds.CAVEMAN_MODE,
        'UserPromptSubmit',
        cavemanTemplateContext
      )
    } else {
      ctx.logger.warn('Failed to resolve caveman reminder', { sessionId, level: cavemanLevel })
    }
    return
  }
  // Caveman off: drop any stale caveman reminder before the persona path.
  await clearCavemanReminder(ctx, sessionId)

  if (!isPersonaInjectionEnabled(ctx)) {
    logEvent(
      ctx.logger,
      ReminderEvents.reminderNotStaged(
        { sessionId },
        {
          reminderName: 'remember-your-persona',
          hookName: 'PreToolUse',
          reason: 'feature_disabled',
        }
      )
    )
    await clearPersonaReminders(ctx, sessionId)
    ctx.logger.debug('Persona injection disabled by config, cleaned up reminders', { sessionId })
    return
  }

  const persona = await loadPersonaForSession(ctx, sessionId)

  if (!persona) {
    logEvent(
      ctx.logger,
      ReminderEvents.reminderNotStaged(
        { sessionId },
        {
          reminderName: 'remember-your-persona',
          hookName: 'PreToolUse',
          reason: 'no_persona',
        }
      )
    )
    await clearPersonaReminders(ctx, sessionId)
    ctx.logger.debug('Persona cleared or disabled, unstaged persona reminders', { sessionId })
    return
  }

  // Build template context from persona definition
  const templateContext = buildPersonaTemplateContext(persona)

  // Stage "remember-your-persona" on the delivery hook for this call
  const reminder = resolveReminder(ReminderIds.REMEMBER_YOUR_PERSONA, {
    context: templateContext,
    assets: ctx.assets,
    logger: ctx.logger,
  })
  if (reminder) {
    await stageReminder(ctx, deliveryHook, reminder)
    // Reinforcement always rides UserPromptSubmit, whichever hook delivered first.
    await registerThrottledReminder(
      ctx,
      sessionId,
      ReminderIds.REMEMBER_YOUR_PERSONA,
      'UserPromptSubmit',
      templateContext
    )
  } else {
    ctx.logger.warn('Failed to resolve persona reminder', {
      reminderId: ReminderIds.REMEMBER_YOUR_PERSONA,
      sessionId,
    })
    return
  }

  // Stage one-shot persona-changed reminder if persona actually changed
  if (options?.includeChangedReminder) {
    await stagePersonaChangedIfNeeded(ctx, sessionId, persona, templateContext)
  }

  // Record what we just staged for future change detection
  await writeLastStagedPersona(ctx, sessionId, persona.id)

  ctx.logger.info('Staged persona reminders', {
    sessionId,
    personaId: persona.id,
    includeChanged: options?.includeChangedReminder ?? false,
  })
}

/**
 * Register the persona reminder staging handler.
 * Triggers on SessionStart to stage persona reminders for the session.
 */
export function registerStagePersonaReminders(context: RuntimeContext): void {
  if (!isDaemonContext(context)) return

  context.handlers.register({
    id: 'reminders:stage-persona-reminders',
    priority: 40, // Run after persona selection (priority 80) has completed
    filter: { kind: 'hook', hooks: ['SessionStart'] },
    handler: async (event: SidekickEvent, ctx: HandlerContext) => {
      if (!isDaemonContext(ctx as unknown as RuntimeContext)) return
      if (!isHookEvent(event) || !isSessionStartEvent(event)) return

      const daemonCtx = ctx as unknown as DaemonContext
      const sessionId = event.context.sessionId

      // The SessionStart hook response delivers this block itself; a
      // UserPromptSubmit copy would repeat it on the user's first prompt.
      await stagePersonaRemindersForSession(daemonCtx, sessionId, { deliveryHook: 'SessionStart' })
    },
  })
}
