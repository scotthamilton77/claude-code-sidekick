import type { StateService } from '@sidekick/core'
import { stagedSnarkyMessage } from '@sidekick/feature-session-summary'
import { SnarkyMessageStateSchema } from '@sidekick/types'

/**
 * Replace stale persona messages with a placeholder so the statusline
 * doesn't show the previous persona's content during LLM regeneration.
 *
 * The two artifacts are retired differently and both shapes are deliberate:
 * `resume-message.json` is DELETED, while `snarky-message.json` is overwritten
 * with a placeholder that says a change is in flight. Deleting the snarky
 * artifact instead would blank the snarky slot for every non-gated user for the
 * duration of the regeneration.
 *
 * The placeholder is a bridge, not a terminal state, so it is marked
 * `staged: true` — the marker rides on the artifact itself, which is what lets
 * it survive the daemon restart this path has to tolerate. The session-summary
 * recovery arm treats a staged placeholder as "no snarky message yet" and
 * regenerates, so a gated install self-heals exactly as resume does.
 *
 * @see packages/feature-session-summary/src/handlers/update-summary.ts
 */
export async function stagePersonaTransition(stateService: StateService, sessionId: string): Promise<void> {
  const snarkyPath = stateService.sessionStatePath(sessionId, 'snarky-message.json')
  const resumePath = stateService.sessionStatePath(sessionId, 'resume-message.json')

  await Promise.all([
    stateService.write(snarkyPath, stagedSnarkyMessage(), SnarkyMessageStateSchema),
    stateService.delete(resumePath),
  ])
}
