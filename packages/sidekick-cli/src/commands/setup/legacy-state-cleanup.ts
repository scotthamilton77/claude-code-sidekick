// packages/sidekick-cli/src/commands/setup/legacy-state-cleanup.ts
/**
 * Detect and remove pre-split runtime state left under <projectRoot>/.sidekick/.
 * Runtime state now lives in ~/.sidekick/projects/<id>/; only config remains here.
 *
 * Safety gate: never delete while a pre-upgrade daemon may still be using the
 * legacy pid/lock/token under <projectRoot>/.sidekick/.
 */
import { join } from 'node:path'
import { readFile, rm } from 'node:fs/promises'
import { fileExists } from '../../utils/fs.js'

/** State entries that the split moves out of <projectRoot>/.sidekick/. */
const LEGACY_STATE_ENTRIES = [
  'sessions',
  'state',
  'logs',
  'setup-status.json',
  'sidekickd.pid',
  'sidekickd.token',
  'sidekickd.lock',
] as const

/** Check whether the LEGACY (<projectRoot>/.sidekick) daemon pid is a live process. */
export async function isLegacyDaemonAlive(projectDir: string): Promise<boolean> {
  const legacyPid = join(projectDir, '.sidekick', 'sidekickd.pid')
  try {
    const pid = parseInt(await readFile(legacyPid, 'utf-8'), 10)
    if (!Number.isInteger(pid) || pid <= 0) return false
    process.kill(pid, 0) // throws if the process does not exist
    return true
  } catch (err) {
    // EPERM means the PID exists but is owned by another user. Liveness is
    // uncertain → treat as ALIVE (risk-asymmetric default: never delete a
    // possibly-live daemon's state). Any other error (e.g. ESRCH) means dead.
    if ((err as NodeJS.ErrnoException).code === 'EPERM') return true
    return false
  }
}

/** Return the legacy state entries present under <projectRoot>/.sidekick/. */
export async function detectLegacyState(projectDir: string): Promise<string[]> {
  const sk = join(projectDir, '.sidekick')
  const present: string[] = []
  for (const entry of LEGACY_STATE_ENTRIES) {
    if (await fileExists(join(sk, entry))) present.push(entry)
  }
  return present
}

export interface CleanLegacyStateResult {
  removed: string[]
  refused: boolean
  reason?: string
}

/**
 * Remove legacy state entries. Refuses (removes nothing) if a legacy daemon is alive.
 * Idempotent: returns removed: [] when nothing is present.
 */
export async function cleanLegacyState(projectDir: string): Promise<CleanLegacyStateResult> {
  const present = await detectLegacyState(projectDir)
  if (present.length === 0) return { removed: [], refused: false }

  if (await isLegacyDaemonAlive(projectDir)) {
    return {
      removed: [],
      refused: true,
      reason:
        'A pre-upgrade Sidekick daemon is still running against the old paths. ' +
        "Stop it first ('sidekick daemon stop' or 'sidekick daemon kill'), then re-run.",
    }
  }

  const sk = join(projectDir, '.sidekick')
  const removed: string[] = []
  for (const entry of present) {
    await rm(join(sk, entry), { recursive: true, force: true })
    removed.push(entry)
  }
  return { removed, refused: false }
}
