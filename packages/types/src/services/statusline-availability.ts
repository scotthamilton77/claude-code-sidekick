/**
 * Statusline Availability Probe
 *
 * Snarky messages and resume messages exist to feed the statusline. When no
 * statusline is configured, generating them burns LLM spend on output that is
 * never rendered into the user's session chrome.
 *
 * ## Session analysis is explicitly OUT of scope
 *
 * This probe gates snarky and resume generation and nothing else. The session
 * summary is deliberately NOT gated, despite sharing their pipeline: the web UI
 * session picker (`sidekick-ui/server/sessions-api.ts`), the SummaryStrip, and
 * the `sidekick sessions` table all take their session titles from
 * `session-summary.json`, so suppressing it would leave every session untitled
 * to save one cheap `fast-lite` call. A second harness implementing this seam
 * inherits that boundary — widening it to the summary is a regression, not an
 * optimisation.
 *
 * This module defines the *seam* — {@link StatuslineAvailabilityProbe.check}
 * plus {@link StatuslineAvailabilityProbe.invalidate} — so the detection
 * strategy can be swapped without touching any call site. Today the only
 * implementation is `@sidekick/core`'s `ClaudeCodeStatuslineProbe`, which
 * combines two signals: Claude Code's three settings files (the definitive NO)
 * and a render heartbeat (the definitive YES, and the only evidence left
 * anywhere on disk by a statusline whose configured command does not name
 * sidekick). A future harness
 * supplies its own implementation; call sites are unaffected.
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
 * A *missing* settings file is not one of those cases. ENOENT is real evidence
 * that nothing is configured there, so it is the ordinary route to
 * `available: false` — not a fail-open. What fails open is being unable to find
 * out: a file that exists but cannot be read or parsed.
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
  /**
   * Detection definitively found no sidekick statusline, and nothing has
   * rendered recently enough to contradict that.
   *
   * A settings file naming a FOREIGN statusline command (`starship prompt`, a
   * hand-rolled script) is definitive evidence just as a missing file is, and
   * suppresses. That is safe only because the render heartbeat is the
   * definitive-YES: a wrapper whose command string omits "sidekick" still
   * *executes* `sidekick statusline`, so the misjudgement self-heals after one
   * render.
   */
  | 'not-configured'
  /**
   * Settings name no statusline, but one has rendered recently — so one exists.
   *
   * A configured command need not name sidekick to run it: a wrapper script or
   * shell function executes `sidekick statusline` under a name the detector
   * cannot recognise. Config inspection returns a confident 'none' for those
   * users, so a render heartbeat is the only evidence that they have one.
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
