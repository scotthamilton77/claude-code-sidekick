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
 * Bails announce themselves on stderr. Not on stdout: that is the user's prompt
 * line for the statusline and the response protocol for hooks, so a suppressed
 * invocation can only put a stand-in there — '{}' for hooks, a blank line for
 * the text statusline, DEV_MODE_SUPPRESSED_JSON for `statusline --format=json`
 * — and the first two are byte-identical to a successful render of nothing.
 * Not on the exit code either: suppression is a legitimate state rather than an
 * error, so it stays 0. That leaves stderr, which Claude Code never renders, so
 * a notice there reaches a caller without touching the prompt. Emitted here
 * rather than at the call sites so no future bail path can forget it.
 *
 * With one designed exception: a bail whose stderr refuses the write is silent.
 * See announceSuppression.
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
 * The stdout stand-in for a suppressed `statusline --format=json`. Exported so
 * the statusline that writes it and the doctor line that quotes it cannot drift
 * apart.
 */
export const DEV_MODE_SUPPRESSED_JSON = JSON.stringify({ suppressed: 'dev-mode' })

/**
 * Announce a suppressed invocation on stderr: one notice per bail, never
 * debounced — a caller that gets no notice reads suppression as success.
 *
 * Never throws, and so not guaranteed to arrive: a closed or broken stderr
 * (EPIPE) leaves that bail silent rather than turning it into a crash. Not
 * breaking the prompt outranks delivering the notice.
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
