/**
 * Statusline render heartbeat — proof that a statusline actually renders.
 *
 * ## Why this exists
 *
 * The availability gate suppresses snark and resume generation when no
 * statusline will display it. Its original evidence was configuration: read
 * Claude Code's settings files, and if none names a sidekick statusline,
 * conclude none exists.
 *
 * That is a *proxy*, and it is false on the published distribution channel.
 * `packages/sidekick-plugin/hooks/hooks.json` ships its own `statusLine`
 * command, so every plugin-installed user has a live, rendering statusline with
 * **zero settings-file footprint** — and config inspection returns a confident,
 * definitive "none" for them. `--plugin-dir` installs are invisible even to
 * `claude plugin list`. Hardening the config reader does not fix this; no
 * settings file mentions the plugin's statusline, because there isn't one.
 *
 * So the gate takes a second signal. Config detection remains the
 * definitive-NO; this heartbeat is the definitive-YES. Every mechanism that can
 * put a sidekick statusline on screen — settings, plugin `hooks.json`,
 * `--plugin-dir`, dev-mode, a wrapper script — funnels through the same
 * `sidekick statusline` process, so one signal covers all of them uniformly.
 *
 * ## Why not reuse the `statusline:rendered` log event
 *
 * It records the same fact, and this file is a deliberate second recording of
 * it. The log is NDJSON in a rotating pino sink: answering "did a statusline
 * render within the last N days" would mean parsing rotated log files on a hot
 * path, and the aggregate log rotates at 2MB keeping 2 files, so the evidence
 * expires on a schedule that has nothing to do with the question being asked.
 * A single small file with one timestamp is the right shape for a TTL probe.
 *
 * **Do not "deduplicate" this against that event.** They serve different
 * consumers and have different retention requirements.
 *
 * @see docs/design/FEATURE-STATUSLINE.md §11
 */

import * as fs from 'node:fs/promises'
import { dirname, join } from 'node:path'
import type { Logger } from '@sidekick/types'
import { projectStateDir } from './sidekick-paths.js'
import { toErrorMessage } from './error-utils.js'

/**
 * How long a heartbeat proves a statusline exists.
 *
 * Seven days, because this answers a **capability** question ("does this
 * install have a rendering statusline"), not a liveness one. That fact changes
 * only when someone edits their configuration.
 *
 * A short window would be actively harmful. The resume summary fires at session
 * start — precisely when a returning user's heartbeat is stalest — so a
 * liveness-length window (minutes) would suppress it for every plugin user
 * coming back from any break longer than the window, which is nearly every new
 * session. The failure in the other direction is bounded and self-correcting:
 * someone who removes their statusline keeps generating for at most a week.
 */
export const STATUSLINE_HEARTBEAT_TTL_MS = 7 * 24 * 60 * 60 * 1000

/**
 * Minimum interval between heartbeat writes.
 *
 * Claude Code re-renders the statusline frequently. Writing on every render
 * would put a file write on a path documented to complete in <50ms, to restate
 * a fact that changes at most once per configuration edit.
 */
export const STATUSLINE_HEARTBEAT_DEBOUNCE_MS = 10_000

/** On-disk shape. An object rather than a bare timestamp so fields can be added without a migration. */
interface StatuslineHeartbeat {
  lastRenderedAt: string
}

function heartbeatFilePath(projectDir: string, home?: string): string {
  return join(projectStateDir(projectDir, home), 'state', 'statusline-heartbeat.json')
}

/**
 * Read the last render time, or null when there is no usable heartbeat.
 *
 * Never throws and never distinguishes "absent" from "corrupt" to callers: both
 * mean "no proof a statusline rendered", and both are handled identically by
 * the gate, which falls back to config evidence.
 */
export async function readStatuslineHeartbeat(projectDir: string, home?: string): Promise<Date | null> {
  try {
    const content = await fs.readFile(heartbeatFilePath(projectDir, home), 'utf-8')
    const parsed = JSON.parse(content) as Partial<StatuslineHeartbeat>
    if (typeof parsed?.lastRenderedAt !== 'string') return null
    const at = new Date(parsed.lastRenderedAt)
    return Number.isNaN(at.getTime()) ? null : at
  } catch {
    return null
  }
}

/**
 * Has a statusline rendered recently enough to prove one exists?
 *
 * A heartbeat dated in the future is treated as fresh rather than rejected —
 * clock skew and timezone-mangled writes are not evidence that a statusline is
 * absent, and this signal must only ever be used to *permit* generation.
 */
export async function hasRecentStatuslineRender(
  projectDir: string,
  home?: string,
  now: number = Date.now(),
  ttlMs: number = STATUSLINE_HEARTBEAT_TTL_MS
): Promise<boolean> {
  const at = await readStatuslineHeartbeat(projectDir, home)
  if (!at) return false
  return now - at.getTime() < ttlMs
}

/**
 * Record that a statusline invocation happened.
 *
 * Call at the START of the statusline command, before any render logic. The
 * command's error path returns `exitCode 0` and still renders, so completing
 * successfully is not the fact worth recording — *invocation* is the honest
 * proof that something is asking sidekick for a statusline to display.
 *
 * Never throws. A statusline must not fail because a state directory is
 * read-only; the cost of a lost heartbeat is at worst one suppressed message,
 * and the gate fails open on every other axis.
 */
export async function touchStatuslineHeartbeat(
  projectDir: string,
  home?: string,
  logger?: Logger,
  now: number = Date.now(),
  debounceMs: number = STATUSLINE_HEARTBEAT_DEBOUNCE_MS
): Promise<void> {
  try {
    const previous = await readStatuslineHeartbeat(projectDir, home)
    if (previous && now - previous.getTime() < debounceMs) return

    const path = heartbeatFilePath(projectDir, home)
    await fs.mkdir(dirname(path), { recursive: true })

    const payload: StatuslineHeartbeat = { lastRenderedAt: new Date(now).toISOString() }
    // Atomic tmp+rename, matching daemon-health.ts: a torn write would read as a
    // corrupt heartbeat, which the gate treats as "no statusline" and suppresses on.
    const tmpPath = `${path}.${now}.${Math.random().toString(36).slice(2, 8)}.tmp`
    await fs.writeFile(tmpPath, JSON.stringify(payload), 'utf-8')
    await fs.rename(tmpPath, path)
  } catch (err) {
    logger?.debug('Statusline heartbeat write failed; continuing', { error: toErrorMessage(err) })
  }
}
