/**
 * Structured caveman detection — mirror the real external caveman skill's
 * activation into sidekick's per-session caveman state.
 *
 * SPIKE FINDINGS (Task 8, confirmed against real transcript JSONL):
 * The daemon transcript-event handler receives `event.payload.entry` as the
 * RAW JSONL entry, NOT the normalized CanonicalTranscriptEntry. For a model-
 * invoked Skill, the `ToolCall` event's entry is the synthetic
 * `{ type: 'tool_use', name: block.name, ...block }`, so `name` and `input`
 * are TOP-LEVEL (`entry.name === 'Skill'`, `entry.input.skill === 'caveman'`,
 * level in `entry.input.args` as a positional string). A `/caveman` slash
 * command surfaces as a `UserPrompt` event whose `payload.content` string
 * contains `<command-name>/caveman</command-name>` (leading slash) with the
 * level in a separate, possibly-absent `<command-args>` element.
 *
 * @see docs/plans/2026-06-13-caveman-mode.md (Phase 2, Task 9)
 * @see docs/superpowers/specs/2026-06-13-caveman-mode-design.md §5a
 */
import type { RuntimeContext } from '@sidekick/core'
import { isTranscriptEvent, SessionStateAccessor } from '@sidekick/core'
import { CavemanModeDescriptor } from '@sidekick/feature-session-summary'
import type { CavemanLevel, CavemanModeState, DaemonContext, HandlerContext, SidekickEvent } from '@sidekick/types'
import { isDaemonContext } from '@sidekick/types'
import { stagePersonaRemindersForSession } from './stage-persona-reminders'

/** Parse a caveman level token from free text; defaults to 'full' when none is present. */
function levelFromText(text: string | undefined | null): CavemanLevel {
  const m = (text ?? '').toLowerCase().match(/\b(off|lite|full|ultra)\b/)
  return (m?.[1] as CavemanLevel) ?? 'full'
}

/**
 * Classify a raw transcript tool_use entry as a caveman `Skill` invocation.
 * Returns the detected level + source, or null when the entry is not a caveman
 * Skill invocation. The positional level arg (`input.args`) defaults to 'full'.
 */
export function classifyCavemanSkillToolUse(
  entry: { type?: string; name?: string; input?: Record<string, unknown> } | null | undefined
): { level: CavemanLevel; source: CavemanModeState['source'] } | null {
  if (!entry || entry.type !== 'tool_use' || entry.name !== 'Skill') return null
  if (entry.input?.skill !== 'caveman') return null
  const args = typeof entry.input.args === 'string' ? entry.input.args : undefined
  return { level: levelFromText(args), source: 'detected-tooluse' }
}

/** Matches the `/caveman` slash-command name element (leading slash, case-insensitive). */
const CAVEMAN_COMMAND = /<command-name>\s*\/caveman\s*<\/command-name>/i
/** Captures the (optional, separately-placed) command argument text. */
const COMMAND_ARGS = /<command-args>([\s\S]*?)<\/command-args>/i

/**
 * Classify a `/caveman` slash command from a raw user-prompt command string.
 * The level lives in a separate `<command-args>` element that may be absent
 * (→ defaults to 'full') and may precede or follow the `<command-name>`.
 */
export function classifyCavemanCommand(
  commandText: string | null | undefined
): { level: CavemanLevel; source: CavemanModeState['source'] } | null {
  const text = commandText ?? ''
  if (!CAVEMAN_COMMAND.test(text)) return null
  return { level: levelFromText(text.match(COMMAND_ARGS)?.[1]), source: 'detected-command' }
}

/**
 * Persist a detected caveman level and re-stage reminders so the directive
 * takes effect on the next prompt. No-ops when the per-session level already
 * matches the detected level, avoiding reminder churn from repeated signals
 * (e.g. a ToolCall event fires for every tool call in the session).
 */
export async function applyDetectedCaveman(
  ctx: DaemonContext,
  sessionId: string,
  detected: { level: CavemanLevel; source: CavemanModeState['source'] }
): Promise<void> {
  const accessor = new SessionStateAccessor(ctx.stateService, CavemanModeDescriptor)
  const current = (await accessor.read(sessionId)).data
  if (current?.level === detected.level) return
  await accessor.write(sessionId, { ...detected, updatedAt: new Date().toISOString() })
  await stagePersonaRemindersForSession(ctx, sessionId)
}

/**
 * Register the structured-signal caveman detector (daemon-only). Watches the
 * transcript stream for a model-invoked `Skill(caveman)` tool_use (`ToolCall`)
 * or a `/caveman` slash command (`UserPrompt`), mirroring the detected level
 * into per-session state.
 */
export function registerCavemanDetection(context: RuntimeContext): void {
  if (!isDaemonContext(context)) return

  context.handlers.register({
    id: 'reminders:caveman-detect-structured',
    priority: 50,
    filter: { kind: 'transcript', eventTypes: ['ToolCall', 'UserPrompt'] },
    handler: async (event: SidekickEvent, ctx: HandlerContext) => {
      if (!isDaemonContext(ctx as unknown as RuntimeContext)) return
      if (!isTranscriptEvent(event)) return
      // Skip replayed history on daemon restart — re-detecting old signals would
      // re-write state and re-stage reminders (matches sibling staging handlers).
      if (event.metadata.isBulkProcessing) return
      const detected =
        event.eventType === 'ToolCall'
          ? classifyCavemanSkillToolUse(event.payload.entry)
          : classifyCavemanCommand(event.payload.content)
      if (detected) {
        await applyDetectedCaveman(ctx as unknown as DaemonContext, event.context.sessionId, detected)
      }
    },
  })
}
