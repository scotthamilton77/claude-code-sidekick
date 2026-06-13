import { sessionState } from '@sidekick/core'
import {
  CavemanModeStateSchema,
  type CavemanModeState,
  type CavemanLevel,
  type CavemanActiveLevel,
} from '@sidekick/types'

/**
 * Session caveman state descriptor. Independent of session-persona.json because
 * caveman can be active with no persona selected.
 * Default: null (file absent until a level is set).
 */
export const CavemanModeDescriptor = sessionState('caveman-mode.json', CavemanModeStateSchema, {
  defaultValue: null,
})

/**
 * Resolve the effective caveman level.
 * Per-session state wins; otherwise the persistent config default; otherwise 'off'.
 * Pure — callers supply the inputs so daemon and statusline share one rule.
 */
export function resolveCavemanLevel(
  perSession: CavemanModeState | null,
  persistentDefault: CavemanLevel | undefined
): CavemanLevel {
  return perSession?.level ?? persistentDefault ?? 'off'
}

const CARVE_OUT =
  'Write security warnings, irreversible-action confirmations, and multi-step sequences in full normal prose.'

const DIRECTIVES: Record<CavemanActiveLevel, string> = {
  lite:
    'Caveman mode (lite). Respond tight: drop filler, hedging, and pleasantries. Keep articles and full sentences. ' +
    'Technical terms, code blocks, and error strings stay exact. ' +
    CARVE_OUT,
  full:
    'Caveman mode (full). Respond terse like smart caveman. Drop articles, filler, pleasantries, hedging. Fragments OK. ' +
    "Short synonyms (big not extensive, fix not 'implement a solution for'). " +
    'Technical terms, code blocks, and error strings stay exact. ' +
    CARVE_OUT,
  ultra:
    'Caveman mode (ultra). Terse caveman + abbreviate prose words (DB, auth, config, req, res, fn, impl). ' +
    'Strip conjunctions. Arrows for causality (X → Y). One word when one word enough. ' +
    'Never abbreviate code symbols, function names, API names, or error strings. ' +
    CARVE_OUT,
}

/** Build the compact caveman directive injected in place of the persona-voice reminder. */
export function buildCavemanDirective(level: CavemanActiveLevel): string {
  return DIRECTIVES[level]
}
