/**
 * Reminder State Domain Types
 *
 * Schemas for PR baseline, verification tools, reminder throttle, staged reminders,
 * and compaction history state. Persisted to `<stateRoot>/sessions/{sessionId}/state/`.
 *
 * `<stateRoot>` is the per-project runtime-state dir `~/.sidekick/projects/<encoded-project-path>/`
 * (see `projectStateDir()` in `packages/sidekick-core/src/sidekick-paths.ts`). It is NOT
 * `<projectRoot>/.sidekick/`, which holds committable config only — no runtime state is
 * written inside the repo.
 *
 * @see docs/design/FEATURE-REMINDERS.md
 * @see docs/plans/2026-03-05-dynamic-vc-tool-tracking-design.md
 * @see docs/plans/2026-03-08-generic-reminder-throttle-design.md
 */

import { z } from 'zod'
import { HOOK_NAMES } from '../hook-events.js'
import type { CompactionEntry } from './transcript.js'

// ============================================================================
// PR Baseline State Schema
// ============================================================================

/**
 * Zod schema for PR baseline state.
 * Type definition: see PRBaselineState in ./staging.ts
 *
 * Location: `<stateRoot>/sessions/{sessionId}/state/pr-baseline.json`
 *
 * @see docs/design/FEATURE-REMINDERS.md
 */
export const PRBaselineStateSchema = z.object({
  /** Turn count when VC was consumed */
  turnCount: z.number(),
  /** Tool uses in that turn */
  toolsThisTurn: z.number(),
  /** Unix timestamp (ms) when baseline was set */
  timestamp: z.number(),
})

// ============================================================================
// VC Unverified State Schema
// ============================================================================

/**
 * Zod schema for VC unverified state.
 * Type definition: see VCUnverifiedState in ./staging.ts
 *
 * Location: `<stateRoot>/sessions/{sessionId}/state/vc-unverified.json`
 *
 * @see docs/design/FEATURE-REMINDERS.md
 */
export const VCUnverifiedStateSchema = z.object({
  /** Whether there are unverified changes */
  hasUnverifiedChanges: z.boolean(),
  /** Number of VC skips in this session */
  cycleCount: z.number(),
  /** Metrics when state was set */
  setAt: z.object({
    /** Unix timestamp (ms) */
    timestamp: z.number(),
    /** Turn count when set */
    turnCount: z.number(),
    /** Tool uses in that turn */
    toolsThisTurn: z.number(),
    /** Total tool count at that point */
    toolCount: z.number(),
  }),
  /** Last classification result */
  lastClassification: z.object({
    /** Classification category */
    category: z.string(),
    /** Classification confidence */
    confidence: z.number(),
  }),
})

// ============================================================================
// Verification Tools State Schema
// ============================================================================

/**
 * Zod schema for per-tool verification status.
 * Tracks whether each verification tool (build, test, etc.) needs re-running.
 *
 * Location: `<stateRoot>/sessions/{sessionId}/state/verification-tools.json`
 *
 * @see docs/plans/2026-03-05-dynamic-vc-tool-tracking-design.md
 */
export const VerificationToolStatusSchema = z.object({
  /** Current state: staged (needs run), verified (recently run), cooldown (post-verified, counting edits) */
  status: z.enum(['staged', 'verified', 'cooldown']),
  /** Number of qualifying file edits since last verification */
  editsSinceVerified: z.number(),
  /** Unix timestamp (ms) when last verified, null if never */
  lastVerifiedAt: z.number().nullable(),
  /** Unix timestamp (ms) when last staged, null if never */
  lastStagedAt: z.number().nullable(),
  /** tool_id of the pattern that last matched (metadata for future scope-aware logic) */
  lastMatchedToolId: z.string().nullable().optional(),
  /** Scope of the last matched pattern */
  lastMatchedScope: z.enum(['project', 'package', 'file']).nullable().optional(),
})

export type VerificationToolStatusState = z.infer<typeof VerificationToolStatusSchema>

/** Map of tool name → verification status */
export const VerificationToolsStateSchema = z.record(z.string(), VerificationToolStatusSchema)

export type VerificationToolsState = z.infer<typeof VerificationToolsStateSchema>

// ============================================================================
// Reminder Throttle State Schema
// ============================================================================

