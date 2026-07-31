/**
 * StatuslineService - Main orchestration for statusline rendering
 *
 * Coordinates data fetching (StateReader, GitProvider) and formatting
 * to produce the final statusline output.
 *
 * @see docs/design/FEATURE-STATUSLINE.md §5.1 StatuslineService
 */

import type {
  Logger,
  MinimalStateService,
  MinimalConfigService,
  MinimalAssetResolver,
  SessionPersonaState,
  PersonaDefinition,
  ApiKeyHealth,
  CavemanLevel,
} from '@sidekick/types'
import {
  createPersonaLoader,
  getDefaultPersonasDir,
  readDaemonHealth,
  SetupStatusService,
  SessionStateAccessor,
  computeBuildIdentity,
  type ApiKeyName,
  type SetupState,
} from '@sidekick/core'
import {
  resolveCavemanLevel,
  CavemanModeDescriptor,
  type SessionSummaryConfig,
} from '@sidekick/feature-session-summary'
import * as path from 'node:path'
import {
  Formatter,
  calculateContextUsage,
  createFormatter,
  formatBranch,
  formatCost,
  formatCwd,
  formatDuration,
  formatResetsAt,
  formatTokens,
  getBranchColor,
  formatShowsHiddenAffordance,
  getThresholdStatus,
  contextBarStatusToThresholdStatus,
} from './formatter.js'
import { GitProvider, createGitProvider } from './git-provider.js'
import { StateReader, createStateReader } from './state-reader.js'
import { discoverPreviousResumeMessage } from './resume-discovery.js'
import { readContextOverhead, getDefaultOverhead, type ContextOverhead } from './context-overhead-reader.js'
import { resolveEffectiveTokens } from './token-resolution.js'
import type { ClaudeCodeStatusInput } from './hook-types.js'
import {
  DEFAULT_PLACEHOLDERS,
  DEFAULT_STATUSLINE_CONFIG,
  type DisplayMode,
  type ResumeMessageState,
  TranscriptMetricsState,
  SessionSummaryState,
  StateReadResult,
  StatuslineConfig,
  StatuslineRenderResult,
  StatuslineViewModel,
  LogMetricsState,
  type ThresholdStatus,
} from './types.js'

/**
 * Minimal interface for setup status checking.
 * StatuslineService only needs these two methods from SetupStatusService.
 * This allows tests to provide a simple mock without implementing the full class.
 */
export interface MinimalSetupStatusService {
  getSetupState(): Promise<SetupState>
  getEffectiveApiKeyHealth(key: ApiKeyName): Promise<ApiKeyHealth>
  shouldAutoConfigureProject(): Promise<boolean>
}

/**
 * Empty base view model for setup_warning display mode.
 * Only `summary` varies per-call; all other fields are static empty/default values.
 */
const EMPTY_STATUSLINE_VIEWMODEL: Omit<StatuslineViewModel, 'summary'> = {
  model: '',
  effort: '',
  contextWindow: '',
  tokenUsageActual: '',
  tokenUsageEffective: '',
  tokenPercentageActual: '',
  tokenPercentageEffective: '',
  tokensStatus: 'normal',
  cost: '',
  costStatus: 'normal',
  duration: '',
  cwd: '',
  branch: '',
  branchColor: '',
  displayMode: 'setup_warning',
  title: '',
  projectDirShort: '',
  projectDirFull: '',
  worktreeName: '',
  branchWT: '',
  warningCount: 0,
  errorCount: 0,
  logStatus: 'normal',
  personaName: '',
  devMode: '',
  rateLimitFiveHourPercentage: '',
  rateLimitFiveHourResetsAt: '',
  rateLimitFiveHourStatus: 'normal',
  rateLimitFiveHourFire: false,
  rateLimitWeekPercentage: '',
  rateLimitWeekResetsAt: '',
  rateLimitWeekStatus: 'normal',
  rateLimitWeekFire: false,
  hiddenProject: false,
} as const

// ============================================================================
// Service Configuration
// ============================================================================

/**
 * Configuration for StatuslineService.
 */
