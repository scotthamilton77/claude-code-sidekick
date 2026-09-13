/**
 * Claude Code statusline availability probe.
 *
 * Combines two signals behind the harness-agnostic
 * {@link StatuslineAvailabilityProbe} seam, adds a short TTL cache, and
 * enforces the fail-open contract.
 *
 * 1. **Configuration** — {@link detectStatuslineConfiguration} reads
 *    `statusLine.command` from all THREE settings files Claude Code honours:
 *    the user-scope `settings.json` (under `CLAUDE_CONFIG_DIR` when that is
 *    set, otherwise `<home>/.claude`), the shared, checked-in
 *    `<project>/.claude/settings.json`, and the private
 *    `<project>/.claude/settings.local.json`. This signal supplies the
 *    definitive NO.
 * 2. **Render heartbeat** — {@link hasRecentStatuslineRender}. This supplies
 *    the definitive YES, and it is the ONLY signal produced by a user whose
 *    `statusLine.command` does not spell "sidekick" — a wrapper script, a shell
 *    function. That command still executes `sidekick statusline`, so
 *    configuration inspection alone would suppress those users permanently.
 *
 * ## Fail-open
 *
 * `check()` never rejects. A DEFINITIVE `'none'` from configuration, with no
 * recent render to contradict it, is the ONLY input that yields
 * `available: false`. A thrown error, an unreadable or malformed settings
 * file, or an unrecognised status value all resolve to `available: true` with
 * `reason: 'detection-error'`.
 *
 * Note we deliberately use {@link detectStatuslineConfiguration} rather than
 * `detectActualStatusline`: the latter collapses an unreadable or malformed
 * settings file into `'none'`, which would let a single stray comma in
 * `settings.json` silently suppress generation for a user who does have a
 * statusline. The richer detection reports that case as `indeterminate` and we
 * fail open on it.
 *
 * ## Caching
 *
 * A verdict is cached for {@link DEFAULT_STATUSLINE_TTL_MS}. The daemon's
 * existing `ConfigWatcher` is NOT a viable invalidation source: it watches
 * `.sidekick/` config dirs and the assets dir, never `.claude/settings*.json`.
 * Rather than add a second chokidar watcher for those files, we bound staleness
 * with a short TTL — a user who configures a statusline mid-session waits at
 * most the TTL before generation resumes, and `invalidate()` is available for
 * callers that learn of a change out of band.
 *
 * @see docs/design/FEATURE-STATUSLINE.md
 */

import type { Logger, StatuslineAvailability, StatuslineAvailabilityProbe, StatuslineStatus } from '@sidekick/types'
import { detectStatuslineConfiguration, type StatuslineDetection } from './plugin-detector.js'
import { hasRecentStatuslineRender } from './statusline-heartbeat.js'
import { toErrorMessage } from './error-utils.js'

/**
 * How long a verdict is reused before re-reading the settings files.
 *
 * 30s bounds the cost of the settings reads on hot paths while keeping the
 * mid-session "I just added a statusline" window short enough not to strand
 * anyone. Skipping is the only outcome the cache can get wrong for longer than
 * a moment, and the skip is logged with its reason.
 */
export const DEFAULT_STATUSLINE_TTL_MS = 30_000

/**
 * Harness-specific detector signature. Defaults to Claude Code's settings
 * reader; a different harness supplies its own without touching call sites.
 */
export type StatuslineDetector = (projectDir: string, homeDir: string) => Promise<StatuslineDetection>

/**
 * Every {@link StatuslineStatus}, classified as "a sidekick statusline is
 * configured somewhere" or not.
 *
 * A `Record` and not a `Set`, deliberately. A record keyed by the union is
 * exhaustive: adding a member to `StatuslineStatus` stops THIS FILE compiling
 * until someone classifies it. A `Set` annotated as `ReadonlySet<string>` — the
 * previous shape — silently omits new members instead, and an omitted member
 * falls through to the unrecognised-status branch in {@link
 * ClaudeCodeStatuslineProbe.probe}, which warn-logs and reports
 * `detection-error` for a perfectly healthy statusline. That is precisely how
 * `'local'` (`<project>/.claude/settings.local.json`) came to be missing here.
 */
