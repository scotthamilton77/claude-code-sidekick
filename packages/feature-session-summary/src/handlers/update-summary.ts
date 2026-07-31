/**
 * UpdateSessionSummary Handler
 *
 * Performs LLM-based transcript analysis. Triggered by:
 * - UserPrompt events (force analysis)
 * - ToolResult events (conditional, based on countdown)
 *
 * @see docs/design/FEATURE-SESSION-SUMMARY.md §3.2
 * @see docs/design/PERSONA-PROFILES-DESIGN.md - Prompt Injection
 */

import type { TranscriptEvent } from '@sidekick/core'
import { logEvent, LogEvents, CoalescingGuard, toErrorMessage } from '@sidekick/core'
import { SessionSummaryEvents } from '../events.js'
import { DecisionEvents } from '@sidekick/types'
import type { DaemonContext, EventContext, SummaryCountdownState } from '@sidekick/types'
import { z } from 'zod'
import type { SessionSummaryConfig, SessionSummaryState } from '../types.js'
import { DEFAULT_SESSION_SUMMARY_CONFIG, RESUME_MIN_CONFIDENCE } from '../types.js'
import { createSessionSummaryState, type SessionSummaryStateAccessors } from '../state.js'
import { ensurePersonaForSession } from './persona-selection.js'
import { generateSnarkyCore, generateResumeCore } from './message-generation-core.js'
import { evaluateStatuslineGate } from '../statusline-gate.js'

/** Human-readable titles for decision:recorded events shown in the UI timeline. */
const DECISION_TITLE_SKIP = 'Skip session analysis'
const DECISION_TITLE_RUN = 'Run session analysis'

/** Per-session concurrency guard with coalescing for analysis. */
const analysisGuard = new CoalescingGuard<string>()

const PROMPT_FILE = 'prompts/session-summary.prompt.txt'
const SESSION_SUMMARY_SCHEMA_FILE = 'schemas/session-summary.schema.json'

/**
 * Zod schema for LLM response validation.
 * Matches assets/sidekick/schemas/session-summary.schema.json
 * Note: No .max() constraints - prompts specify limits, we accept if LLM overshoots.
 */
const SessionSummaryResponseSchema = z.object({
  session_title: z.string(),
  session_title_confidence: z.number().min(0).max(1),
  session_title_key_phrases: z.array(z.string()).optional(),
  latest_intent: z.string(),
  latest_intent_confidence: z.number().min(0).max(1),
  latest_intent_key_phrases: z.array(z.string()).optional(),
  pivot_detected: z.boolean(),
})

/** @internal Exported for test assertions on step function return types */
export type SessionSummaryResponse = z.infer<typeof SessionSummaryResponseSchema>

// Re-export for backward compatibility with tests
export { buildPersonaContext, type PersonaTemplateContext } from './persona-utils.js'

/**
 * Reset the per-session concurrency guard.
 * @internal Exported for test isolation only.
 */
export function resetAnalysisGuard(): void {
  analysisGuard.clear()
}

/**
 * Simple template processor with Handlebars-like {{#if}}...{{/if}} support.
 * Handles:
 * - {{#if var}}...{{/if}} conditional blocks
 * - {{variable}} simple replacements
 * @internal Exported for testing
 */
