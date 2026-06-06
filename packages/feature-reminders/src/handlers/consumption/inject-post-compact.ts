/**
 * Inject compaction snapshot into PostCompact hook (CLI-side)
 *
 * NOTE: The primary PostCompact context re-injection is delivered via the
 * daemon IPC path (daemon.handlePostCompact returns additionalContext directly).
 * This handler is forward-wiring for any future features that stage PostCompact
 * reminders via the standard staging pipeline.
 */
import type { RuntimeContext } from '@sidekick/core'
import { createConsumptionHandler } from './consumption-handler-factory.js'

export function registerInjectPostCompact(context: RuntimeContext): void {
  createConsumptionHandler(context, {
    id: 'reminders:inject-post-compact',
    hook: 'PostCompact',
  })
}
