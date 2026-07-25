/**
 * Statusline availability gate.
 *
 * Session analysis, snarky messages, and resume messages exist primarily to
 * feed the statusline. When no statusline is configured, generating them burns
 * real LLM spend on output that is never rendered.
 *
 * This module is the single chokepoint: every call site that would kick off
 * that LLM work calls {@link evaluateStatuslineGate} and honours its verdict.
 * The fail-open rule and the config override live here and nowhere else.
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
 * `features.session-summary.settings.requireStatusline` (default `true`).
 * Set to `false` to keep generating regardless of statusline configuration —
 * relevant for anyone consuming `session-summary.json`, `snarky-message.json`,
 * or `resume-message.json` through the web UI, the `sessions` CLI command, or
 * programmatically.
 *
 * @see docs/design/FEATURE-STATUSLINE.md
 */

import { checkStatuslineAvailability } from '@sidekick/core'
import type { DaemonContext, StatuslineAvailability } from '@sidekick/types'
import type { SessionSummaryConfig } from './types.js'
import { DEFAULT_SESSION_SUMMARY_CONFIG } from './types.js'

/** Verdict returned to call sites. */
export interface StatuslineGateDecision {
  /** True only when we are confident no statusline will consume the output. */
  skip: boolean
  /** Machine-readable reason, suitable for a skip event payload. */
  reason: 'no_statusline_configured'
  /** Diagnostic detail for the debug log accompanying a skip. */
  detail: {
    scope: StatuslineAvailability['scope']
    availabilityReason: StatuslineAvailability['reason']
    requireStatusline: boolean
  }
}

/**
 * Read the `requireStatusline` override without throwing on a malformed config.
 * Anything other than an explicit `false` leaves the gate enabled.
 */
function readRequireStatusline(ctx: DaemonContext): boolean {
  try {
    const settings = ctx.config.getFeature<SessionSummaryConfig>('session-summary').settings
    const value = (settings as Partial<SessionSummaryConfig> | undefined)?.requireStatusline
    if (typeof value === 'boolean') return value
  } catch {
    // Unreadable config is not evidence about the statusline — keep the default.
  }
  return DEFAULT_SESSION_SUMMARY_CONFIG.requireStatusline
}

/**
 * Decide whether statusline-feeding LLM work should be skipped.
 * Never throws.
 */
export async function evaluateStatuslineGate(ctx: DaemonContext): Promise<StatuslineGateDecision> {
  const requireStatusline = readRequireStatusline(ctx)

  const generate = (availability: StatuslineAvailability): StatuslineGateDecision => ({
    skip: false,
    reason: 'no_statusline_configured',
    detail: {
      scope: availability.scope,
      availabilityReason: availability.reason,
      requireStatusline,
    },
  })

  if (!requireStatusline) {
    return generate({ available: true, scope: 'unknown', reason: 'probe-unavailable' })
  }

  const availability = await checkStatuslineAvailability(ctx.statuslineAvailability, ctx.logger)
  if (availability.available) {
    return generate(availability)
  }

  return {
    skip: true,
    reason: 'no_statusline_configured',
    detail: {
      scope: availability.scope,
      availabilityReason: availability.reason,
      requireStatusline,
    },
  }
}
