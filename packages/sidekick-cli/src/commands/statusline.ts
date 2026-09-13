/**
 * Statusline Command Handler
 *
 * Renders the statusline using metrics from Claude Code's hook input.
 * Falls back to session state files for summary data not provided by Claude Code.
 *
 * Usage:
 *   sidekick statusline [--format <text|json>]
 *
 * @see docs/design/FEATURE-STATUSLINE.md §7 Invocation Model
 * @see https://docs.anthropic.com/en/docs/claude-code/hooks
 */

import { existsSync } from 'node:fs'
import * as path from 'node:path'
import type { Logger, ConfigService, AssetResolver, HiddenProjectVerdict } from '@sidekick/core'
import {
  LogEvents,
  isProjectHidden,
  logEvent,
  StateService,
  toErrorMessage,
  touchStatuslineHeartbeat,
  type EventLogContext,
} from '@sidekick/core'
import { checkDevModeConflict, DEV_MODE_SUPPRESSED_JSON } from '../utils/dev-mode-guard.js'
// Re-export for use by CLI
export type { ClaudeCodeStatusInput } from '@sidekick/feature-statusline'
import type { ClaudeCodeStatusInput } from '@sidekick/feature-statusline'

export interface StatuslineCommandOptions {
  /** Output format: 'text' (ANSI) or 'json' (raw data) */
  format?: 'text' | 'json'
  /** Session ID (defaults to current session detection) */
  sessionId?: string
  /** Whether the session was resumed */
  isResumed?: boolean
  /** Complete status input from Claude Code hook */
  hookInput?: ClaudeCodeStatusInput
  /** Config service for loading settings from the config cascade */
  configService?: ConfigService
  /** Asset resolver for loading configurable assets (e.g., empty session messages) */
  assets?: AssetResolver
  /** Show help */
  help?: boolean
  /** Signal from dev-mode hooks: bypass conflict detection and auto-correct devMode flag if needed */
  forceDevMode?: boolean
  /** Injected user home so state/sessions/daemon-health resolve under the same root. */
  homeDir?: string
  /**
   * Hidden-project verdict resolved by `runCli`. Supplied because `runCli`
   * suppresses this project's session-state writes on the same verdict and the
   * two must not disagree; resolved locally when absent so a direct caller
   * cannot render a hidden project's daemon/LLM tokens by accident.
   */
  hiddenVerdict?: HiddenProjectVerdict
}

const USAGE_TEXT = `Usage: sidekick statusline [options]

Render the status line for Claude Code integration.

Options:
  --format=<format>       Output format: text (default, ANSI) or json
  --session-id=<id>       Session ID (extracted from hook input if not provided)
  --help, -h              Show this help message

This command is typically invoked by Claude Code hooks, not directly.
The statusline displays session context including:
  - Model and token usage
  - Session title and intent
  - Active persona
  - Cost metrics

Examples:
  sidekick statusline
  sidekick statusline --format=json
`

/**
 * Parse ClaudeCodeStatusInput from raw hook input JSON.
 * Uses lenient parsing with defaults - for a statusline, showing 0/"unknown"
 * is better than failing entirely. Only truly required: session_id and cwd.
 */
