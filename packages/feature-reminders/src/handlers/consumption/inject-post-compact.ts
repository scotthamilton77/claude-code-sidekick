/**
 * Inject compaction snapshot into PostCompact hook (CLI-side)
 *
 * The daemon returns the compaction snapshot as additionalContext in its
 * PostCompact IPC response. This handler wires PostCompact into the CLI
 * consumption pipeline so that additionalContext is forwarded to Claude Code.
 */
import type { RuntimeContext } from '@sidekick/core'
import { createConsumptionHandler } from './consumption-handler-factory.js'

export function registerInjectPostCompact(context: RuntimeContext): void {
  createConsumptionHandler(context, {
    id: 'reminders:inject-post-compact',
    hook: 'PostCompact',
  })
}
