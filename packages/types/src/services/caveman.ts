import { z } from 'zod'

/** Caveman intensity levels. `off` means caveman mode is inactive. */
export const CAVEMAN_LEVELS = ['off', 'lite', 'full', 'ultra'] as const
export type CavemanLevel = (typeof CAVEMAN_LEVELS)[number]
/** Active (non-off) levels. */
export type CavemanActiveLevel = Exclude<CavemanLevel, 'off'>

/** How the current per-session caveman level was set. Diagnostic only. */
export const CAVEMAN_SOURCES = ['cli', 'detected-command', 'detected-tooluse', 'detected-prose'] as const
export type CavemanSource = (typeof CAVEMAN_SOURCES)[number]

export const CavemanModeStateSchema = z.object({
  level: z.enum(CAVEMAN_LEVELS),
  source: z.enum(CAVEMAN_SOURCES),
  updatedAt: z.string(),
})
export type CavemanModeState = z.infer<typeof CavemanModeStateSchema>