export interface StatuslineServiceConfig {
  /** StateService for state file operations */
  stateService: MinimalStateService
  /** Current session ID for state file resolution */
  sessionId: string
  /** Current working directory */
  cwd: string
  /** User's home directory (for path shortening) */
  homeDir?: string
  /** Statusline configuration (merged with defaults) */
  config?: Partial<StatuslineConfig>
  /** Config service for loading settings from the config cascade */
  configService?: MinimalConfigService
  /** Whether session was resumed (affects display mode) */
  isResumedSession?: boolean
  /** Whether to output ANSI colors */
  useColors?: boolean
  /** Path to sessions directory for artifact discovery (e.g., .sidekick/sessions/) */
  sessionsDir?: string
  /**
   * Complete status input from Claude Code hook.
   * When provided, uses these directly instead of reading state files.
   */
  hookInput?: ClaudeCodeStatusInput
  /**
   * Optional logger for debug output.
   * When provided, logs intermediate values for troubleshooting token calculations.
   */
  logger?: Logger
  /**
   * User config directory (e.g., ~/.sidekick).
   * Required for reading baseline user context metrics.
   */
  userConfigDir?: string
  /**
   * Project directory (e.g., /path/to/project).
   * Required for reading baseline project context metrics.
   */
  projectDir?: string
  /**
   * Asset resolver for loading configurable assets.
   * Used to load empty session messages with cascade override support.
   */
  assets?: MinimalAssetResolver
  /**
   * Persona configuration for statusline.
   * Controls resume message freshness and persona-specific behavior.
   */
  personaConfig?: {
    /** Maximum age (hours) for resume messages to be considered fresh */
    resumeFreshnessHours: number
  }
  /**
   * Optional setup status service for health checking.
   * If not provided, creates a default SetupStatusService.
   * Accepts MinimalSetupStatusService for easy test mocking.
   */
  setupService?: MinimalSetupStatusService
  /**
   * True when Sidekick is hidden in this project (an entry in
   * `~/.sidekick/hidden-projects.yaml`).
   *
   * The statusline keeps rendering — that is the whole point, hiding removes
   * Sidekick's *opinions*, not the user's context readout — but every token
   * whose only source is the daemon or an LLM is dropped, and the setup /
   * daemon-health nags are suppressed (a hidden project has no daemon *by
   * design*, so warning about its absence would be a self-inflicted false
   * alarm).
   *
   * Resolved by the caller via `isProjectHidden()`; injected rather than
   * computed here so the feature package stays free of config-cascade
   * knowledge and remains trivially testable.
   */
  hiddenProject?: boolean
}

// ============================================================================
// StatuslineService
// ============================================================================

/**
 * Main service for rendering the statusline.
 * Orchestrates StateReader, GitProvider, and Formatter.
 *
 * When hookMetrics are provided (from Claude Code's statusline input),
 * uses those directly for model/tokens/cost instead of reading state files.
 */
export class StatuslineService {
  private readonly stateService: MinimalStateService
  private readonly stateReader: StateReader
  private readonly gitProvider: GitProvider
  private readonly formatter: Formatter
  private readonly config: StatuslineConfig
  private readonly cwd: string
  private readonly homeDir?: string
  private readonly isResumedSession: boolean
  private readonly useColors: boolean
  private readonly sessionsDir?: string
  private readonly sessionId: string
  private readonly hookInput?: ClaudeCodeStatusInput
  private readonly logger?: Logger
  private readonly userConfigDir?: string
  private readonly projectDir?: string
  private readonly assets?: MinimalAssetResolver
  /** Config service for reading the persistent caveman-mode default */
  private readonly configService?: MinimalConfigService
  /** Resume freshness in hours (default: 4) */
  private readonly resumeFreshnessHours: number
  /** Setup status service for health checking */
  private readonly setupService: MinimalSetupStatusService
  private readonly buildId: string
  /** Sidekick is hidden in this project — suppress daemon/LLM-derived tokens. */
  private readonly hiddenProject: boolean

  constructor(serviceConfig: StatuslineServiceConfig) {
    // Build config from cascade: configService takes precedence, then direct config, then defaults
    this.config = this.buildConfig(serviceConfig)
    this.cwd = serviceConfig.cwd
    this.homeDir = serviceConfig.homeDir
    this.isResumedSession = serviceConfig.isResumedSession ?? false
    this.useColors = serviceConfig.useColors ?? true
    this.sessionsDir = serviceConfig.sessionsDir
    this.sessionId = serviceConfig.sessionId
    this.hookInput = serviceConfig.hookInput
    this.logger = serviceConfig.logger
    this.userConfigDir = serviceConfig.userConfigDir
    this.projectDir = serviceConfig.projectDir
    this.assets = serviceConfig.assets
    this.configService = serviceConfig.configService
    this.resumeFreshnessHours = serviceConfig.personaConfig?.resumeFreshnessHours ?? 4

    this.stateService = serviceConfig.stateService
    this.stateReader = createStateReader(serviceConfig.stateService, serviceConfig.sessionId)
    this.gitProvider = createGitProvider(serviceConfig.cwd)
    this.formatter = createFormatter({
      theme: this.config.theme,
      useColors: this.useColors,
    })
    this.setupService =
      serviceConfig.setupService ??
      new SetupStatusService(serviceConfig.projectDir ?? serviceConfig.cwd, {
        homeDir: serviceConfig.homeDir,
        logger: serviceConfig.logger,
      })
    this.buildId = computeBuildIdentity()
    this.hiddenProject = serviceConfig.hiddenProject ?? false
  }