const STATUS_IS_CONFIGURED: Readonly<Record<StatuslineStatus, boolean>> = {
  user: true,
  project: true,
  local: true,
  both: true,
  none: false,
}

export interface ClaudeCodeStatuslineProbeOptions {
  projectDir: string
  homeDir: string
  logger?: Logger
  /** Cache lifetime in ms. Pass 0 to disable caching. */
  ttlMs?: number
  /** Override the detector (harness seam / test injection). */
  detect?: StatuslineDetector
  /**
   * Override the render-heartbeat probe (test injection).
   *
   * Defaults to {@link hasRecentStatuslineRender}. This is the SECOND signal: a
   * definitive-YES that config inspection cannot provide, because a command that
   * renders sidekick need not name it.
   */
  hasRecentRender?: (projectDir: string, homeDir: string) => Promise<boolean>
}

/**
 * Statusline availability probe backed by Claude Code settings files.
 */
export class ClaudeCodeStatuslineProbe implements StatuslineAvailabilityProbe {
  private readonly projectDir: string
  private readonly homeDir: string
  private readonly logger?: Logger
  private readonly ttlMs: number
  private readonly detect: StatuslineDetector
  private readonly hasRecentRender: (projectDir: string, homeDir: string) => Promise<boolean>

  private cached: { value: StatuslineAvailability; expiresAt: number } | null = null
  /** In-flight probe, so concurrent callers share one round of file reads. */
  private inFlight: Promise<StatuslineAvailability> | null = null
  /**
   * Bumped by {@link invalidate}. Each probe records the epoch it started in
   * and declines to populate the cache once that epoch is stale, so an
   * `invalidate()` racing an in-flight probe cannot be silently undone a moment
   * later by that probe writing its PRE-CHANGE verdict back under a fresh TTL.
   */
  private epoch = 0

  constructor(options: ClaudeCodeStatuslineProbeOptions) {
    this.projectDir = options.projectDir
    this.homeDir = options.homeDir
    this.logger = options.logger
    this.ttlMs = options.ttlMs ?? DEFAULT_STATUSLINE_TTL_MS
    this.detect = options.detect ?? detectStatuslineConfiguration
    this.hasRecentRender =
      options.hasRecentRender ?? ((projectDir, homeDir) => hasRecentStatuslineRender(projectDir, homeDir))
  }

  async check(): Promise<StatuslineAvailability> {
    const now = Date.now()
    if (this.cached && this.cached.expiresAt > now) {
      return this.cached.value
    }

    // Coalesce concurrent misses onto a single detection — but only misses that
    // do NOT straddle an invalidate(), which disowns the outstanding probe.
    if (!this.inFlight) {
      const inFlight: Promise<StatuslineAvailability> = this.probe(this.epoch).finally(() => {
        // Retire only OUR probe. invalidate() may already have disowned it, and
        // a successor probe must not be cleared by this one settling late.
        if (this.inFlight === inFlight) this.inFlight = null
      })
      this.inFlight = inFlight
    }

    return this.inFlight
  }

  /**
   * Drop the cached verdict AND disown any probe already in flight, so the next
   * `check()` genuinely re-reads from source — which is what the
   * `StatuslineAvailabilityProbe` contract promises.
   *
   * Clearing the cache alone does not deliver that. An outstanding probe
   * settles *after* the invalidation and writes its pre-change verdict into the
   * cache with a full fresh TTL; and until it settles, the very next `check()`
   * joins it and receives that same pre-change verdict. So both handles have to
   * go: the epoch bump stops the late write, and dropping `inFlight` stops the
   * next caller from subscribing to an answer that predates the change.
   */
  invalidate(): void {
    this.cached = null
    this.inFlight = null
    this.epoch++
  }

