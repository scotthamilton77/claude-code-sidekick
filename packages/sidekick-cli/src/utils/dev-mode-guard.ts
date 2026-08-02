/**
 * Dev-mode conflict detection guard for the CLI package.
 *
 * Dev-mode hooks pass --force-dev-mode to identify themselves.
 * Plugin hooks (no --force-dev-mode) bail early if devMode flag is set,
 * letting the dev-mode hooks win. Safety net: if --force-dev-mode is
 * passed but the devMode flag is off, auto-correct it.
 *
 * Fail-closed policy: if the devMode flag is not confirmed true but
 * dev-mode hooks are registered in settings files, the published hook
 * defers to dev-mode (bail) rather than risking a double-execution.
 * Use SIDEKICK_FORCE_PUBLISHED=1 to override when intentionally testing
 * the published bundle inside a dev-mode project.
 *
 * Every bail announces itself on stderr. Suppression is a legitimate state,
 * not an error — so the exit code stays 0 and the caller still writes a
 * stand-in payload on stdout rather than a rendered one. There are three,
 * across the two callers: '{}' for hooks, a blank line for the text
 * statusline, and '{"suppressed":"dev-mode"}' for `statusline --format=json`.
 *
 * Only that last one names the state, because it is the only stdout here that
 * is neither the user's prompt line nor a fixed protocol no-op. The other two
 * are byte-identical to a successful render of nothing, which makes
 * suppression invisible to any script, harness, or human driving those
 * commands directly. stderr is the one channel that resolves it uniformly:
 * Claude Code reads stdout for the prompt line and never renders stderr, so a
 * notice here is observable to a caller without ever touching the prompt.
 * Emitted here rather than at the call sites so that one decision lives in one
 * place and no future bail path can forget it.
 */
import os from 'node:os'
import type { Logger } from '@sidekick/core'
import { SetupStatusService, toErrorMessage, detectDevModeFromSettings } from '@sidekick/core'

/**
 * Result of dev-mode conflict check.
 * - 'proceed': caller should continue with normal execution
 * - 'bail': caller should return an empty/no-op response immediately
 */
export type DevModeGuardResult = 'proceed' | 'bail'

/**
 * Stable prefix on every suppression notice. Scripts grep for this to tell a
 * suppressed invocation from a successful empty one; keep it byte-stable.
 */
export const DEV_MODE_SUPPRESSION_PREFIX = '[sidekick] suppressed:'

/**
 * Announce a suppressed invocation on stderr — once per bail, never debounced.
 *
 * Not debounced on purpose: a caller that gets no notice cannot distinguish
 * suppression from success, which is the exact defect this exists to close.
 * One invocation, one notice.
 *
 * Never throws. A closed or broken stderr (EPIPE) must not turn a legitimate
 * suppression into a crash — the statusline's job is to never break the
 * prompt, and that outranks delivering the notice.
 */
function announceSuppression(callerLabel: string, reason: string, remedy: string): void {
  try {
    process.stderr.write(`${DEV_MODE_SUPPRESSION_PREFIX} ${callerLabel} did not run — ${reason}. ${remedy}\n`)
  } catch {
    // Intentionally ignored; see above.
  }
}

/**
 * Check for dev-mode conflicts and auto-correct the devMode flag if needed.
 *
 * When forceDevMode is true (dev-mode hooks), ensures the devMode flag is on.
 * When forceDevMode is false/undefined (plugin hooks), checks the devMode flag
 * and returns 'bail' if dev-mode is active (plugin should defer to dev-mode hooks).
 * Fail-closed: if the flag is not confirmed true but dev-mode hooks are present,
 * bail rather than proceeding.
 *
 * @param projectRoot - Project root directory
 * @param forceDevMode - Whether --force-dev-mode was passed
 * @param logger - Logger for diagnostics
 * @param callerLabel - Label for log messages identifying the caller
 * @param home - Optional injected user home so the setup-status read/write
 *   resolves under the same root as the caller's other state.
 * @returns 'proceed' to continue execution, 'bail' to return empty response
 */
export async function checkDevModeConflict(
  projectRoot: string,
  forceDevMode: boolean | undefined,
  logger: Logger,
  callerLabel: string,
  home?: string
): Promise<DevModeGuardResult> {
  if (forceDevMode) {
    try {
      const setupService = new SetupStatusService(projectRoot, { homeDir: home })
      const devMode = await setupService.getDevMode()
      if (!devMode) {
        logger.warn(`Dev-mode ${callerLabel} running but devMode flag is off — auto-correcting`, {
          caller: callerLabel,
        })
        await setupService.setDevMode(true)
      }
    } catch (err) {
      logger.warn(`Failed to auto-correct devMode flag for ${callerLabel}`, {
        error: toErrorMessage(err),
        caller: callerLabel,
      })
    }
    return 'proceed'
  }

  // Escape hatch: intentionally exercise the published bundle inside a dev-mode project.
  if (process.env.SIDEKICK_FORCE_PUBLISHED === '1') {
    logger.info(`SIDEKICK_FORCE_PUBLISHED=1 — ${callerLabel} proceeding on published bundle`, {
      caller: callerLabel,
    })
    return 'proceed'
  }

  let devMode = false
  let flagReadable = true
  try {
    devMode = await new SetupStatusService(projectRoot, { homeDir: home }).getDevMode()
  } catch (err) {
    flagReadable = false
    logger.warn(`Failed to read devMode flag for ${callerLabel}`, {
      error: toErrorMessage(err),
      caller: callerLabel,
    })
  }

  if (devMode) {
    logger.debug(`Dev-mode active, ${callerLabel} bailing early (let dev-mode hooks win)`, {
      caller: callerLabel,
      devMode,
    })
    announceSuppression(
      callerLabel,
      'dev-mode is active, so this published-bundle invocation is deferring to the dev-mode hooks',
      'Pass --force-dev-mode to run it anyway.'
    )
    return 'bail'
  }

  // Flag not confirmed true. Fail CLOSED if dev-mode hooks are installed.
  const markersPresent = await detectDevModeFromSettings(projectRoot, home ?? os.homedir()).catch(() => false)
  if (markersPresent) {
    const reason = flagReadable ? 'devMode flag is off' : 'devMode flag is unreadable'
    logger.warn(`Dev-mode hooks installed but ${reason}; ${callerLabel} deferring to dev-mode (fail-closed)`, {
      caller: callerLabel,
    })
    announceSuppression(
      callerLabel,
      `dev-mode hooks are installed but ${reason}, so the published bundle is deferring (fail-closed)`,
      "Run 'sidekick doctor --only=build-identity' to inspect, or pass --force-dev-mode."
    )
    return 'bail'
  }

  return 'proceed'
}