/**
 * Template variables kept for re-resolving a throttled reminder's text.
 *
 * Only the interpolation inputs are stored, never the resolved text — the
 * reminder body is re-read from its YAML asset on every re-stage so that
 * mid-session asset edits take effect. Values are restricted to JSON scalars
 * because that is all `interpolateTemplate` substitutes.
 */
export const ThrottleTemplateContextSchema = z.record(z.string(), z.union([z.string(), z.number(), z.boolean()]))

export type ThrottleTemplateContext = z.infer<typeof ThrottleTemplateContextSchema>

/**
 * Per-reminder throttle entry.
 * Stores the turn anchor, target hook, and template variables for re-staging.
 *
 * Location: `<stateRoot>/sessions/{sessionId}/state/reminder-throttle.json`
 *
 * @see docs/plans/2026-03-08-generic-reminder-throttle-design.md
 */
export const ReminderThrottleEntrySchema = z.object({
  /**
   * `metrics.turnCount` at the last staging of this reminder — the anchor the
   * throttle interval is measured from. `null` until the first user prompt is
   * observed after registration or a counter reset, at which point it is set to
   * the current turn without staging.
   */
  lastStagedTurnCount: z.number().int().nonnegative().nullable().default(null),
  /** Hook to re-stage the reminder for */
  targetHook: z.enum(HOOK_NAMES),
  /**
   * Template variables used to re-resolve the reminder at re-stage time.
   *
   * Required with no default, deliberately. An entry written before this field
   * existed would otherwise validate into an empty context, and
   * `interpolateTemplate` leaves unmatched placeholders untouched — the
   * re-staged reminder would carry a literal `{{sessionId}}` or
   * `{{persona_name}}` into the user's prompt. Rejecting the entry instead
   * fails the whole record, so `reminder-throttle.json` falls back to its `{}`
   * default (and is moved aside as corrupt); the re-stage handler early-returns
   * on the empty map and SessionStart re-registers every entry with a real
   * context.
   */
  templateContext: ThrottleTemplateContextSchema,
})

export type ReminderThrottleEntry = z.infer<typeof ReminderThrottleEntrySchema>

/** Map of reminder ID → throttle entry */
export const ReminderThrottleStateSchema = z.record(z.string(), ReminderThrottleEntrySchema)

export type ReminderThrottleState = z.infer<typeof ReminderThrottleStateSchema>

// ============================================================================
// Staged Reminders State
// ============================================================================

/**
 * Staged reminder metadata for UI display.
 * Extends base StagedReminder with hook context and suppression status.
 *
 * @see docs/design/flow.md §4 Reminder System
 */
export interface StagedReminderWithContext {
  /** Reminder name */
  name: string
  /** Target hook */
  hookName: string
  /** Whether this reminder blocks the action */
  blocking: boolean
  /** Priority (higher = consumed first) */
  priority: number
  /** Whether reminder persists across turns */
  persistent: boolean
  /** User-facing message */
  userMessage?: string
  /** Additional context for the agent */
  additionalContext?: string
  /** Reason for blocking (blocking reminders) */
  reason?: string
  /** Whether the reminder is currently suppressed */
  suppressed: boolean
  /** Timestamp when staged (Unix ms) */
  stagedAt: number
}

/**
 * Aggregated view of all staged reminders for a session.
 * Used by UI to display pending reminder state across all hooks.
 */
export interface StagedRemindersSnapshot {
  /** Session identifier */
  sessionId: string
  /** All staged reminders across all hooks */
  reminders: StagedReminderWithContext[]
  /** Total count of staged reminders */
  totalCount: number
  /** Count by hook */
  countByHook: Record<string, number>
  /** Hooks that have suppression markers */
  suppressedHooks: string[]
}

// ============================================================================
// Compaction History State
// ============================================================================

/**
 * Complete compaction history for timeline visualization.
 * Read from compaction-history.json for UI time-travel debugging.
 *
 * Location: `<stateRoot>/sessions/{sessionId}/state/compaction-history.json`
 *
 * @see docs/design/TRANSCRIPT-PROCESSING.md §4.2
 * @see packages/sidekick-ui/docs/MONITORING-UI.md §3.1 Compaction Timeline
 */
export interface CompactionHistoryState {
  /** Session identifier */
  sessionId: string
  /** All compaction points in chronological order */
  entries: CompactionEntry[]
  /** Total number of compactions in this session */
  totalCompactions: number
}