export function parseStatuslineInput(raw: Record<string, unknown>): ClaudeCodeStatusInput | undefined {
  // Only session_id and cwd are truly required - we need to know which session and where
  if (typeof raw.session_id !== 'string') return undefined
  if (typeof raw.cwd !== 'string') return undefined

  // Extract nested objects with safe typing
  const model = raw.model as { id?: string; display_name?: string } | undefined
  const effort = raw.effort as { level?: string } | undefined
  const workspace = raw.workspace as
    | { current_dir?: string; project_dir?: string; added_dirs?: unknown; repo?: unknown }
    | undefined
  const outputStyle = raw.output_style as { name?: string } | undefined
  const cost = raw.cost as
    | {
        total_cost_usd?: number
        total_duration_ms?: number
        total_api_duration_ms?: number
        total_lines_added?: number
        total_lines_removed?: number
      }
    | undefined
  const contextWindow = raw.context_window as
    | {
        total_input_tokens?: number
        total_output_tokens?: number
        context_window_size?: number
        used_percentage?: number
        remaining_percentage?: number
        current_usage?: {
          input_tokens?: number
          output_tokens?: number
          cache_creation_input_tokens?: number
          cache_read_input_tokens?: number
        } | null
      }
    | undefined
  const currentUsage = contextWindow?.current_usage
  const thinking = raw.thinking as { enabled?: unknown } | undefined
  const rateLimits = raw.rate_limits as { five_hour?: unknown; seven_day?: unknown } | undefined

  // Helper to safely extract numbers with default
  const num = (val: unknown, fallback: number): number => (typeof val === 'number' ? val : fallback)

  // Extract a single rate-limit window, omitting it entirely when malformed
  const parseRateLimitWindow = (val: unknown): { used_percentage: number; resets_at: number } | undefined => {
    if (typeof val !== 'object' || val === null) return undefined
    const w = val as { used_percentage?: unknown; resets_at?: unknown }
    if (typeof w.used_percentage !== 'number' || typeof w.resets_at !== 'number') return undefined
    return { used_percentage: w.used_percentage, resets_at: w.resets_at }
  }

  // Extract repo, omitting it entirely when malformed
  const parseRepo = (val: unknown): { host: string; owner: string; name: string } | undefined => {
    if (typeof val !== 'object' || val === null) return undefined
    const r = val as { host?: unknown; owner?: unknown; name?: unknown }
    if (typeof r.host !== 'string' || typeof r.owner !== 'string' || typeof r.name !== 'string') return undefined
    return { host: r.host, owner: r.owner, name: r.name }
  }
  const repo = parseRepo(workspace?.repo)

  return {
    hook_event_name: 'Status',
    session_id: raw.session_id,
    transcript_path: typeof raw.transcript_path === 'string' ? raw.transcript_path : '',
    cwd: raw.cwd,
    version: typeof raw.version === 'string' ? raw.version : 'unknown',
    model: {
      id: model?.id ?? 'unknown',
      display_name: model?.display_name ?? 'unknown',
    },
    // Preserve effort only when present; absent when the model doesn't support the parameter
    ...(typeof effort?.level === 'string' && { effort: { level: effort.level } }),
    ...(typeof raw.prompt_id === 'string' && { prompt_id: raw.prompt_id }),
    ...(typeof raw.session_name === 'string' && { session_name: raw.session_name }),
    workspace: {
      current_dir: workspace?.current_dir ?? raw.cwd,
      project_dir: workspace?.project_dir ?? raw.cwd,
      ...(Array.isArray(workspace?.added_dirs) && { added_dirs: workspace.added_dirs }),
      ...(repo !== undefined && { repo }),
    },
    output_style: {
      name: outputStyle?.name ?? 'default',
    },
    cost: {
      total_cost_usd: num(cost?.total_cost_usd, 0),
      total_duration_ms: num(cost?.total_duration_ms, 0),
      total_api_duration_ms: num(cost?.total_api_duration_ms, 0),
      total_lines_added: num(cost?.total_lines_added, 0),
      total_lines_removed: num(cost?.total_lines_removed, 0),
    },
    context_window: {
      total_input_tokens: num(contextWindow?.total_input_tokens, 0),
      total_output_tokens: num(contextWindow?.total_output_tokens, 0),
      // Default to 200k if not specified - reasonable for Claude models
      context_window_size: num(contextWindow?.context_window_size, 200_000),
      ...(typeof contextWindow?.used_percentage === 'number' && { used_percentage: contextWindow.used_percentage }),
      ...(typeof contextWindow?.remaining_percentage === 'number' && {
        remaining_percentage: contextWindow.remaining_percentage,
      }),
      // Preserve null when current_usage is null (can happen at session start)
      // This allows StatuslineService to fall back to transcript metrics
      current_usage: currentUsage
        ? {
            input_tokens: num(currentUsage.input_tokens, 0),
            output_tokens: num(currentUsage.output_tokens, 0),
            cache_creation_input_tokens: num(currentUsage.cache_creation_input_tokens, 0),
            cache_read_input_tokens: num(currentUsage.cache_read_input_tokens, 0),
          }
        : null,
    },
    ...(typeof raw.exceeds_200k_tokens === 'boolean' && { exceeds_200k_tokens: raw.exceeds_200k_tokens }),
    ...(typeof raw.fast_mode === 'boolean' && { fast_mode: raw.fast_mode }),
    ...(typeof thinking?.enabled === 'boolean' && { thinking: { enabled: thinking.enabled } }),
    ...(typeof rateLimits === 'object' &&
      rateLimits !== null && {
        rate_limits: (() => {
          const fiveHour = parseRateLimitWindow(rateLimits.five_hour)
          const sevenDay = parseRateLimitWindow(rateLimits.seven_day)
          return {
            ...(fiveHour !== undefined && { five_hour: fiveHour }),
            ...(sevenDay !== undefined && { seven_day: sevenDay }),
          }
        })(),
      }),
    // Parse optional worktree data (only present in worktree sessions)
    worktree: raw.worktree
      ? (() => {
          const wt = raw.worktree as Record<string, unknown>
          return {
            name: typeof wt.name === 'string' ? wt.name : '',
            path: typeof wt.path === 'string' ? wt.path : '',
            branch: typeof wt.branch === 'string' ? wt.branch : '',
            original_cwd: typeof wt.original_cwd === 'string' ? wt.original_cwd : undefined,
            original_branch: typeof wt.original_branch === 'string' ? wt.original_branch : undefined,
          }
        })()
      : undefined,
  }
}

