/**
 * Statusline availability gate.
 *
 * Snarky and resume messages exist to feed the statusline. They are separate
 * LLM calls from the session analysis — distinct profiles (`creative`,
 * `creative-long`) and distinct prompts — so they can be suppressed on their
 * own. When no statusline is configured, generating them burns real LLM spend
 * on prose that is never rendered into the user's session chrome.
 *
 * The session summary is deliberately NOT gated. Despite the shared pipeline
 * it has first-class consumers that have nothing to do with a statusline: the
 * web UI session picker and SummaryStrip (`sessions-api.ts`) and the
 * `sidekick sessions` CLI table both title sessions from `session-summary.json`.
 * Gating it would leave those untitled — a self-inflicted regression for a
 * cheap `fast-lite` classifier call.
 *
 * This module is the single chokepoint: every call site that would kick off
 * snarky/resume generation calls {@link evaluateStatuslineGate} and honours
 * its verdict. The fail-open rule and the config override live here, nowhere
 * else.
 *
 * ## Fail open, always
 *
 * The failure modes are asymmetric. Generating with no statusline wastes one
 * LLM call. Skipping with a live statusline leaves the user staring at an
 * empty statusline with no explanation. So we skip ONLY on a definitive
 * "no statusline configured"; every error, malformed file, missing probe, or
 * unexpected state generates.
 *
 * ## Escape hatch
 *
 * `features.session-summary.settings.gateMessagesOnStatusline` (default `true`).
 * Set to `false` to keep generating regardless of statusline configuration —
 * relevant for anyone reading `snarky-message.json` / `resume-message.json`
 * through the web UI State tab, the UI timeline, or `sidekick persona test`.
 *
 * @see docs/design/FEATURE-STATUSLINE.md
 */

import { checkStatuslineAvailability } from '@sidekick/core'
import type { DaemonContext } from '@sidekick/types'
import type { SkipReason } from './events.js'
import type { SessionSummaryConfig } from './types.js'
import { DEFAULT_SESSION_SUMMARY_CONFIG } from './types.js'

/**
 * Verdict returned to call sites.
 *
 * A discriminated union, so `reason` and `detail` exist only on a skip. There
 * is no meaningful "reason" for proceeding, and carrying a reason literal on
 * the generate path invites a call site to log a skip reason for work that ran.
 *
 * Deliberately shaped so additional suppression policies can be folded in
 * without touching call sites: widen {@link SkipReason}, add a branch to
 * {@link evaluateStatuslineGate}, and attach that policy's own diagnostics to
 * `detail`.
 */
export type StatuslineGateDecision =
  | { skip: false }
  | {
      skip: true
      /** Machine-readable reason, suitable for a skip event payload. */
      reason: SkipReason
      /** Free-form diagnostics spread into the debug log accompanying a skip. */
      detail: Record<string, unknown>
    }

/**
 * Read the `gateMessagesOnStatusline` override without throwing on a malformed config.
 * Anything other than an explicit `false` leaves the gate enabled.
 */
function readGateMessagesOnStatusline(ctx: DaemonContext): boolean {
  try {
    const settings = ctx.config.getFeature<SessionSummaryConfig>('session-summary').settings
    const value = (settings as Partial<SessionSummaryConfig> | undefined)?.gateMessagesOnStatusline
    if (typeof value === 'boolean') return value
  } catch {
    // Unreadable config is not evidence about the statusline — keep the default.
  }
  return DEFAULT_SESSION_SUMMARY_CONFIG.gateMessagesOnStatusline
}

/**
 * Decide whether statusline-feeding LLM work should be skipped.
 * Never throws.
 */
export async function evaluateStatuslineGate(ctx: DaemonContext): Promise<StatuslineGateDecision> {
  const gateMessagesOnStatusline = readGateMessagesOnStatusline(ctx)
  if (!gateMessagesOnStatusline) {
    return { skip: false }
  }

  const availability = await checkStatuslineAvailability(ctx.statuslineAvailability, ctx.logger)
  if (availability.available) {
    return { skip: false }
  }

  return {
    skip: true,
    reason: 'no_statusline_configured',
    detail: {
      scope: availability.scope,
      availabilityReason: availability.reason,
      gateMessagesOnStatusline,
    },
  }
}
