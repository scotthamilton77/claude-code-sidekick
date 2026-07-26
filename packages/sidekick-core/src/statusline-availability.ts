/**
 * Claude Code statusline availability probe.
 *
 * Wraps {@link detectStatuslineConfiguration} (which reads `statusLine.command`
 * from `~/.claude/settings.json` and `<project>/.claude/settings.local.json`)
 * behind the harness-agnostic {@link StatuslineAvailabilityProbe} seam, adds a
 * short TTL cache, and enforces the fail-open contract.
 *
 * ## Fail-open
 *
 * `check()` never rejects. A DEFINITIVE `'none'` is the ONLY input that yields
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
 * Rather than add a second chokidar watcher for two files, we bound staleness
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
 * 30s bounds the cost of the two file reads on hot paths while keeping the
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

/** Statuses that mean "a sidekick statusline is configured somewhere". */
const CONFIGURED_STATUSES: ReadonlySet<string> = new Set<StatuslineStatus>(['both', 'project', 'user'])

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
   * definitive-YES that config inspection cannot provide, because a
   * plugin-installed statusline leaves no settings-file footprint.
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
  /** In-flight probe, so concurrent callers share one pair of file reads. */
  private inFlight: Promise<StatuslineAvailability> | null = null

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

    // Coalesce concurrent misses onto a single detection.
    this.inFlight ??= this.probe().finally(() => {
      this.inFlight = null
    })

    return this.inFlight
  }

  invalidate(): void {
    this.cached = null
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

  private async probe(): Promise<StatuslineAvailability> {
    let value: StatuslineAvailability
    try {
      const detection = await this.detect(this.projectDir, this.homeDir)
      const status = detection?.status
      if (CONFIGURED_STATUSES.has(status)) {
        value = { available: true, scope: status, reason: 'configured' }
      } else if (detection?.indeterminate) {
        // A settings file existed but could not be read or parsed. 'none' here
        // may be a false negative, so generate.
        const error = detection.errors.map((e) => `${e.path}: ${e.error}`).join('; ')
        this.logger?.warn('Statusline settings unreadable; failing open (will generate)', { error })
        value = { available: true, scope: 'unknown', reason: 'detection-error', error }
      } else if (status === 'none') {
        // Config says no. That is NOT sufficient to suppress: a plugin-installed
        // user has a live statusline and no settings-file footprint for the
        // detector to find, so this branch is reached for every one of them.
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

    if (this.ttlMs > 0) {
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
