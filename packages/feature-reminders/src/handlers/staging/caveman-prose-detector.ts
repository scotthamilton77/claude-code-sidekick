/**
 * Prose caveman detection — catch caveman level changes phrased in natural
 * language at the `UserPromptSubmit` hook (raw prompt, fires before that turn's
 * reminder is staged so the change applies immediately).
 *
 * Two hard constraints keep this safe (v1, deterministic regex — no LLM):
 *   1. STATE GATE — only scans when caveman is already active (currentLevel !==
 *      'off'). This eliminates the "in normal mode the app does X" false-
 *      positive class; activation from off comes only via structured signals or
 *      the CLI.
 *   2. KEYWORD ANCHOR — requires the literal token "caveman"; an intent token
 *      must sit within WINDOW tokens of it (either order). Nearest token wins.
 *
 * Deliberate v1 gaps (documented, not silent): anchorless "normal mode" / "be
 * brief" are not matched (→ sidekick-c01i); the visible statusline is the
 * safety net for a missed off.
 *
 * @see docs/plans/2026-06-13-caveman-mode.md (Phase 2, Task 10)
 * @see docs/superpowers/specs/2026-06-13-caveman-mode-design.md §5b
 */
import type { CavemanLevel, DaemonContext, HandlerContext, RuntimeContext, SidekickEvent } from '@sidekick/types'
import { isDaemonContext } from '@sidekick/types'
import { isHookEvent, isUserPromptSubmitEvent, SessionStateAccessor } from '@sidekick/core'
import { CavemanModeDescriptor, resolveCavemanLevel } from '@sidekick/feature-session-summary'
import { applyDetectedCaveman } from './caveman-detection'

const LEVEL_TOKENS = new Set<string>(['lite', 'full', 'ultra'])
const OFF_TOKENS = new Set<string>(['off', 'stop', 'disable', 'done'])
const WINDOW = 3

/** Minimal config shape for reading the persistent caveman default. */
interface CavemanConfigShape {
  personas?: { cavemanMode?: CavemanLevel }
}

/**
 * Detect a prose caveman directive. Returns the requested level (or 'off'), or
 * null. Gated: returns null unless caveman is currently active. Anchored:
 * requires the literal token "caveman" with an intent token within WINDOW
 * tokens (either order). Returns null when the requested level is unchanged.
 */
export function detectCavemanProseDirective(
  prompt: string,
  currentLevel: CavemanLevel
): { level: CavemanLevel } | null {
  if (currentLevel === 'off') return null
  const tokens = prompt
    .toLowerCase()
    .split(/[^a-z]+/)
    .filter(Boolean)
  const anchors = tokens.flatMap((t, i) => (t === 'caveman' ? [i] : []))
  if (anchors.length === 0) return null

  let best: { level: CavemanLevel; dist: number } | null = null
  for (const a of anchors) {
    for (let j = Math.max(0, a - WINDOW); j <= Math.min(tokens.length - 1, a + WINDOW); j++) {
      const t = tokens[j]
      let lvl: CavemanLevel | null = null
      if (LEVEL_TOKENS.has(t)) lvl = t as CavemanLevel
      else if (OFF_TOKENS.has(t) || (t === 'no' && tokens[j + 1] === 'more')) lvl = 'off'
      if (lvl) {
        const dist = Math.abs(j - a)
        if (!best || dist < best.dist) best = { level: lvl, dist }
      }
    }
  }
  if (!best || best.level === currentLevel) return null
  return { level: best.level }
}

/**
 * Register the prose caveman detector (daemon-only) on the `UserPromptSubmit`
 * hook. On a detected change it writes state and re-stages via
 * `applyDetectedCaveman`, so the level takes effect this turn regardless of
 * handler order — staging is idempotent-by-id, so re-staging never duplicates.
 */
export function registerCavemanProseDetection(context: RuntimeContext): void {
  if (!isDaemonContext(context)) return

  context.handlers.register({
    id: 'reminders:caveman-detect-prose',
    priority: 60, // run detection early among UserPromptSubmit handlers; exact order is not load-bearing
    filter: { kind: 'hook', hooks: ['UserPromptSubmit'] },
    handler: async (event: SidekickEvent, ctx: HandlerContext) => {
      if (!isDaemonContext(ctx as unknown as RuntimeContext)) return
      if (!isHookEvent(event) || !isUserPromptSubmitEvent(event)) return
      // Cheap anchor pre-check: the matcher can't fire without the literal
      // "caveman" token, so skip the state read + config resolve entirely for
      // prompts that lack it (the overwhelming common case). Substring rather
      // than \b so we never skip a prompt the tokenizer would still anchor.
      if (!event.payload.prompt.toLowerCase().includes('caveman')) return
      const dctx = ctx as unknown as DaemonContext
      const sessionId = event.context.sessionId
      const perSession = (await new SessionStateAccessor(dctx.stateService, CavemanModeDescriptor).read(sessionId)).data
      const configDefault =
        dctx.config.getFeature<CavemanConfigShape>('session-summary').settings?.personas?.cavemanMode
      const currentLevel = resolveCavemanLevel(perSession, configDefault)
      const hit = detectCavemanProseDirective(event.payload.prompt, currentLevel)
      if (hit) await applyDetectedCaveman(dctx, sessionId, { level: hit.level, source: 'detected-prose' })
    },
  })
}
