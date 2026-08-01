import type { StateService } from '@sidekick/core'
import { stagedSnarkyMessage } from '@sidekick/feature-session-summary'
import { SnarkyMessageStateSchema } from '@sidekick/types'

/**
 * Retire the outgoing persona's messages so the statusline does not show its
 * content while the incoming persona's messages are generated.
 *
 * The two artifacts are retired differently: `resume-message.json` is DELETED,
 * while `snarky-message.json` is overwritten with a placeholder that keeps the
 * snarky slot populated for the duration of the regeneration.
 *
 * That placeholder must carry `staged: true` — see {@link stagedSnarkyMessage},
 * which defines the marker alongside the recovery predicate that honours it.
 * The marker rides on the artifact rather than in memory because a persona
 * change is one-shot and never retried, so it has to survive a daemon restart.
 */
export async function stagePersonaTransition(stateService: StateService, sessionId: string): Promise<void> {
  const snarkyPath = stateService.sessionStatePath(sessionId, 'snarky-message.json')
  const resumePath = stateService.sessionStatePath(sessionId, 'resume-message.json')

  await Promise.all([
    stateService.write(snarkyPath, stagedSnarkyMessage(), SnarkyMessageStateSchema),
    stateService.delete(resumePath),
  ])
}