  /**
   * Has a statusline rendered recently? Never throws.
   *
   * A heartbeat probe that fails tells us nothing about whether a statusline
   * exists, and this signal exists only to PERMIT generation — so an error
   * resolves to `false`, leaving the config verdict to stand rather than
   * fabricating permission. The config path has its own fail-open handling.
   */
  private async checkRecentRender(): Promise<boolean> {
    try {
      return await this.hasRecentRender(this.projectDir, this.homeDir)
    } catch (err) {
      this.logger?.debug('Statusline heartbeat probe failed; relying on config verdict', {
        error: toErrorMessage(err),
      })
      return false
    }
  }

  /**
   * @param epoch - The cache generation this probe was started in. A verdict
   *   from a stale epoch is discarded rather than cached: `invalidate()` has
   *   since told callers the world changed, and re-installing the old answer
   *   would resurrect it for a full TTL.
   */
  private async probe(epoch: number): Promise<StatuslineAvailability> {
    let value: StatuslineAvailability
    try {
      const detection = await this.detect(this.projectDir, this.homeDir)
      const status = detection?.status
      if (STATUS_IS_CONFIGURED[status]) {
        value = { available: true, scope: status, reason: 'configured' }
      } else if (detection?.indeterminate) {
        // A settings file existed but could not be read or parsed. 'none' here
        // may be a false negative, so generate.
        const error = detection.errors.map((e) => `${e.path}: ${e.error}`).join('; ')
        this.logger?.warn('Statusline settings unreadable; failing open (will generate)', { error })
        value = { available: true, scope: 'unknown', reason: 'detection-error', error }
      } else if (status === 'none') {
        // Config says no. That is NOT sufficient to suppress: a command the
        // detector cannot recognise — a wrapper script, a shell function — still
        // executes `sidekick statusline` and still renders, and lands here.
        // Consult the second signal before taking work away.
        if (await this.checkRecentRender()) {
          value = { available: true, scope: 'unknown', reason: 'recent-render' }
        } else {
          value = { available: false, scope: 'none', reason: 'not-configured' }
        }
      } else {
        // Unrecognised shape from a detector we do not control — fail open.
        this.logger?.warn('Unrecognised statusline detection result; failing open', { status })
        value = {
          available: true,
          scope: 'unknown',
          reason: 'detection-error',
          error: `unrecognised status: ${String(status)}`,
        }
      }
    } catch (err) {
      const error = toErrorMessage(err)
      this.logger?.warn('Statusline detection failed; failing open (will generate)', { error })
      value = { available: true, scope: 'unknown', reason: 'detection-error', error }
    }

    if (this.ttlMs > 0 && epoch === this.epoch) {
      this.cached = { value, expiresAt: Date.now() + this.ttlMs }
    }
    return value
  }
}

/**
 * The single gate function. Every call site consults availability through
 * here so the fail-open rule lives in exactly one place.
 *
 * Never throws. A missing probe means the runtime did not wire one up, which
 * is not evidence that a statusline is absent — so it fails open too.
 */
export async function checkStatuslineAvailability(
  probe: StatuslineAvailabilityProbe | undefined,
  logger?: Logger
): Promise<StatuslineAvailability> {
  if (!probe) {
    return { available: true, scope: 'unknown', reason: 'probe-unavailable' }
  }
  try {
    const result = await probe.check()
    // Defensive: a third-party probe could return a malformed verdict.
    if (typeof result?.available !== 'boolean') {
      logger?.warn('Statusline probe returned a malformed verdict; failing open')
      return { available: true, scope: 'unknown', reason: 'detection-error', error: 'malformed probe result' }
    }
    return result
  } catch (err) {
    const error = toErrorMessage(err)
    logger?.warn('Statusline probe threw; failing open (will generate)', { error })
    return { available: true, scope: 'unknown', reason: 'detection-error', error }
  }
}
