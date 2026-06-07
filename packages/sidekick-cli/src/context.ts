/**
 * CLI Context Builder
 *
 * Converts RuntimeShell to CLIContext for consumption handler registration.
 *
 * @see docs/design/FEATURE-REMINDERS.md §4.2 Consumption Handlers
 */

import { join } from 'node:path'
import { HandlerRegistryImpl, DaemonClient, userSidekickRoot } from '@sidekick/core'
import type { CLIContext, HandlerContext, RuntimePaths } from '@sidekick/types'
import type { RuntimeShell } from './runtime.js'
import { registerConsumptionHandlers } from '@sidekick/feature-reminders'

export interface BuildCLIContextOptions {
  runtime: RuntimeShell
  sessionId: string
  transcriptPath?: string
}

/**
 * Build CLIContext from RuntimeShell for handler registration.
 *
 * This converts the minimal RuntimeShell (bootstrap services) into a full
 * CLIContext suitable for registering consumption handlers.
 *
 * @param options - Runtime shell, session ID, transcript path
 * @returns Fully initialized CLIContext
 */
export function buildCLIContext(options: BuildCLIContextOptions): CLIContext {
  const { runtime, sessionId, transcriptPath } = options

  // Validate projectRoot - consumption handlers require project root for staging directories
  if (!runtime.projectRoot) {
    throw new Error('Cannot build CLIContext without project root - reminder consumption requires project root')
  }

  const projectRoot = runtime.projectRoot

  const paths: RuntimePaths = {
    projectDir: projectRoot,
    userConfigDir: userSidekickRoot(runtime.homeDir),
    projectConfigDir: join(projectRoot, '.sidekick'),
    // Single source: the runtime's StateService already resolves the project
    // state dir under the injected home — don't recompute and risk drift.
    projectStateDir: runtime.stateService.rootDir(),
  }

  const handlers = new HandlerRegistryImpl({
    logger: runtime.logger,
    sessionId,
    transcriptPath,
  })

  const daemon = new DaemonClient(projectRoot, runtime.logger)

  const context: CLIContext = {
    role: 'cli',
    config: runtime.config,
    logger: runtime.logger,
    assets: runtime.assets,
    paths,
    handlers,
    daemon,
  }

  // Wire context into handlers for invocation
  // The double-cast is required: CLIContext → unknown → HandlerContext (Record<string, unknown>)
  // This circular reference is contained within the factory to keep callers clean
  handlers.setContext(context as unknown as HandlerContext)

  return context
}

/**
 * Register CLI-side features.
 *
 * Currently registers:
 * - Reminder consumption handlers (read staged reminders, inject into hook responses)
 *
 * @param context - Fully initialized CLIContext
 */
export function registerCLIFeatures(context: CLIContext): void {
  registerConsumptionHandlers(context)
}