  /**
   * Load persona definition for the session.
   * Returns null if no persona is selected or persona not found.
   */
  private loadPersonaDefinition(personaState: SessionPersonaState | null): PersonaDefinition | null {
    if (!personaState || !this.projectDir) {
      return null
    }

    const loader = createPersonaLoader({
      defaultPersonasDir: getDefaultPersonasDir(),
      projectRoot: this.projectDir,
      logger: this.logger,
    })

    const personas = loader.discover()
    return personas.get(personaState.persona_id) ?? null
  }

  /**
   * Get empty session message based on persona.
   * Priority:
   * 1. Persona-specific statusline_empty_messages (if persona exists and has messages)
   * 2. Sidekick persona's statusline_empty_messages
   * 3. Default asset file (statusline-empty-messages.txt)
   * 4. SESSION_SUMMARY_PLACEHOLDERS.newSession
   *
   * For "disabled" persona or no persona selected, uses SESSION_SUMMARY_PLACEHOLDERS.
   *
   * @see docs/design/PERSONA-PROFILES-DESIGN.md - Statusline Empty Messages
   */
  private getEmptySessionMessage(persona: PersonaDefinition | null): string {
    // Disabled persona or no persona: use placeholders
    if (!persona || persona.id === 'disabled') {
      return DEFAULT_PLACEHOLDERS.newSession
    }

    // Try persona-specific empty messages first
    if (persona.statusline_empty_messages && persona.statusline_empty_messages.length > 0) {
      return persona.statusline_empty_messages[
        deterministicIndex(this.sessionId, persona.statusline_empty_messages.length)
      ]
    }

    // Fallback to default asset file (for sidekick persona or personas without messages)
    return this.loadRandomEmptyMessageFromAssets()
  }

  /**
   * Load empty session messages from assets and pick one randomly.
   * Uses the asset resolver cascade to support user/project overrides.
   * Falls back to DEFAULT_PLACEHOLDERS.newSession if not found/empty.
   */
  private loadRandomEmptyMessageFromAssets(): string {
    if (!this.assets) {
      return DEFAULT_PLACEHOLDERS.newSession
    }

    const content = this.assets.resolve('defaults/features/statusline-empty-messages.txt')
    if (!content) {
      return DEFAULT_PLACEHOLDERS.newSession
    }

    const messages = content
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line.length > 0)

    if (messages.length === 0) {
      return DEFAULT_PLACEHOLDERS.newSession
    }

