/**
 * Type definitions for Session Summary feature
 * @see docs/design/FEATURE-SESSION-SUMMARY.md
 * @see docs/design/FEATURE-RESUME.md
 */

import type { CavemanLevel, ResumeMessageState, SessionSummaryState, SummaryCountdownState } from '@sidekick/types'

export type { ResumeMessageState, SessionSummaryState, SummaryCountdownState }

/**
 * LLM sub-feature configuration binding a profile to a specific task.
 * Used to route different sub-features (summary, snarky, resume) to different profiles.
 */
export interface LlmSubFeatureConfig {
  /** Profile ID from llm.profiles */
  profile: string
  /** Optional fallback profile ID from llm.fallbackProfiles */
  fallbackProfile?: string
}

/**
 * Configuration for session summary feature
 */
export interface SessionSummaryConfig {
  enabled: boolean
  /** LLM profiles for sub-features */
  llm?: {
    sessionSummary?: LlmSubFeatureConfig
    snarkyComment?: LlmSubFeatureConfig
    resumeMessage?: LlmSubFeatureConfig
  }
  excerptLines: number
  /**
   * Include tool messages ([TOOL]: and [RESULT]:) in excerpt.
   * When false, both tool_use and tool_result entries are omitted entirely.
   */
  includeToolMessages: boolean
  /**
   * Include full tool output content in [RESULT]: lines.
   * Only relevant when includeToolMessages is true.
   * When false, shows "[RESULT]: (output omitted)" instead.
   */
  includeToolOutputs: boolean
  /**
   * Include assistant thinking blocks in excerpt.
   * When true, shows "[THINKING]: ..." for thinking content.
   */
  includeAssistantThinking: boolean
  keepHistory: boolean
  maxTitleWords: number
  maxIntentWords: number
  maxSnarkyWords: number
  maxResumeWords: number
  snarkyMessages: boolean
  /** Generate resume ("welcome back") messages. Default false — more tokens than benefit. */
  resumeMessages: boolean
  /**
   * Skip the snarky and resume LLM calls when no sidekick statusline is
   * configured for the project. Default true.
   *
   * Governs those two messages ONLY. The session summary/analysis call always
   * runs — session titles in the web UI and `sidekick sessions` depend on it.
   *
   * Set false if you read `snarky-message.json` / `resume-message.json`
   * without a statusline (UI State tab, UI timeline, own tooling).
   *
   * Fails open: any detection error still generates.
   */
  gateMessagesOnStatusline: boolean
  countdown: {
    lowConfidence: number
    mediumConfidence: number
    highConfidence: number
  }
  bookmark: {
    confidenceThreshold: number
    resetThreshold: number
  }
  /** Persona configuration for creative outputs */
  personas?: {
    /** Pin a specific persona for all new sessions (empty = random selection) */
    pinnedPersona?: string
    /** Comma-separated allow-list of persona IDs (empty = all available) */
    allowList: string
    /** Comma-separated block-list of persona IDs excluded from selection */
    blockList: string
    /** Maximum age (hours) for resume messages to be considered fresh */
    resumeFreshnessHours: number
    /** Inject active persona into Claude Code's system prompt via reminders */
    injectPersonaIntoClaude?: boolean
    /** Default LLM profile for all persona-driven outputs (empty = use feature default) */
    defaultLlmProfile?: string
    /** Per-persona LLM profile overrides (personaId → profileId) */
    llmProfiles?: Record<string, string>
    /** Per-persona selection weights (personaId → weight). Default weight = 1. Non-positive/non-finite = excluded. Values are coerced via Number() to handle YAML string inputs. */
    weights?: Record<string, number | string>
    /** Preserve persona across /clear instead of re-rolling (default: true) */
    persistThroughClear?: boolean
    /** Persona-reminder caveman mode level (default 'off'). When non-off, the persona-voice reminder is replaced by a compact caveman directive and the statusline shows the level. */
    cavemanMode?: CavemanLevel
    /** Inject the active persona into non-interactive (claude -p) sessions. Default false — no human reads them. */
    injectPersonaIntoNonInteractiveSessions?: boolean
    /** Inject the caveman directive into non-interactive (claude -p) sessions. Default false. */
    injectCavemanIntoNonInteractiveSessions?: boolean
  }
}

/**
 * Default configuration values
 */
export const DEFAULT_SESSION_SUMMARY_CONFIG: SessionSummaryConfig = {
  enabled: true,
  llm: {
    sessionSummary: { profile: 'fast-lite', fallbackProfile: 'cheap-fallback' },
    snarkyComment: { profile: 'creative', fallbackProfile: 'cheap-fallback' },
    resumeMessage: { profile: 'creative-long', fallbackProfile: 'cheap-fallback' },
  },
  excerptLines: 80,
  includeToolMessages: true,
  includeToolOutputs: false,
  includeAssistantThinking: false,
  keepHistory: false,
  maxTitleWords: 8,
  maxIntentWords: 15,
  maxSnarkyWords: 20,
  maxResumeWords: 20,
  snarkyMessages: true,
  resumeMessages: false,
  gateMessagesOnStatusline: true,
  countdown: {
    lowConfidence: 5,
    mediumConfidence: 10,
    highConfidence: 10000,
  },
  bookmark: {
    confidenceThreshold: 0.8,
    resetThreshold: 0.7,
  },
  personas: {
    pinnedPersona: '',
    allowList: '',
    blockList: 'disabled',
    resumeFreshnessHours: 4,
    injectPersonaIntoClaude: true,
    defaultLlmProfile: '',
    llmProfiles: {},
    weights: {},
    persistThroughClear: true,
    cavemanMode: 'off',
    injectPersonaIntoNonInteractiveSessions: false,
    injectCavemanIntoNonInteractiveSessions: false,
  },
}

/**
 * Minimum confidence threshold for generating resume artifacts.
 * Both title and intent confidence must be >= this value.
 */
export const RESUME_MIN_CONFIDENCE = 0.7