export function interpolateTemplate(template: string, context: Record<string, string | boolean | number>): string {
  let result = template

  // Process {{#if var}}...{{/if}} blocks iteratively until no more matches
  // This handles nested conditionals by processing innermost first
  const conditionalRegex = /\{\{#if\s+(\w+)\}\}([\s\S]*?)\{\{\/if\}\}/g
  let previous = ''
  while (result !== previous) {
    previous = result
    result = result.replace(conditionalRegex, (_, varName: string, content: string) => {
      const value = context[varName]
      return value ? content : ''
    })
  }

  // Process {{variable}} replacements
  result = result.replace(/\{\{(\w+)\}\}/g, (_, varName: string) => {
    const value = context[varName]
    return value !== undefined ? String(value) : ''
  })

  return result
}

/**
 * Update session summary based on transcript events
 */
export async function updateSessionSummary(event: TranscriptEvent, ctx: DaemonContext): Promise<void> {
  const { sessionId } = event.context
  const isUserPrompt = event.eventType === 'UserPrompt'

  // Create typed state accessors for this request
  const summaryState = createSessionSummaryState(ctx.stateService)

  // Skip LLM calls during bulk processing (first-time transcript replay)
  // Handlers will be triggered again with BulkProcessingComplete for single analysis
  if (event.metadata?.isBulkProcessing) {
    ctx.logger.debug('Skipping session summary during bulk processing', {
      sessionId,
      eventType: event.eventType,
      lineNumber: event.payload.lineNumber,
    })
    return
  }

  // Handle BulkProcessingComplete - run one-time analysis after bulk replay
  if (event.eventType === 'BulkProcessingComplete') {
    // Ensure persona state exists (recovery after clean-all or setup reset)
    // BulkProcessingComplete fires when daemon starts watching a session,
    // which happens after daemon restart following state-clearing operations.
    await ensurePersonaForSession(sessionId, ctx)

    // Skip if no user interaction in transcript (e.g., only summary/system entries)
    const metrics = ctx.transcript.getMetrics()
    if (metrics.turnCount === 0) {
      logEvent(
        ctx.logger,
        DecisionEvents.decisionRecorded(event.context, {
          decision: 'skipped',
          reason: 'BulkProcessingComplete with no user turns (turnCount=0)',
          subsystem: 'session-summary',
          title: DECISION_TITLE_SKIP,
        })
      )
      return
    }

    logEvent(
      ctx.logger,
      DecisionEvents.decisionRecorded(event.context, {
        decision: 'calling',
        reason: 'Bulk transcript replay complete — running catch-up analysis',
        subsystem: 'session-summary',
        title: DECISION_TITLE_RUN,
      })
    )
    void analysisGuard
      .run(sessionId, () => performAnalysis(event, ctx, summaryState, 'bulk_replay_complete'))
      .catch(() => {
        /* errors logged inside performAnalysis */
      })
    return
  }

  // Load current countdown state
  const countdown = await loadCountdownState(summaryState, sessionId)

  // UserPrompt forces immediate analysis
  if (isUserPrompt) {
    void analysisGuard
      .run(sessionId, () => performAnalysis(event, ctx, summaryState, 'user_prompt_forced'))
      .catch(() => {
        /* errors logged inside performAnalysis */
      })
    return
  }

  // ToolResult: check countdown
  if (countdown.countdown > 0) {
    countdown.countdown--
    await saveCountdownState(summaryState, sessionId, countdown)
    return
  }

  // Countdown reached zero - perform analysis
  logEvent(
    ctx.logger,
    DecisionEvents.decisionRecorded(event.context, {
      decision: 'calling',
      reason: 'Prompt countdown reached zero — running scheduled analysis',
      subsystem: 'session-summary',
      title: DECISION_TITLE_RUN,
    })
  )
  void analysisGuard
    .run(sessionId, () => performAnalysis(event, ctx, summaryState, 'countdown_reached'))
    .catch(() => {
      /* errors logged inside performAnalysis */
    })
}

async function loadCountdownState(
  summaryState: SessionSummaryStateAccessors,
  sessionId: string
): Promise<SummaryCountdownState> {
  const result = await summaryState.summaryCountdown.read(sessionId)
  return result.data
}

/**
 * Check if resume-message.json already exists for this session.
 * Used to trigger initial resume generation even without pivot detection.
 * @see docs/design/FEATURE-RESUME.md §3.2
 */
async function resumeMessageExists(summaryState: SessionSummaryStateAccessors, sessionId: string): Promise<boolean> {
  // read() returns null when file is missing (default value)
  const result = await summaryState.resumeMessage.read(sessionId)
  return result.data !== null
}

/**
 * Check whether a GENERATED snarky message already exists for this session.
 *
 * Answers on CONTENT, not file presence. Unlike the resume descriptor (default
 * `null`), the snarky descriptor's default is the sentinel
 * `{ message: '', timestamp: '' }`, so a missing — or corrupt — file reads back
 * as an empty message rather than null. An empty message is exactly what the
 * statusline renders as nothing, so it is indistinguishable from "no artifact"
 * to every consumer; `result.source` would call a corrupt file 'recovered' and
 * claim an artifact the user cannot see.
 *
 * The `staged` flag covers the case content alone cannot. A persona change
 * OVERWRITES `snarky-message.json` with a placeholder — it does not delete it
 * the way it deletes `resume-message.json` — so the artifact is present and
 * non-empty while no generated message exists. Reading that as an artifact
 * strands a gated install on 'Persona changed.' forever: this function runs
 * after the summary has already consumed the change, so no later cycle sets a
 * change flag either. A staged placeholder is a bridge, not a message.
 *
 * This is the recovery arm's only bound: a successful generation writes a
 * non-empty, non-staged message, which flips this to `true` and stops the
 * retry. It fires at most once per genuinely missing artifact, not once per
 * analysis cycle.
 */
async function generatedSnarkyMessageExists(
  summaryState: SessionSummaryStateAccessors,
  sessionId: string
): Promise<boolean> {
  const result = await summaryState.snarkyMessage.read(sessionId)
  if (result.data.staged) return false
  return result.data.message.trim().length > 0
}

async function saveCountdownState(
  summaryState: SessionSummaryStateAccessors,
  sessionId: string,
  state: SummaryCountdownState
): Promise<void> {
  await summaryState.summaryCountdown.write(sessionId, state)
}

/**
 * Load and interpolate prompt template.
 * Uses {{variable}} mustache-style placeholders.
 */
function interpolatePrompt(
  template: string,
  context: {
    transcript: string
    previousConfidence: number
    previousAnalysis: string
    maxTitleWords: number
    maxIntentWords: number
  }
): string {
  return template
    .replace(/\{\{transcript\}\}/g, context.transcript)
    .replace(/\{\{previousConfidence\}\}/g, String(context.previousConfidence))
    .replace(/\{\{previousAnalysis\}\}/g, context.previousAnalysis)
    .replace(/\{\{maxTitleWords\}\}/g, String(context.maxTitleWords))
    .replace(/\{\{maxIntentWords\}\}/g, String(context.maxIntentWords))
}

/**
 * Parse and validate LLM response as JSON.
 */
function parseResponse(content: string): SessionSummaryResponse | null {
  try {
    // Extract JSON from response (handle markdown code blocks)
    let jsonStr = content
    const jsonMatch = content.match(/```(?:json)?\s*([\s\S]*?)```/)
    if (jsonMatch) {
      jsonStr = jsonMatch[1].trim()
    }

    const parsed: unknown = JSON.parse(jsonStr)
    return SessionSummaryResponseSchema.parse(parsed)
  } catch {
    return null
  }
}

// ============================================================================
// Analysis Step Functions
// ============================================================================
// Extracted from performAnalysis for testability and clarity.
// Each step is a pure-ish function with explicit inputs/outputs.
// ============================================================================

/** Return type for loadAnalysisInputs */
export interface AnalysisInputs {
  config: SessionSummaryConfig
  currentSummary: SessionSummaryState | null
  excerpt: string
  previousContext: string
  previousConfidence: number
  prompt: string | null
  schema:
    | {
        name: string
        schema: Record<string, unknown>
      }
    | undefined
}

/**
 * Step 1: Load all inputs needed for LLM analysis.
 * Loads config, current summary, transcript excerpt, prompt template, and schema.
 * Returns null prompt when asset not found (caller should bail).
 * @internal Exported for testing.
 */
export async function loadAnalysisInputs(
  ctx: DaemonContext,
  summaryState: SessionSummaryStateAccessors,
  transcript: DaemonContext['transcript'],
  countdown: SummaryCountdownState,
  sessionId: string
): Promise<AnalysisInputs> {
  // Merge feature config with defaults
  const featureConfig = ctx.config.getFeature<SessionSummaryConfig>('session-summary')
  const config = { ...DEFAULT_SESSION_SUMMARY_CONFIG, ...featureConfig.settings }

  // Load current summary (null when file is missing)
  const summaryResult = await summaryState.sessionSummary.read(sessionId)
  const currentSummary = summaryResult.data

  // Extract transcript excerpt via TranscriptService
  const excerptResult = transcript.getExcerpt({
    maxLines: config.excerptLines,
    bookmarkLine: countdown.bookmark_line,
    includeToolMessages: config.includeToolMessages,
    includeToolOutputs: config.includeToolOutputs,
    includeAssistantThinking: config.includeAssistantThinking,
  })
  const excerpt = excerptResult.content

  // Build previous analysis context
  const previousContext = currentSummary
    ? JSON.stringify(
        {
          session_title: currentSummary.session_title,
          latest_intent: currentSummary.latest_intent,
        },
        null,
        2
      )
    : 'No previous analysis'
  const previousConfidence = currentSummary?.session_title_confidence ?? 0

  // Load prompt template
  const promptTemplate = ctx.assets.resolve(PROMPT_FILE)
  let prompt: string | null = null
  if (promptTemplate) {
    prompt = interpolatePrompt(promptTemplate, {
      transcript: excerpt,
      previousConfidence,
      previousAnalysis: previousContext,
      maxTitleWords: config.maxTitleWords,
      maxIntentWords: config.maxIntentWords,
    })
  } else {
    ctx.logger.error('Failed to load session summary prompt template', { path: PROMPT_FILE })
  }

  // Load JSON schema for structured output
  const schemaContent = ctx.assets.resolve(SESSION_SUMMARY_SCHEMA_FILE)
  const schema = schemaContent
    ? {
        name: 'session-summary',
        schema: JSON.parse(schemaContent) as Record<string, unknown>,
      }
    : undefined

  return { config, currentSummary, excerpt, previousContext, previousConfidence, prompt, schema }
}

/** Return type for callSummaryLLM */
export interface LLMResult {
  parsedResponse: SessionSummaryResponse | null
  tokenCount: number
}

/**
 * Step 2: Call the LLM provider and parse the response.
 * Returns parsed response (null on failure) and token count.
 * @internal Exported for testing.
 */
export async function callSummaryLLM(
  ctx: DaemonContext,
  prompt: string,
  schema: AnalysisInputs['schema'],
  config: SessionSummaryConfig,
  sessionId: string
): Promise<LLMResult> {
  const llmConfig = config.llm?.sessionSummary ?? DEFAULT_SESSION_SUMMARY_CONFIG.llm!.sessionSummary!
  const provider = ctx.profileFactory.createForProfile(llmConfig.profile, llmConfig.fallbackProfile)

  let parsedResponse: SessionSummaryResponse | null = null
  let tokenCount = 0

  try {
    const response = await provider.complete({
      messages: [{ role: 'user', content: prompt }],
      jsonSchema: schema,
    })

    tokenCount = (response.usage?.inputTokens ?? 0) + (response.usage?.outputTokens ?? 0)
    parsedResponse = parseResponse(response.content)

    if (!parsedResponse) {
      ctx.logger.warn('Failed to parse LLM response', { sessionId, content: response.content.slice(0, 200) })
    }
  } catch (err) {
    ctx.logger.error('LLM call failed', { sessionId, error: String(err) })
  }

  return { parsedResponse, tokenCount }
}

/**
 * Step 3: Merge LLM response into existing summary and persist.
 * Returns the updated summary state.
 * @internal Exported for testing.
 */
export async function updateSummaryState(
  summaryState: SessionSummaryStateAccessors,
  parsedResponse: SessionSummaryResponse | null,
  currentSummary: SessionSummaryState | null,
  sessionId: string,
  tokenCount: number,
  startTime: number
): Promise<SessionSummaryState> {
  const updatedSummary: SessionSummaryState = {
    ...currentSummary,
    session_id: sessionId,
    timestamp: new Date().toISOString(),
    session_title: parsedResponse?.session_title ?? currentSummary?.session_title ?? 'Analysis pending...',
    session_title_confidence: parsedResponse?.session_title_confidence ?? currentSummary?.session_title_confidence ?? 0,
    session_title_key_phrases: parsedResponse?.session_title_key_phrases ?? currentSummary?.session_title_key_phrases,
    latest_intent: parsedResponse?.latest_intent ?? currentSummary?.latest_intent ?? 'Processing...',
    latest_intent_confidence: parsedResponse?.latest_intent_confidence ?? currentSummary?.latest_intent_confidence ?? 0,
    latest_intent_key_phrases: parsedResponse?.latest_intent_key_phrases ?? currentSummary?.latest_intent_key_phrases,
    pivot_detected: parsedResponse?.pivot_detected ?? false,
    previous_title: currentSummary?.session_title,
    previous_intent: currentSummary?.latest_intent,
    stats: {
      total_tokens: tokenCount,
      processing_time_ms: Date.now() - startTime,
    },
  }

  await summaryState.sessionSummary.write(sessionId, updatedSummary)
  return updatedSummary
}

/**
 * Step 4: Reset countdown and bookmark based on confidence thresholds.
 * High confidence → bookmark at current line, long countdown.
 * Low confidence → reset bookmark to 0, short countdown.
 * Medium → preserve existing bookmark, medium countdown.
 * @internal Exported for testing.
 */
export async function resetCountdown(
  summaryState: SessionSummaryStateAccessors,
  config: SessionSummaryConfig,
  updatedSummary: SessionSummaryState,
  lineNumber: number,
  countdown: SummaryCountdownState,
  sessionId: string
): Promise<void> {
  const avgConfidence = (updatedSummary.session_title_confidence + updatedSummary.latest_intent_confidence) / 2
  let newCountdown: number
  if (avgConfidence > 0.8) {
    newCountdown = config.countdown.highConfidence
  } else if (avgConfidence > 0.6) {
    newCountdown = config.countdown.mediumConfidence
  } else {
    newCountdown = config.countdown.lowConfidence
  }

  // Update bookmark line based on confidence thresholds
  // - High confidence (> confidenceThreshold): set bookmark to current line
  // - Low confidence (< resetThreshold): reset bookmark (possible topic pivot)
  // - Medium confidence: preserve existing bookmark
  let bookmarkLine: number
  if (avgConfidence > config.bookmark.confidenceThreshold) {
    bookmarkLine = lineNumber
  } else if (avgConfidence < config.bookmark.resetThreshold) {
    bookmarkLine = 0
  } else {
    bookmarkLine = countdown.bookmark_line
  }

  await saveCountdownState(summaryState, sessionId, {
    countdown: newCountdown,
    bookmark_line: bookmarkLine,
  })
}

/**
 * Step 5: Orchestrate side-effect generation (snarky + resume messages).
 * Spawns snarky and resume generation in parallel when conditions are met.
 *
 * This is the statusline gate's chokepoint. Snarky and resume are separate LLM
 * calls from the analysis above (distinct profiles: `creative` /
 * `creative-long` vs the analysis `fast-lite`), and unlike the summary they
 * have no consumer beyond the statusline and debug surfaces — so they are
 * gated here while the summary itself always runs. The summary feeds the web
 * UI session picker, SummaryStrip, and the `sidekick sessions` table, none of
 * which involve a statusline.
 *
 * @see ../statusline-gate.ts
 * @internal Exported for testing.
 */
export async function orchestrateSideEffects(
  ctx: DaemonContext,
  eventContext: EventContext,
  sessionId: string,
  summaryState: SessionSummaryStateAccessors,
  config: SessionSummaryConfig,
  currentSummary: SessionSummaryState | null,
  updatedSummary: SessionSummaryState
): Promise<void> {
  // Snarky message: generate when title or intent changed significantly, when
  // this is the first summary (no previous state exists), OR when no generated
  // snarky artifact exists yet.
  //
  // That last disjunct is the recovery arm, symmetric with resume's
  // `!hasResume`. Without it a suppressed cycle is unrecoverable: this function
  // runs AFTER updateSummaryState() has persisted the new title and intent, so
  // the skip consumes the very change that produced it. Every later cycle
  // compares against the already-stored values, both change flags read false,
  // and the early return below fires before the gate is even consulted — a
  // statusline appearing later would never bring snark back. Resume self-heals
  // for exactly this reason; snarky now does too.
  //
  // "Generated" is load-bearing: a persona change stages a placeholder into the
  // same file, and counting that as an artifact would close this arm on exactly
  // the path that most needs it.
  const changes = hasSignificantChange(updatedSummary, currentSummary)
  const isInitialAnalysis = !currentSummary
  const hasSnarky = await generatedSnarkyMessageExists(summaryState, sessionId)
  const wantSnarky =
    config.snarkyMessages && (isInitialAnalysis || changes.titleChanged || changes.intentChanged || !hasSnarky)

  // Resume message: generate when pivot detected OR when no resume exists yet,
  // and only when resume generation is enabled.
  // @see docs/design/FEATURE-RESUME.md §3.2
  const hasResume = await resumeMessageExists(summaryState, sessionId)
  const wantResume = config.resumeMessages && (updatedSummary.pivot_detected || !hasResume)

  if (!wantSnarky && !wantResume) return

  // Statusline availability gate. Fails open — only a definitive
  // "no statusline configured" suppresses generation.
  const gate = await evaluateStatuslineGate(ctx)
  if (gate.skip) {
    if (wantSnarky) {
      logEvent(ctx.logger, SessionSummaryEvents.snarkyMessageSkipped(eventContext, gate.reason))
    }
    if (wantResume) {
      logEvent(ctx.logger, LogEvents.resumeSkipped(eventContext, {}, gate.reason))
    }
    ctx.logger.debug('No statusline configured; skipping persona message generation', {
      sessionId,
      wantSnarky,
      wantResume,
      ...gate.detail,
    })
    return
  }

  const sideEffects: Promise<void>[] = []
  if (wantSnarky) {
    sideEffects.push(generateSnarkyMessage(ctx, summaryState, sessionId, updatedSummary, config))
  }
  if (wantResume) {
    sideEffects.push(generateResumeMessage(ctx, summaryState, eventContext, updatedSummary, config))
  }

  // Await all side-effects (errors are logged internally, won't fail main flow)
  await Promise.all(sideEffects)
}

/**
 * Step 6: Emit analysis completion events.
 * Emits title-changed, intent-changed (when applicable), and summary-finish (always).
 * @internal Exported for testing.
 */
export function emitAnalysisEvents(
  logger: DaemonContext['logger'],
  eventContext: EventContext,
  currentSummary: SessionSummaryState | null,
  updatedSummary: SessionSummaryState
): void {
  // Emit title-changed if title differs
  if (currentSummary && updatedSummary.session_title !== currentSummary.session_title) {
    logEvent(
      logger,
      SessionSummaryEvents.titleChanged(eventContext, {
        previousValue: currentSummary.session_title,
        newValue: updatedSummary.session_title,
        confidence: updatedSummary.session_title_confidence,
      })
    )
  }

  // Emit intent-changed if intent differs
  if (currentSummary && updatedSummary.latest_intent !== currentSummary.latest_intent) {
    logEvent(
      logger,
      SessionSummaryEvents.intentChanged(eventContext, {
        previousValue: currentSummary.latest_intent,
        newValue: updatedSummary.latest_intent,
        confidence: updatedSummary.latest_intent_confidence,
      })
    )
  }

  // Always emit summary-finish
  logEvent(
    logger,
    SessionSummaryEvents.summaryFinish(eventContext, {
      session_title: updatedSummary.session_title,
      session_title_confidence: updatedSummary.session_title_confidence,
      latest_intent: updatedSummary.latest_intent,
      latest_intent_confidence: updatedSummary.latest_intent_confidence,
      processing_time_ms: updatedSummary.stats?.processing_time_ms ?? 0,
      pivot_detected: updatedSummary.pivot_detected ?? false,
    })
  )
}

// ============================================================================
// Orchestrator
// ============================================================================

export async function performAnalysis(
  event: TranscriptEvent,
  ctx: DaemonContext,
  summaryState: SessionSummaryStateAccessors,
  // Note: compaction_reset reserved for future compaction-triggered re-analysis
  reason: 'user_prompt_forced' | 'countdown_reached' | 'compaction_reset' | 'bulk_replay_complete'
): Promise<void> {
  const { context: eventContext, payload } = event
  const { sessionId } = eventContext

  if (!ctx.config.getFeature('session-summary').enabled) {
    ctx.logger.debug('Session summary disabled; skipping analysis', { sessionId, reason })
    return
  }

  // Non-interactive (claude -p) sessions have no human reading the summary, snarky,
  // or resume output — skip the LLM work entirely. Subagent ('agent') hooks never
  // set this to 'non-interactive' (the daemon ignores them), so an interactive
  // parent that spawns subagents is unaffected.
  if (ctx.sessionType === 'non-interactive') {
    ctx.logger.debug('Non-interactive session; skipping summary analysis', { sessionId, reason })
    return
  }

  try {
    // Reload countdown state on each execution so coalesced reruns get fresh bookmark/countdown
    const countdown = await loadCountdownState(summaryState, sessionId)
    const startTime = Date.now()

    logEvent(ctx.logger, SessionSummaryEvents.summaryStart(eventContext, { reason, countdown: countdown.countdown }))

    const inputs = await loadAnalysisInputs(ctx, summaryState, ctx.transcript, countdown, sessionId)
    if (!inputs.prompt) {
      return
    }

    const llmResult = await callSummaryLLM(ctx, inputs.prompt, inputs.schema, inputs.config, sessionId)
    const updated = await updateSummaryState(
      summaryState,
      llmResult.parsedResponse,
      inputs.currentSummary,
      sessionId,
      llmResult.tokenCount,
      startTime
    )
    await resetCountdown(summaryState, inputs.config, updated, payload.lineNumber, countdown, sessionId)
    await orchestrateSideEffects(
      ctx,
      eventContext,
      sessionId,
      summaryState,
      inputs.config,
      inputs.currentSummary,
      updated
    )
    emitAnalysisEvents(ctx.logger, eventContext, inputs.currentSummary, updated)

    const avgConfidence = (updated.session_title_confidence + updated.latest_intent_confidence) / 2
    ctx.logger.info('Updated session summary', {
      sessionId,
      reason,
      title: updated.session_title,
      confidence: avgConfidence,
      tokensUsed: llmResult.tokenCount,
    })
  } catch (err) {
    ctx.logger.error('performAnalysis failed', {
      sessionId,
      reason,
      error: toErrorMessage(err),
    })
  }
}

/**
 * Check if title or intent changed significantly.
 * A significant change is when the text content differs (not just confidence).
 *
 * Note: This is intentionally different from pivot_detected:
 * - pivot_detected = hard topic shift → triggers resume message
 * - hasSignificantChange = any text change → triggers snarky message
 * Snarky messages fire on incremental changes within the same topic.
 */
function hasSignificantChange(
  current: SessionSummaryState,
  previous: SessionSummaryState | null
): { titleChanged: boolean; intentChanged: boolean } {
  if (!previous) {
    return { titleChanged: false, intentChanged: false }
  }
  return {
    titleChanged: current.session_title !== previous.session_title,
    intentChanged: current.latest_intent !== previous.latest_intent,
  }
}

/**
 * Generate snarky message as a side-effect via shared core pipeline.
 * @see docs/design/FEATURE-SESSION-SUMMARY.md §3.2.4
 */
async function generateSnarkyMessage(
  ctx: DaemonContext,
  summaryState: SessionSummaryStateAccessors,
  sessionId: string,
  summary: SessionSummaryState,
  config: SessionSummaryConfig
): Promise<void> {
  const result = await generateSnarkyCore({ ctx, sessionId, summaryState, summary, config })

  switch (result.status) {
    case 'success':
      ctx.logger.debug('Generated snarky message', {
        sessionId,
        message: result.state.message.slice(0, 50),
      })
      break
    case 'skipped':
      break
    case 'error':
      ctx.logger.warn('Snarky message generation failed', { sessionId, error: result.error.message })
      break
  }
}

/**
 * Generate resume message as a side-effect via shared core pipeline.
 * @see docs/design/FEATURE-RESUME.md §3.2
 */
async function generateResumeMessage(
  ctx: DaemonContext,
  summaryState: SessionSummaryStateAccessors,
  eventContext: EventContext,
  summary: SessionSummaryState,
  config: SessionSummaryConfig
): Promise<void> {
  const { sessionId } = eventContext

  const result = await generateResumeCore({
    ctx,
    sessionId,
    summaryState,
    summary,
    config,
    excerptOptions: {
      maxLines: config.excerptLines,
      includeToolMessages: config.includeToolMessages,
      includeToolOutputs: config.includeToolOutputs,
      includeAssistantThinking: config.includeAssistantThinking,
    },
    transcript: ctx.transcript,
  })

  switch (result.status) {
    case 'success':
    case 'deterministic':
      logEvent(
        ctx.logger,
        LogEvents.resumeUpdated(
          { sessionId },
          {
            snarky_comment: result.state.snarky_comment,
            timestamp: result.state.timestamp,
          }
        )
      )
      if (result.status === 'success') {
        ctx.logger.debug('Generated resume message', {
          sessionId,
          personaId: result.state.persona_id ?? 'none',
        })
      }
      break
    case 'skipped':
      if (result.reason === 'low_confidence') {
        logEvent(
          ctx.logger,
          LogEvents.resumeSkipped(
            { sessionId },
            {
              title_confidence: summary.session_title_confidence,
              intent_confidence: summary.latest_intent_confidence,
              min_confidence: RESUME_MIN_CONFIDENCE,
            },
            'confidence_below_threshold'
          )
        )
      }
      break
    case 'error':
      ctx.logger.warn('Resume message generation failed', { sessionId, error: result.error.message })
      break
  }
}