    return messages[deterministicIndex(this.sessionId, messages.length)]
  }

  /**
   * Check if resume message is still fresh based on timestamp.
   * Returns false if resume is older than resumeFreshnessHours.
   *
   * @see docs/design/PERSONA-PROFILES-DESIGN.md - Resume Message Freshness
   */
  private isResumeFresh(resumeTimestamp: string | undefined): boolean {
    if (!resumeTimestamp) {
      return false
    }

    const resumeTime = new Date(resumeTimestamp).getTime()
    const ageMs = Date.now() - resumeTime
    const freshnessMs = this.resumeFreshnessHours * 60 * 60 * 1000
    return ageMs < freshnessMs
  }

  /**
   * Build the final StatuslineConfig.
   * Priority: configService cascade > direct config > defaults
   */
  private buildConfig(serviceConfig: StatuslineServiceConfig): StatuslineConfig {
    if (serviceConfig.configService) {
      const featureConfig = serviceConfig.configService.getFeature<Partial<StatuslineConfig>>('statusline')
      return {
        ...DEFAULT_STATUSLINE_CONFIG,
        ...featureConfig.settings,
        ...(serviceConfig.config ?? {}),
      }
    }
    return { ...DEFAULT_STATUSLINE_CONFIG, ...serviceConfig.config }
  }

  /**
   * Check setup status and return warning message if unhealthy.
   * Returns empty warning for healthy state.
   */
  private async checkSetupStatus(): Promise<{ warning: string; state: SetupState }> {
    const state = await this.setupService.getSetupState()

    switch (state) {
      case 'not-run':
        return {
          warning: "Sidekick not configured. Run 'sidekick setup' to get started.",
          state,
        }
      case 'partial':
        // Suppress warning when auto-configure is pending (race: statusline runs
        // before SessionStart finishes writing setup-status.json)
        if (await this.setupService.shouldAutoConfigureProject()) {
          return { warning: '', state: 'healthy' }
        }
        return {
          warning: "Project not configured. Run 'sidekick setup' for this project.",
          state,
        }
      case 'unhealthy': {
        // Check both API keys to determine which is the problem
        const keysToCheck: ApiKeyName[] = ['OPENROUTER_API_KEY', 'OPENAI_API_KEY']
        for (const keyName of keysToCheck) {
          const keyHealth = await this.setupService.getEffectiveApiKeyHealth(keyName)
          if (keyHealth === 'missing') {
            return {
              warning: `${keyName} not found. Run 'sidekick doctor' or /sidekick-setup`,
              state,
            }
          }
          if (keyHealth === 'invalid') {
            return {
              warning: `${keyName} invalid. Run 'sidekick doctor' to fix.`,
              state,
            }
          }
        }
        return {
          warning: "Setup issue detected. Run 'sidekick doctor'.",
          state,
        }
      }
      default:
        return { warning: '', state: 'healthy' }
    }
  }

  /**
   * Build minimal view model for setup_warning display mode.
   * Only includes fields needed for warning display.
   */
  private buildMinimalViewModel(warning: string): StatuslineViewModel {
    return {
      ...EMPTY_STATUSLINE_VIEWMODEL,
      summary: warning,
    }
  }

  /**
   * Build a StatuslineRenderResult for warning display with yellow ANSI coloring.
   * Shared by setup warnings and daemon health warnings.
   */
  private buildWarningResult(warning: string): StatuslineRenderResult {
    const ANSI_YELLOW = '\x1b[33m'
    const ANSI_RESET = '\x1b[0m'
    const text = this.useColors ? `${ANSI_YELLOW}${warning}${ANSI_RESET}` : warning
    return {
      text,
      displayMode: 'setup_warning',
      staleData: false,
      viewModel: this.buildMinimalViewModel(warning),
      // Unreachable when hidden — render() suppresses both warning
      // short-circuits in that case — so nothing was blanked here.
      hiddenUnexplained: false,
    }
  }

  /**
   * True when hiding blanked tokens and the effective format cannot say so.
   *
   * @see StatuslineRenderResult.hiddenUnexplained
   */
  private isHiddenUnexplained(): boolean {
    return this.hiddenProject && !formatShowsHiddenAffordance(this.config.format)
  }

  /**
   * Render the statusline by fetching all data in parallel and formatting.
   *
   * Performance target: <50ms total execution time.
   *
   * When hookInput is provided (from Claude Code), uses those values directly
   * for model/tokens/cost/duration instead of reading from state files.
   */
  async render(): Promise<StatuslineRenderResult> {
    // Both warning short-circuits below are nags to go *set Sidekick up*. In a
    // hidden project the user has already decided the opposite, and neither
    // warning can ever clear: nothing configures a project you have opted out
    // of, and no daemon is started for it by design. Rendering them would turn
    // an intentional setting into a permanent scold, and would replace the
    // entire statusline with it.
    if (!this.hiddenProject) {
      // Check setup status FIRST - if unhealthy, return only the warning
      const setupCheck = await this.checkSetupStatus()
      if (setupCheck.state !== 'healthy') {
        return this.buildWarningResult(setupCheck.warning)
      }

      // Check daemon health - if daemon failed, show degraded warning
      // Lower priority than setup issues (checked second)
      if (this.projectDir) {
        const daemonHealth = await readDaemonHealth(this.projectDir, this.homeDir)
        if (daemonHealth.status === 'failed') {
          const warning = daemonHealth.error
            ? `Daemon not running: ${daemonHealth.error}. Sidekick features limited.`
            : 'Daemon not running. Sidekick features limited.'
          return this.buildWarningResult(warning)
        }
      }
    }

    // Determine what data to fetch based on whether hookInput is available
    // When hookInput is provided, we skip session state (Claude Code gives us metrics)
    // but still need summary/resume/snarky (Sidekick-specific content)
    const hasHookInput = !!this.hookInput

    // Parallel data fetch (critical for <50ms target)
    // Always fetch transcript metrics for currentContextTokens (needed for accurate post-compaction display)
    // When hookInput provided, we merge currentContextTokens from transcript into hook-based state
    // Also fetch baseline metrics for new session display (when current_usage is 0)
    const [
      transcriptResult,
      summaryResult,
      resumeResult,
      snarkyResult,
      branchResult,
      baseline,
      logMetricsResult,
      personaResult,
      cavemanState,
    ] = await Promise.all([
      this.stateReader.getTranscriptMetrics(),
      this.stateReader.getSessionSummary(),
      this.stateReader.getResumeMessage(),
      this.stateReader.getSnarkyMessage(),
      this.gitProvider.getCurrentBranch(),
      this.readBaselineMetrics(),
      this.stateReader.getLogMetrics(),
      this.stateReader.getSessionPersona(),
      // Per-session caveman state — read in parallel to stay off the <50ms hot path.
      new SessionStateAccessor(this.stateService, CavemanModeDescriptor).read(this.sessionId),
    ])

    // Load persona definition if persona is selected.
    // Skipped when hidden: the persona name is suppressed anyway, and discovery
    // walks every persona YAML on disk — real I/O for a value we would discard.
    const persona = this.hiddenProject ? null : this.loadPersonaDefinition(personaResult.data)

    // Resolve the active caveman level (per-session state wins, else config default).
    const cavemanDefault =
      this.configService?.getFeature<SessionSummaryConfig>('session-summary').settings?.personas?.cavemanMode
    const cavemanLevel = resolveCavemanLevel(cavemanState.data, cavemanDefault)

    // Build state: use hook input if available, but always include currentContextTokens from transcript
    const stateResult = hasHookInput
      ? {
          ...this.buildStateFromHookInput(),
          data: {
            ...this.buildStateFromHookInput().data,
            currentContextTokens: transcriptResult.data.currentContextTokens,
          },
        }
      : transcriptResult

    // Artifact discovery: if this is a new session (no meaningful summary yet), try to find
    // a resume message from a previous session per docs/design/FEATURE-RESUME.md §3.1
    let effectiveResumeData = resumeResult.data
    // A session is "new" if it has no title, a placeholder title, or zero confidence
    // The InitSessionState handler creates a default with title="New Session" and confidence=0
    const hasNoMeaningfulSummary =
      !summaryResult.data.session_title ||
      summaryResult.data.session_title === '' ||
      (summaryResult.data.session_title_confidence ?? 0) === 0

    // Skipped when hidden: discovery scans the whole sessions directory to find
    // a previous session's resume message — an LLM artifact we will not render.
    if (!this.hiddenProject && hasNoMeaningfulSummary && !effectiveResumeData && this.sessionsDir && this.sessionId) {
      // Use the injected (correctly-rooted) StateService directly. The legacy
      // string-arg wrapper reconstructs the project root from the sessions path,
      // which is wrong now that state lives under ~/.sidekick/projects/<id>/.
      const discovery = await discoverPreviousResumeMessage(
        { sessionsDir: this.sessionsDir, currentSessionId: this.sessionId, logger: this.logger },
        this.stateService
      )
      if (discovery.source === 'discovered' && discovery.data) {
        effectiveResumeData = discovery.data
      }
    }

    // Check resume freshness - skip stale resume messages
    // @see docs/design/PERSONA-PROFILES-DESIGN.md - Resume Message Freshness
    if (effectiveResumeData && !this.isResumeFresh(effectiveResumeData.timestamp)) {
      this.logger?.debug('Resume message is stale, skipping', {
        timestamp: effectiveResumeData.timestamp,
        freshnessHours: this.resumeFreshnessHours,
      })
      effectiveResumeData = null
    }

    // Get empty session message based on persona
    const emptySessionMessage = this.getEmptySessionMessage(persona)

    // Build view model
    const viewModel = this.buildViewModel(
      stateResult.data,
      summaryResult.data,
      effectiveResumeData,
      snarkyResult.data,
      branchResult.branch,
      baseline,
      logMetricsResult.data,
      emptySessionMessage,
      persona,
      cavemanLevel
    )

    // Format output
    let text = this.formatter.format(this.config.format, viewModel)

    // Stale indicator: only transcript metrics can be stale (Daemon heartbeat).
    // Content artifacts (summary, snarky, resume) are point-in-time
    // and remain valid until regenerated - they don't indicate Daemon health.
    // See docs/design/FEATURE-STATUSLINE.md §8.2
    const staleData = !hasHookInput && stateResult.source === 'stale'

    // Append visual stale indicator
    if (staleData) {
      const ANSI_DIM = '\x1b[2m'
      const ANSI_RESET = '\x1b[0m'
      const indicator = this.useColors ? `${ANSI_DIM}(stale)${ANSI_RESET}` : '(stale)'
      text = `${text} ${indicator}`
    }

    return {
      text,
      displayMode: viewModel.displayMode,
      staleData,
      viewModel,
      hiddenUnexplained: this.isHiddenUnexplained(),
    }
  }

  /**
   * Build a synthetic StateReadResult from hook input.
   * Used when Claude Code provides metrics directly in the statusline input.
   * Only returns token-related data; cost/duration/model come from hookInput at display time.
   */
  private buildStateFromHookInput(): StateReadResult<TranscriptMetricsState> {
    const ctx = this.hookInput!.context_window
    const totalTokens = ctx.total_input_tokens + ctx.total_output_tokens

    return {
      data: {
        sessionId: this.hookInput!.session_id,
        lastUpdatedAt: Date.now(),
        tokens: {
          input: ctx.total_input_tokens,
          output: ctx.total_output_tokens,
          total: totalTokens,
          cacheCreation: ctx.current_usage?.cache_creation_input_tokens ?? 0,
          cacheRead: ctx.current_usage?.cache_read_input_tokens ?? 0,
        },
      },
      source: 'fresh', // Hook input is always fresh
    }
  }

  /**
   * Read baseline context metrics for new session display.
   * Returns combined user + project baseline metrics, falling back to defaults if not available.
   */
  private async readBaselineMetrics(): Promise<ContextOverhead> {
    if (this.userConfigDir && this.projectDir) {
      try {
        this.logger?.debug('Reading baseline context overhead metrics', {
          userConfigDir: this.userConfigDir,
          projectDir: this.projectDir,
        })
        const overhead = await readContextOverhead({
          userConfigDir: this.userConfigDir,
          projectDir: this.projectDir,
          homeDir: this.homeDir,
        })
        this.logger?.debug('Successfully read baseline context overhead metrics', { overhead })
        return overhead
      } catch (error) {
        this.logger?.warn('Failed to read baseline context overhead metrics, using defaults', { error })
        // Fall through to defaults
      }
    }
    const defaultOverhead = getDefaultOverhead()
    this.logger?.debug('Using default baseline context overhead metrics', { defaultOverhead })
    return defaultOverhead
  }

  /**
   * Build the view model from raw state data.
   * Implements display mode selection per docs/design/FEATURE-STATUSLINE.md §6.2.
   *
   * Token data comes from hookInput's current_usage (Claude Code's statusline input).
   * When current_usage is 0 (new session or /clear), uses baseline metrics.
   * Cost, duration, and model also come from hookInput.
   *
   * @see docs/design/PERSONA-PROFILES-DESIGN.md - Statusline integration
   */
  private buildViewModel(
    state: TranscriptMetricsState,
    summary: SessionSummaryState,
    resume: ResumeMessageState | null,
    snarkyMessage: string,
    branch: string,
    baseline: ContextOverhead,
    logMetrics: LogMetricsState,
    emptySessionMessage: string,
    persona: PersonaDefinition | null,
    cavemanLevel: CavemanLevel
  ): StatuslineViewModel {
    // Determine display mode
    const displayMode = this.determineDisplayMode(summary, resume)

    // Determine summary text based on display mode
    const { summaryText, title } = this.getSummaryContent(
      displayMode,
      summary,
      resume,
      snarkyMessage,
      emptySessionMessage,
      persona
    )

    // Calculate effective tokens for display
    const isIndeterminate = state.isPostCompactIndeterminate === true
    const { effectiveTokens, usingBaseline, usingTranscript } = resolveEffectiveTokens(state, baseline, this.hookInput)

    // Debug logging for token calculation tracing
    this.logger?.debug('Statusline token calculation', {
      hookInput: this.hookInput
        ? {
            currentUsage: this.hookInput.context_window.current_usage,
            contextWindowSize: this.hookInput.context_window.context_window_size,
          }
        : null,
      baseline: usingBaseline
        ? {
            systemPromptTokens: baseline.systemPromptTokens,
            systemToolsTokens: baseline.systemToolsTokens,
            mcpToolsTokens: baseline.mcpToolsTokens,
            customAgentsTokens: baseline.customAgentsTokens,
            memoryFilesTokens: baseline.memoryFilesTokens,
            usingDefaults: baseline.usingDefaults,
          }
        : null,
      transcriptMetrics: usingTranscript
        ? {
            currentContextTokens: state.currentContextTokens,
          }
        : null,
      calculation: {
        effectiveTokens,
        isIndeterminate,
        usingBaseline,
        usingTranscript,
      },
    })

    // Calculate context usage using effective tokens (respects compaction/clear)
    // Must use effectiveTokens, not raw hook input, so bar graph matches token display
    // Pass autocompactBufferTokens for the buffer portion of the bar
    const contextUsage = this.hookInput?.context_window.context_window_size
      ? calculateContextUsage(
          effectiveTokens,
          baseline.autocompactBufferTokens,
          this.hookInput.context_window.context_window_size
        )
      : undefined

    // Get cost/duration/model from hook input (Claude Code's statusline input)
    const costUsd = this.hookInput?.cost.total_cost_usd ?? 0
    const durationMs = this.hookInput?.cost.total_duration_ms ?? 0
    const modelName = this.hookInput?.model.display_name ?? 'unknown'
    const effort = this.hookInput?.effort?.level ?? ''

    // Format tokens - compute atomic placeholders for flexible template composition
    // Total includes autocompact buffer for accurate comparison with /context output
    const totalWithBuffer = effectiveTokens + baseline.autocompactBufferTokens
    const contextWindowSize = this.hookInput?.context_window.context_window_size ?? 200000
    const actualPercentage = Math.round((effectiveTokens / contextWindowSize) * 100)
    const effectivePercentage = Math.round((totalWithBuffer / contextWindowSize) * 100)

    // Calculate log status: critical if any errors, warning if many warnings, else normal
    const logStatus =
      logMetrics.errorCount >= this.config.thresholds.logs.critical
        ? 'critical'
        : logMetrics.warningCount >= this.config.thresholds.logs.warning
          ? 'warning'
          : 'normal'

    // Get persona name (empty if no persona or disabled), decorated with the active caveman level
    const baseName = persona && persona.id !== 'disabled' ? persona.display_name : ''
    const personaName = this.hiddenProject ? '' : decoratePersonaName(baseName, cavemanLevel)

    const devMode =
      this.config.devIndicator.enabled && this.buildId.startsWith('dev:') ? this.config.devIndicator.label : ''

    // Rate-limit windows: tokens stay empty until usage crosses the configured "show" threshold,
    // so template separators collapse cleanly (per Formatter's empty-token handling) until it matters.
    const fiveHour = this.buildRateLimitFields(
      this.hookInput?.rate_limits?.five_hour,
      this.config.thresholds.rateLimits.fiveHour
    )
    const week = this.buildRateLimitFields(
      this.hookInput?.rate_limits?.seven_day,
      this.config.thresholds.rateLimits.sevenDay
    )

    // Worktree-aware project directory resolution
    const worktree = this.hookInput?.worktree
    const projectRoot = worktree?.original_cwd || this.hookInput?.workspace?.project_dir || this.cwd
    const projectDirShort = path.basename(projectRoot)
    const homeShorten = (p: string): string =>
      this.homeDir && p.startsWith(this.homeDir) ? '~' + p.slice(this.homeDir.length) : p

    return {
      model: this.formatModelName(modelName),
      effort,
      contextWindow: formatTokens(contextWindowSize),
      tokenUsageActual: isIndeterminate ? '⟳ compacted' : formatTokens(effectiveTokens),
      tokenUsageEffective: isIndeterminate ? '⟳ compacted' : formatTokens(totalWithBuffer),
      tokenPercentageActual: isIndeterminate ? '⟳' : `${actualPercentage}%`,
      tokenPercentageEffective: isIndeterminate ? '⟳' : `${effectivePercentage}%`,
      tokensStatus: isIndeterminate
        ? 'normal'
        : contextUsage
          ? contextBarStatusToThresholdStatus(contextUsage.status)
          : 'normal',
      cost: formatCost(costUsd),
      costStatus: getThresholdStatus(costUsd, this.config.thresholds.cost),
      duration: formatDuration(durationMs),
      cwd: formatCwd(this.cwd, this.homeDir),
      branch: formatBranch(branch),
      branchColor: getBranchColor(branch),
      projectDirShort,
      projectDirFull: homeShorten(projectRoot),
      worktreeName: worktree?.name ?? '',
      branchWT: formatBranch(branch),
      displayMode,
      // Title, summary and snark are all LLM output. Blanked here rather than
      // upstream so that a project hidden AFTER it was used cannot leak a
      // leftover artifact from disk — suppression must not depend on the
      // artifact files happening to be absent.
      summary: this.hiddenProject ? '' : summaryText,
      title: this.hiddenProject ? '' : title,
      snarkyComment: this.hiddenProject ? undefined : snarkyMessage || undefined,
      contextUsage,
      warningCount: logMetrics.warningCount,
      errorCount: logMetrics.errorCount,
      logStatus,
      personaName,
      devMode,
      rateLimitFiveHourPercentage: fiveHour.percentage,
      rateLimitFiveHourResetsAt: fiveHour.resetsAt,
      rateLimitFiveHourStatus: fiveHour.status,
      rateLimitFiveHourFire: fiveHour.fire,
      rateLimitWeekPercentage: week.percentage,
      rateLimitWeekResetsAt: week.resetsAt,
      rateLimitWeekStatus: week.status,
      rateLimitWeekFire: week.fire,
      hiddenProject: this.hiddenProject,
    }
  }

  /**
   * Compute display fields for a single rate-limit window (5-hour or 7-day).
   *
   * Percentage and reset-time tokens stay empty below `thresholds.show`, so the
   * Formatter's empty-token handling hides them (and cleans up separators) until
   * usage is actually worth surfacing.
   */
  private buildRateLimitFields(
    window: { used_percentage: number; resets_at: number } | undefined,
    thresholds: { show: number; warning: number; critical: number; fire: number }
  ): { percentage: string; resetsAt: string; status: ThresholdStatus; fire: boolean } {
    if (!window || window.used_percentage < thresholds.show) {
      return { percentage: '', resetsAt: '', status: 'normal', fire: false }
    }
    return {
      percentage: `${Math.round(window.used_percentage)}%`,
      resetsAt: formatResetsAt(window.resets_at),
      status: getThresholdStatus(window.used_percentage, thresholds),
      fire: window.used_percentage >= thresholds.fire,
    }
  }

  /**
   * Determine display mode based on available data.
   *
   * Priority order:
   * 1. Resume message (if session was resumed and resume-message exists)
   * 2. Session summary (if exists with a title)
   * 3. Empty (brand new, nothing submitted)
   */
  private determineDisplayMode(summary: SessionSummaryState, resume: ResumeMessageState | null): DisplayMode {
    // Check if we have a meaningful summary
    const hasSummary =
      summary.session_title &&
      summary.session_title !== '' &&
      summary.session_title !== DEFAULT_PLACEHOLDERS.newSession &&
      summary.latest_intent !== DEFAULT_PLACEHOLDERS.awaitingFirstTurn

    // Priority 1: Resume message (explicit session continuation)
    if (resume && this.isResumedSession) {
      this.logger?.debug('Display mode selected: resume_message (resumed session with resume message)')
      return 'resume_message'
    }

    // Priority 2: Session summary (if exists with title)
    if (hasSummary) {
      this.logger?.debug('Display mode selected: session_summary (existing session summary)')
      return 'session_summary'
    }

    // Priority 3: Discovered resume message from previous session (new session, not explicit --continue)
    // This differs from Priority 1: here isResumedSession is false but we found a resume message from a prior session.
    // Provides context about what the user was working on before, even when not using --continue.
    if (resume) {
      this.logger?.debug('Display mode selected: resume_message (discovered resume message from previous session)')
      return 'resume_message'
    }

    this.logger?.debug('Display mode selected: empty_summary (new session with no summary)')
    return 'empty_summary'
  }

  /**
   * Get summary content based on display mode.
   */
  private getSummaryContent(
    displayMode: DisplayMode,
    summary: SessionSummaryState,
    resume: ResumeMessageState | null,
    snarkyMessage: string,
    emptySessionMessage: string,
    persona: PersonaDefinition | null
  ): { summaryText: string; title: string } {
    switch (displayMode) {
      case 'resume_message': {
        const resumeTitle = resume?.session_title
          ? `Last Session: ${resume.session_title}`
          : DEFAULT_PLACEHOLDERS.newSession
        let resumeSummary = resume?.snarky_comment || emptySessionMessage

        // Attribution wrapper: when source persona differs from current, prefix with source name.
        // Do not require a resolved PersonaDefinition; fall back to persona_id when persona is null.
        const isPersonaDisabled = persona?.id === 'disabled'

        if (
          resume?.persona_id &&
          resume.persona_display_name &&
          !isPersonaDisabled &&
          resume.persona_id !== persona?.id
        ) {
          resumeSummary = `${resume.persona_display_name}: ${resumeSummary}`
        }

        return {
          summaryText: resumeSummary,
          title: resumeTitle,
        }
      }

      case 'empty_summary':
        return {
          summaryText: emptySessionMessage,
          title: DEFAULT_PLACEHOLDERS.newSession,
        }

      case 'session_summary':
      default: {
        // Priority: snarky message > latest intent > title
        let summaryText = ''
        if (snarkyMessage) {
          summaryText = snarkyMessage
        } else if (summary.latest_intent) {
          summaryText = summary.latest_intent
        }
        return {
          summaryText,
          title: summary.session_title,
        }
      }
    }
  }

  /**
   * Format model name for display (strip "claude-" prefix if long).
   */
  private formatModelName(modelName: string): string {
    if (!modelName || modelName === 'unknown') return 'unknown'

    // Shorten common model names
    if (modelName.startsWith('claude-')) {
      return modelName.replace('claude-', '')
    }
    return modelName
  }
}