export interface StatuslineCommandResult {
  exitCode: number
}

/**
 * Handle the statusline command.
 *
 * This is designed for minimal latency - typically completes in <50ms.
 * Exception: on new sessions, may poll up to 1s for persona state (race condition
 * where Claude Code fires statusline before SessionStart writes persona file).
 * When hookInput is provided, uses data directly from Claude Code instead of state files.
 */
export async function handleStatuslineCommand(
  projectDir: string,
  logger: Logger,
  stdout: NodeJS.WritableStream,
  options: StatuslineCommandOptions = {}
): Promise<StatuslineCommandResult> {
  // Handle help request
  if (options.help) {
    stdout.write(USAGE_TEXT)
    return { exitCode: 0 }
  }

  // Single home source for all state/config path resolution in this command:
  // the injected home (production: $HOME via runtime; tests: a programmatic
  // override), falling back to the ambient $HOME.
  const homeDir = options.homeDir ?? process.env.HOME

  // Is Sidekick hidden here? The statusline still renders — it is the one
  // automatic surface that survives hiding — but drops every daemon/LLM-derived
  // token. Fails safe to "not hidden" on any config problem.
  //
  // Resolved here, above the heartbeat, rather than at the point of first render
  // use: the heartbeat writes into the project state root, and a hidden project
  // must accrue no state at all.
  const hiddenVerdict = options.hiddenVerdict ?? isProjectHidden(projectDir, { homeDir, logger })
  if (hiddenVerdict.hidden) {
    logger.debug('Project is hidden; rendering reduced statusline', {
      projectDir,
      matchedPath: hiddenVerdict.matchedPath,
      match: hiddenVerdict.match,
    })
  }

  // Record that SOMETHING asked sidekick for a statusline, before any render logic
  // and before the dev-mode bail below. This is the availability gate's only
  // evidence for users whose configured command does not spell "sidekick" — a
  // wrapper script, a shell function — leaving config detection nothing to find.
  // Invocation is the honest proof: the error path at the bottom of this function
  // still returns exitCode 0 and still renders, so success would be the wrong
  // thing to record.
  // Fire-and-forget: never block the prompt, never fail it. See statusline-heartbeat.ts.
  //
  // Never when hidden. The gate's only consumers are snark and resume generation,
  // both already suppressed in a hidden project, so the heartbeat would have no
  // reader — it would only re-create the state directory hiding exists to avoid.
  if (!hiddenVerdict.hidden) {
    void touchStatuslineHeartbeat(projectDir, homeDir, logger)
  }

  const format = options.format ?? 'text'

  // Dev-mode conflict detection.
  //
  // stdout here is the user's prompt line, so suppression stays invisible on
  // it: text callers get the same blank line as before, and exit stays 0, both
  // so a deferring statusline can never corrupt or error the prompt. The fact
  // of suppression travels on stderr instead — see dev-mode-guard.ts, which
  // owns that notice and the one case where it cannot be delivered.
  //
  // json is the exception, because it has no prompt line to protect and a bare
  // newline is not parseable at all. It gets a valid envelope naming the state,
  // in the same spirit as the `{ error: 'render_failed' }` fallback below.
  const devModeGuard = await checkDevModeConflict(projectDir, options.forceDevMode, logger, 'statusline', homeDir)
  if (devModeGuard === 'bail') {
    stdout.write(format === 'json' ? `${DEV_MODE_SUPPRESSED_JSON}\n` : '\n')
    return { exitCode: 0 }
  }

  const useColors = format === 'text'
  const startTime = performance.now()

  // Dynamically import to avoid loading feature package until needed
  const { createStatuslineService, stripAnsi, HIDDEN_SUPPRESSED_TOKENS } = await import('@sidekick/feature-statusline')

  // Session ID extracted from hook input JSON by CLI (per CLI.md §3.1.1)
  // Falls back to 'current' for interactive mode
  const sessionId = options.sessionId ?? 'current'

  // Create StateService for state file access
  const stateService = new StateService(projectDir, { homeDir })

  // Wait for persona state file on new sessions.
  // Claude Code fires statusline and SessionStart in parallel; persona state
  // may not yet exist when the statusline first renders.
  //
  // Never poll in a hidden project: SessionStart no-ops there, so the file will
  // never appear and every single render would burn the full 1s timeout.
  if (!hiddenVerdict.hidden && sessionId !== 'current') {
    const personaStatePath = stateService.sessionStatePath(sessionId, 'session-persona.json')
    if (!existsSync(personaStatePath)) {
      const POLL_INTERVAL_MS = 25
      const POLL_TIMEOUT_MS = 1000
      const pollStart = performance.now()
      let found = false

      while (performance.now() - pollStart < POLL_TIMEOUT_MS) {
        await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS))
        if (existsSync(personaStatePath)) {
          found = true
          break
        }
      }

      const waitedMs = Math.round(performance.now() - pollStart)
      logger.info(found ? 'Persona file appeared after polling' : 'Persona file poll timed out', {
        sessionId,
        waitedMs,
      })
    }
  }

  // Build event context for structured logging
  const eventContext: EventLogContext = {
    sessionId,
  }

  // Use cwd from hook input if available, otherwise fall back to process.cwd()
  const cwd = options.hookInput?.cwd ?? process.cwd()

  // Debug log the hook input being passed to the service
  logger.debug('Statusline hookInput received', { hookInput: options.hookInput })
  if (options.hookInput?.context_window) {
    logger.debug('ClaudeCodeContextWindow', { context_window: options.hookInput.context_window })
  }

  // userConfigDir is ~/.sidekick for baseline user context metrics
  const userConfigDir = homeDir ? path.join(homeDir, '.sidekick') : undefined

  // Sessions directory for artifact discovery (finding previous session's resume message)
  const sessionsDir = stateService.sessionsDir()

  // Get persona config from session-summary feature settings
  // This controls resume message freshness threshold
  const sessionSummaryConfig = options.configService?.getFeature<{
    personas?: { resumeFreshnessHours?: number }
  }>('session-summary')
  const resumeFreshnessHours = sessionSummaryConfig?.settings?.personas?.resumeFreshnessHours

  const service = createStatuslineService({
    stateService,
    sessionId,
    cwd,
    homeDir,
    isResumedSession: options.isResumed ?? false,
    useColors,
    // Pass hook input directly - service will use these instead of reading state files
    hookInput: options.hookInput,
    // Pass config service for cascade-based configuration
    configService: options.configService,
    // Pass logger for debug output in token calculations
    logger,
    // Pass directories for baseline metrics reading (new session display)
    userConfigDir,
    projectDir,
    // Pass sessions directory for resume message discovery
    // Per docs/design/FEATURE-RESUME.md §3.1: discover previous session's resume message
    sessionsDir,
    // Pass asset resolver for loading empty session messages
    assets: options.assets,
    // Pass persona config for resume freshness threshold
    personaConfig: resumeFreshnessHours !== undefined ? { resumeFreshnessHours } : undefined,
    // Suppress daemon/LLM-derived tokens when Sidekick is hidden here
    hiddenProject: hiddenVerdict.hidden,
  })

  try {
    const result = await service.render()
    const durationMs = Math.round(performance.now() - startTime)

    // Hiding blanked {personaName}, {title}, {summary} and {logs}, and the
    // configured format has no {hidden} token to say so. Both bundled defaults
    // carry that token; a user who overrode `format:` — the feature's primary
    // documented customisation — sees four tokens vanish with no explanation.
    //
    // Recorded, not corrected. Editing the format string to announce that we
    // suppressed something would override the user's explicit configuration to
    // apologise for overriding the user's explicit configuration. The
    // explanation instead reaches them through `sidekick doctor`, which reads
    // the same condition and survives any format string. This line is the
    // machine-readable half of that: it makes "hidden on purpose, and your
    // format cannot show it" greppable in the log and visible in `sidekick ui`.
    //
    // info, not warn, deliberately: the statusline re-renders continuously, and
    // warn feeds the {logs} counter — which hiding blanks — so a warning here
    // would accrue a number nobody can ever read.
    if (result.hiddenUnexplained) {
      logger.info('Hidden-project token suppression is unexplained by the configured statusline format', {
        projectDir,
        suppressedTokens: HIDDEN_SUPPRESSED_TOKENS,
        remedy: 'Add {hidden} to features.statusline.settings.format — e.g. "{hidden,suffix=\' | \'}" at the front',
      })
    }

    if (format === 'json') {
      stdout.write(JSON.stringify(result.viewModel, null, 2) + '\n')
    } else {
      stdout.write(result.text + '\n')
    }

    // Build compact hookInput summary for the detail panel (full input is too large)
    const hookInputSummary = options.hookInput
      ? {
          session_id: options.hookInput.session_id,
          ...(options.hookInput.model?.display_name !== undefined && { model: options.hookInput.model.display_name }),
          cwd: options.hookInput.cwd,
          version: options.hookInput.version,
        }
      : undefined

    // Emit structured StatuslineRendered event
    const event = LogEvents.statuslineRendered(
      eventContext,
      {
        displayMode: result.displayMode,
        staleData: result.staleData,
      },
      {
        model: result.viewModel.model,
        tokens: parseInt(result.viewModel.tokenUsageActual.replace(/[^0-9]/g, ''), 10) || undefined,
        durationMs,
        renderedText: stripAnsi(result.text),
        ...(hookInputSummary !== undefined && { hookInput: hookInputSummary }),
      }
    )
    logEvent(logger, event)

    return { exitCode: 0 }
  } catch (error) {
    const durationMs = Math.round(performance.now() - startTime)

    // Graceful degradation - output minimal statusline on error
    if (format === 'json') {
      stdout.write(JSON.stringify({ error: 'render_failed' }) + '\n')
    } else {
      stdout.write('[sidekick]\n')
    }

    // Emit structured StatuslineError event
    const event = LogEvents.statuslineError(eventContext, 'unknown', {
      fallbackUsed: true,
      error: toErrorMessage(error),
    })
    logEvent(logger, event)

    // Also log with duration for telemetry
    logger.warn('Statusline render failed', { durationMs })

    return { exitCode: 0 } // Don't fail the shell prompt on error
  }
}
