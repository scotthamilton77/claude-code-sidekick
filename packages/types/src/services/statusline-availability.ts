/**
 * Statusline Availability Probe
 *
 * Session analysis, snarky messages, and resume messages exist primarily to
 * feed the statusline. When no statusline is configured, generating them burns
 * LLM spend on output that is never rendered into the user's session chrome.
 *
 * This module defines the *seam* — a single-method interface — so the
 * detection strategy can be swapped without touching any call site. Today the
 * only implementation reads Claude Code's `settings.json` / `settings.local.json`
 * (see `@sidekick/core` `ClaudeCodeStatuslineProbe`). A future harness supplies
 * its own implementation of this interface; call sites are unaffected.
 *
 * ## Fail-open contract
 *
 * The two failure modes are NOT symmetric:
 * - False positive (statusline absent, we generate anyway) = one wasted LLM call.
 * - False negative (statusline IS live, we skip) = the user's statusline is
 *   silently empty with no explanation. Trust-destroying.
 *
 * Therefore every implementation of {@link StatuslineAvailabilityProbe} MUST
 * report `available: true` unless it is *confident* no statusline exists.
 * `check()` must never reject: unreadable settings, malformed JSON, thrown
 * errors, and unexpected states all resolve to `available: true`.
 *
 * @see docs/design/FEATURE-STATUSLINE.md
 */

import type { StatuslineStatus } from '../setup-status.js'

/**
 * Why the probe reached its verdict. Always present in skip log payloads so a
 * skip is diagnosable and never indistinguishable from a bug.
 */
export type StatuslineAvailabilityReason =
  /** A sidekick statusline command was found in user and/or project settings. */
  | 'configured'
  /** Detection completed and definitively found no sidekick statusline. */
  | 'not-configured'
  /**
   * Settings name no statusline, but one has rendered recently — so one exists.
   *
   * This is the plugin channel: `sidekick-plugin/hooks/hooks.json` ships its own
   * `statusLine` command, giving those users a live statusline with zero
   * settings-file footprint. Config inspection returns a confident 'none' for
   * them, so a render heartbeat is the only evidence that they have one.
   */
  | 'recent-render'
  /** Detection threw or returned an unrecognised value — failing open. */
  | 'detection-error'
  /** No probe was wired into the context at all — failing open. */
  | 'probe-unavailable'

/**
 * Verdict from a statusline availability probe.
 */
export interface StatuslineAvailability {
  /**
   * True when work that feeds the statusline should proceed.
   * Only ever false on a definitive "no statusline configured" determination.
   */
  available: boolean
  /** Where the statusline was found, or 'unknown' when detection failed. */
  scope: StatuslineStatus | 'unknown'
  /** Machine-readable verdict rationale, surfaced in skip event payloads. */
  reason: StatuslineAvailabilityReason
  /** Present only when `reason` is 'detection-error'. */
  error?: string
}

/**
 * The one seam. Implementations are harness-specific; consumers are not.
 */
export interface StatuslineAvailabilityProbe {
  /**
   * Resolve whether a statusline is configured for the current project.
   * MUST NOT reject — see the fail-open contract above.
   * May serve a cached result; see {@link invalidate}.
   */
  check(): Promise<StatuslineAvailability>

  /**
   * Drop any cached verdict so the next `check()` re-reads from source.
   * Called when settings may have changed mid-session.
   */
  invalidate(): void
}
