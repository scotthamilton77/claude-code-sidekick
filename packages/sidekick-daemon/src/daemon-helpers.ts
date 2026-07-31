import {
  computeBuildIdentity,
  reconstructTranscriptPath,
  type ConfigService,
  type SidekickConfig,
  type Logger,
} from '@sidekick/core'
import type { SessionType } from '@sidekick/types'

/**
 * Decide the session type to store for a session given the incoming hook's type.
 *
 * Subagent ('agent') hooks share the parent's sessionId, so they must NOT overwrite
 * the parent's recorded type — only interactive/non-interactive parent hooks define
 * it. Returns the value to keep stored (preserves `current` for agent/undefined).
 */
export function nextStoredSessionType(
  current: SessionType | undefined,
  incoming: SessionType | undefined
): SessionType | undefined {
  if (incoming && incoming !== 'agent') return incoming
  return current
}

// Frozen at daemon startup and reported in the handshake. See build-identity.ts.
export const VERSION: string = computeBuildIdentity()

export const IDLE_CHECK_INTERVAL_MS = 30 * 1000
export const HEARTBEAT_INTERVAL_MS = 5 * 1000
export const EVICTION_INTERVAL_MS = 5 * 60 * 1000
export const REGISTRY_HEARTBEAT_INTERVAL_MS = 60 * 60 * 1000

/**
 * How often a running daemon re-asks whether its own project has become hidden.
 *
 * Deliberately its own interval rather than a ride on the 5s heartbeat. The
 * check is one small YAML read when nobody has hidden anything — but once the
 * hidden list is non-empty and this project does not match by path, it also
 * spawns `git rev-parse` to settle the worktree question. Once a minute that is
 * free; every five seconds it is a subprocess per daemon per five seconds.
 *
 * A minute is also the exposure window: the CLI stops the daemon of the path it
 * just hid directly, so this timer only has to catch the roots it cannot reach —
 * the worktrees of a hidden repository, each of which has a daemon of its own.
 */
export const HIDDEN_CHECK_INTERVAL_MS = 60 * 1000

/** Compare two config objects and return a list of changed values. */
export function diffConfigs(
  oldConfig: SidekickConfig,
  newConfig: SidekickConfig,
  path: string[] = []
): Array<{ path: string; old: unknown; new: unknown }> {
  const changes: Array<{ path: string; old: unknown; new: unknown }> = []

  const compareObjects = (
    oldObj: Record<string, unknown>,
    newObj: Record<string, unknown>,
    currentPath: string[]
  ): void => {
    const allKeys = new Set([...Object.keys(oldObj), ...Object.keys(newObj)])

    for (const key of allKeys) {
      const oldVal = oldObj[key]
      const newVal = newObj[key]
      const keyPath = [...currentPath, key]

      if (oldVal === newVal) continue

      if (
        oldVal !== null &&
        newVal !== null &&
        typeof oldVal === 'object' &&
        typeof newVal === 'object' &&
        !Array.isArray(oldVal) &&
        !Array.isArray(newVal)
      ) {
        compareObjects(oldVal as Record<string, unknown>, newVal as Record<string, unknown>, keyPath)
      } else if (JSON.stringify(oldVal) !== JSON.stringify(newVal)) {
        changes.push({ path: keyPath.join('.'), old: oldVal, new: newVal })
      }
    }
  }

  compareObjects(oldConfig as unknown as Record<string, unknown>, newConfig as unknown as Record<string, unknown>, path)
  return changes
}

/** Resolve transcript path for a session, falling back to reconstructed path. */
export function resolveTranscriptPath(
  projectDir: string,
  sessionId: string,
  providedTranscriptPath: string | undefined,
  logger: Logger
): string {
  const transcriptPath = providedTranscriptPath ?? reconstructTranscriptPath(projectDir, sessionId)
  if (!providedTranscriptPath) {
    logger.debug('Reconstructed transcript path', { sessionId, transcriptPath })
  }
  return transcriptPath
}

/**
 * Decide whether to enqueue a cleanup task at daemon startup.
 * Skips if a cleanup ran within the interval window.
 */
export function shouldRunStartupCleanup(lastCleanupAt: number | undefined, intervalMs: number, now: number): boolean {
  if (lastCleanupAt === undefined) return true
  return now - lastCleanupAt >= intervalMs
}

/** Read persona injection enabled flag from config (defaults to true). */
export function getPersonaInjectionEnabled(config: ConfigService): boolean {
  type PersonaSettings = { personas?: { injectPersonaIntoClaude?: boolean } }
  return config.getFeature<PersonaSettings>('session-summary').settings?.personas?.injectPersonaIntoClaude ?? true
}

/** Read persistent caveman mode default from config (undefined if unset). */
export function getCavemanConfigDefault(config: ConfigService): string | undefined {
  type CavemanSettings = { personas?: { cavemanMode?: string } }
  return config.getFeature<CavemanSettings>('session-summary').settings?.personas?.cavemanMode
}