// ============================================================================
// Factory
// ============================================================================

/**
 * Factory function to create StatuslineService.
 */
export function createStatuslineService(config: StatuslineServiceConfig): StatuslineService {
  return new StatuslineService(config)
}

/**
 * Decorate the persona name with the active caveman level.
 * `off` leaves the name untouched; `full` renders a bare "(caveman)" tag;
 * other levels render "(caveman-<level>)". With no persona selected, returns
 * just the caveman tag.
 */
export function decoratePersonaName(personaName: string, level: CavemanLevel): string {
  if (level === 'off') return personaName
  const tag = level === 'full' ? 'caveman' : `caveman-${level}`
  return personaName ? `${personaName} (${tag})` : tag
}

/**
 * Deterministic index selection based on a seed string (session ID).
 * Produces a stable index for a given seed + array length, avoiding
 * the flickering caused by Math.random() on every render.
 *
 * Uses djb2 hash algorithm for fast, well-distributed hashing.
 *
 * @param seed - Seed string (typically session ID)
 * @param arrayLength - Length of array to index into
 * @returns Stable index in range [0, arrayLength)
 */
export function deterministicIndex(seed: string, arrayLength: number): number {
  if (arrayLength <= 1) return 0
  let hash = 5381
  for (let i = 0; i < seed.length; i++) {
    hash = ((hash << 5) + hash + seed.charCodeAt(i)) | 0
  }
  return Math.abs(hash) % arrayLength
}
