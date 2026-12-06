/**
 * Unified Hook Command Handler
 *
 * Implements `sidekick hook <hook-name>` command that:
 * 1. Accepts Claude Code hook input via stdin
 * 2. Executes hook logic (daemon + CLI handlers)
 * 3. Translates internal HookResponse to Claude Code format
 * 4. Outputs Claude Code-compatible JSON to stdout
 *
 * Enables the plugin to invoke hooks directly via:
 *   npx --yes @scotthamilton77/sidekick hook session-start
 *
 * @see docs/plans/2026-01-19-installation-distribution-design.md
 */

import type { Writable } from 'node:stream'
import type { Logger, SetupState } from '@sidekick/core'
import {
  DaemonClient,
  LogEvents,
  SetupStatusService,
  createAssetResolver,
  getDefaultAssetsDir,
  isInSandbox,
  isProjectHidden,
  logEvent,
  toErrorMessage,
  updateDaemonHealth,
} from '@sidekick/core'
import { checkDevModeConflict } from '../utils/dev-mode-guard.js'
import type { HiddenProjectVerdict } from '@sidekick/core'
import type { HookName, ParsedHookInput } from '@sidekick/types'
import type { RuntimeShell } from '../runtime.js'
import { handleHookCommand, type HookResponse } from './hook.js'

/**
 * Claude Code hook response format.
 * Different hooks have different expected fields.
 */
export interface ClaudeCodeHookResponse {
  // SessionStart blocking
  continue?: boolean
  stopReason?: string

  // UserPromptSubmit, PostToolUse, Stop blocking
  decision?: 'block' | 'allow'
  reason?: string

  // Common: message shown to user
  systemMessage?: string

  // Hook-specific output
  hookSpecificOutput?: {
    hookEventName?: string
    additionalContext?: string
    // PreToolUse specific
    permissionDecision?: 'allow' | 'deny'
    permissionDecisionReason?: string
  }
}

/**
 * Combine reason and additionalContext into a single string.
 * Used when Claude Code expects a single reason field.
 */
function combineReasonAndContext(
  reason: string | undefined,
  additionalContext: string | undefined,
  separator = '\n\n'
): string {
  if (reason && additionalContext) {
    return `${reason}${separator}${additionalContext}`
  }
  return reason ?? additionalContext ?? 'Blocked by Sidekick'
}

/**
 * Load safe word context from YAML template.
 * Returns undefined if loading fails (caller should skip injection).
 */
function loadSafeWordContext(safeWord: string, projectRoot: string | undefined, logger: Logger): string | undefined {
  try {
    const resolver = createAssetResolver({
      defaultAssetsDir: getDefaultAssetsDir(),
      projectRoot,
    })
    const template = resolver.resolveYaml<{ additionalContext?: string }>('reminders/safe-word-liveness.yaml')
    if (template?.additionalContext) {
      return template.additionalContext.replace('{{safeWord}}', safeWord)
    }
    logger.error('safe-word-liveness.yaml missing additionalContext field', { projectRoot })
    return undefined
  } catch (err) {
    logger.error('Failed to load safe-word-liveness.yaml', {
      error: toErrorMessage(err),
      projectRoot,
    })
    return undefined
  }
}

function addUserMessage(response: ClaudeCodeHookResponse, userMessage: string | undefined): void {
  if (userMessage) {
    response.systemMessage = userMessage
  }
}

function translateSessionStart(internal: HookResponse): ClaudeCodeHookResponse {
  const response: ClaudeCodeHookResponse = {}

  if (internal.blocking === true) {
    response.continue = false
    response.stopReason = internal.reason ?? 'Blocked by Sidekick'
  }

  if (internal.additionalContext) {
    response.hookSpecificOutput = { hookEventName: 'SessionStart', additionalContext: internal.additionalContext }
  }

  addUserMessage(response, internal.userMessage)
  return response
}

function translateUserPromptSubmit(internal: HookResponse): ClaudeCodeHookResponse {
  const response: ClaudeCodeHookResponse = {}

  if (internal.blocking === true) {
    response.decision = 'block'
    response.reason = internal.reason ?? 'Blocked by Sidekick'
  }

  if (internal.additionalContext) {
    response.hookSpecificOutput = {
      hookEventName: 'UserPromptSubmit',
      additionalContext: internal.additionalContext,
    }
  }

  addUserMessage(response, internal.userMessage)
  return response
}

function translatePreToolUse(internal: HookResponse): ClaudeCodeHookResponse {
  const response: ClaudeCodeHookResponse = {}

  if (internal.blocking === true) {
    response.hookSpecificOutput = {
      hookEventName: 'PreToolUse',
      permissionDecision: 'deny',
      permissionDecisionReason: combineReasonAndContext(internal.reason, internal.additionalContext),
    }
  } else if (internal.additionalContext) {
    response.hookSpecificOutput = {
      hookEventName: 'PreToolUse',
      permissionDecision: 'allow',
      permissionDecisionReason: internal.additionalContext,
    }
  }

  addUserMessage(response, internal.userMessage)
  return response
}

function translatePostToolUse(internal: HookResponse): ClaudeCodeHookResponse {
  const response: ClaudeCodeHookResponse = {}

  if (internal.blocking === true) {
    response.decision = 'block'
    response.reason = combineReasonAndContext(internal.reason, internal.additionalContext)
  } else if (internal.additionalContext) {
    response.hookSpecificOutput = {
      hookEventName: 'PostToolUse',
      additionalContext: internal.additionalContext,
    }
  }

  addUserMessage(response, internal.userMessage)
  return response
}

function translateStop(internal: HookResponse): ClaudeCodeHookResponse {
  const response: ClaudeCodeHookResponse = {}

  if (internal.blocking === true) {
    response.decision = 'block'
    if (!internal.reason && !internal.additionalContext) {
      response.reason = 'Task not complete - please continue'
    } else {
      response.reason = combineReasonAndContext(internal.reason, internal.additionalContext, '\n')
    }
  }

  addUserMessage(response, internal.userMessage)
  return response
}

function translateSubagentStart(internal: HookResponse): ClaudeCodeHookResponse {
  // SubagentStart cannot block; supports additionalContext injection and userMessage pass-through
  const response: ClaudeCodeHookResponse = {}

  if (internal.additionalContext) {
    response.hookSpecificOutput = {
      hookEventName: 'SubagentStart',
      additionalContext: internal.additionalContext,
    }
  }

  addUserMessage(response, internal.userMessage)
  return response
}

function translatePostCompact(internal: HookResponse): ClaudeCodeHookResponse {
  // PostCompact fires after compaction and is side-effects only. Claude Code's hook-output
  // schema has no PostCompact hookSpecificOutput/additionalContext variant, so emitting one
  // fails validation and the entire response is discarded. Only systemMessage is supported,
  // so additionalContext is intentionally dropped here.
  const response: ClaudeCodeHookResponse = {}
  addUserMessage(response, internal.userMessage)
  return response
}

const TRANSLATORS: Record<HookName, (internal: HookResponse) => ClaudeCodeHookResponse> = {
  SessionStart: translateSessionStart,
  SessionEnd: () => ({}),
  UserPromptSubmit: translateUserPromptSubmit,
  PreToolUse: translatePreToolUse,
  PostToolUse: translatePostToolUse,
  Stop: translateStop,
  PreCompact: () => ({}),
  PostCompact: translatePostCompact,
  SubagentStart: translateSubagentStart,
  // SubagentStop shares Stop's blocking semantics verbatim per Claude Code docs.
  SubagentStop: translateStop,
}

export function translateToClaudeCodeFormat(hookName: HookName, internal: HookResponse): ClaudeCodeHookResponse {
  return TRANSLATORS[hookName](internal)
}

const HOOK_ARG_TO_NAME: Record<string, HookName> = {
  'session-start': 'SessionStart',
  'session-end': 'SessionEnd',
  'user-prompt-submit': 'UserPromptSubmit',
  'pre-tool-use': 'PreToolUse',
  'post-tool-use': 'PostToolUse',
  stop: 'Stop',
  'pre-compact': 'PreCompact',
  'post-compact': 'PostCompact',
  'subagent-start': 'SubagentStart',
  'subagent-stop': 'SubagentStop',
  SessionStart: 'SessionStart',
  SessionEnd: 'SessionEnd',
  UserPromptSubmit: 'UserPromptSubmit',
  PreToolUse: 'PreToolUse',
  PostToolUse: 'PostToolUse',
  Stop: 'Stop',
  PreCompact: 'PreCompact',
  PostCompact: 'PostCompact',
  SubagentStart: 'SubagentStart',
  SubagentStop: 'SubagentStop',
}

export function parseHookArg(arg: string | undefined): HookName | undefined {
  return arg ? HOOK_ARG_TO_NAME[arg] : undefined
}

export interface HookCommandOptions {
  projectRoot: string
  hookInput: ParsedHookInput
  correlationId: string
  runtime: RuntimeShell
  /** Signal from dev-mode hooks: bypass conflict detection and auto-correct devMode flag if needed */
  forceDevMode?: boolean
  /**
   * Hidden-project verdict already resolved by `runCli`, which needs the answer
   * before this function is reached in order to skip session-state creation.
   * Supplied on the production path so the list is read once per invocation;
   * omitted, this function resolves it itself so a direct caller cannot end up
   * running a hidden project's hook.
   */
  hiddenVerdict?: HiddenProjectVerdict
}

/**
 * Messages for degraded mode (setup not complete).
 */
const DEGRADED_MODE_MESSAGES: Record<
  Exclude<SetupState, 'healthy'>,
  { additionalContext: string; userMessage: string }
> = {
  'not-run': {
    additionalContext: `Sidekick plugin detected but not configured. Features like reminders, personas, and statusline are unavailable until setup is complete. If you haven't already, ask the user if you should execute the sidekick-setup skill.`,
    userMessage: `Sidekick is installed but not configured. Run 'sidekick setup' to configure.`,
  },
  partial: {
    additionalContext: `Sidekick user setup is complete but this project is not configured. Features like reminders, personas, and statusline are unavailable until project setup is complete. If you haven't already, ask the user if you should execute the sidekick-setup skill.`,
    userMessage: `Sidekick project setup incomplete. Run 'sidekick setup' in this project to configure.`,
  },
  unhealthy: {
    additionalContext: `Sidekick is configured but unhealthy (possibly invalid API keys or missing configuration). Features are unavailable until issues are resolved. If you haven't already, ask the user if you should execute sidekick doctor.`,
    userMessage: `Sidekick configuration is unhealthy. Run 'sidekick doctor' to diagnose issues.`,
  },
}

/**
 * Hooks that should show informative degraded mode messages.
 * Other hooks return {} silently in degraded mode.
 */
const VERBOSE_DEGRADED_HOOKS: ReadonlySet<HookName> = new Set(['SessionStart', 'UserPromptSubmit'])

/**
 * Attempt to auto-configure the project on SessionStart.
 * Called when user has autoConfigureProjects: true preference and project is not yet configured.
 */
async function maybeAutoConfigureProject(projectRoot: string, logger: Logger, home?: string): Promise<boolean> {
  try {
    const setupService = new SetupStatusService(projectRoot, { logger, homeDir: home })
    const shouldAuto = await setupService.shouldAutoConfigureProject()
    if (!shouldAuto) return false

    const configured = await setupService.autoConfigureProject()
    if (configured) {
      logger.info('Project auto-configured on SessionStart', { projectRoot })
    }
    return configured
  } catch (err) {
    logger.warn('Failed to auto-configure project', {
      error: toErrorMessage(err),
      projectRoot,
    })
    return false
  }
}

/**
 * Check setup state and return degraded mode response if not healthy.
 * Returns null if setup is healthy and normal hook execution should proceed.
 */
async function checkSetupState(
  projectRoot: string,
  hookName: HookName,
  logger: Logger,
  home?: string
): Promise<HookResponse | null> {
  let state: SetupState
  try {
    const setupService = new SetupStatusService(projectRoot, { homeDir: home })
    state = await setupService.getSetupState()
  } catch (err) {
    // If we can't check setup state, assume healthy and proceed
    logger.warn('Failed to check setup state, assuming healthy', {
      error: toErrorMessage(err),
      hookName,
      projectRoot,
    })
    return null
  }

  if (state === 'healthy') {
    return null // Normal execution
  }

  // Log at appropriate level based on state
  const logData = { setupState: state, hookName, projectRoot }
  if (state === 'not-run') {
    logger.info('Hook operating in degraded mode - setup not run', logData)
  } else {
    logger.warn('Hook operating in degraded mode', logData)
  }

  // Only SessionStart and UserPromptSubmit return informative messages
  // Other hooks return empty response silently
  if (!VERBOSE_DEGRADED_HOOKS.has(hookName)) {
    return {}
  }

  const messages = DEGRADED_MODE_MESSAGES[state]
  return {
    additionalContext: messages.additionalContext,
    userMessage: messages.userMessage,
  }
}

/**
 * Ensure daemon is running for hook execution.
 * Non-throwing: logs warnings on failure and gracefully degrades.
 * Checks setup state first to avoid ProviderErrors when API keys aren't configured.
 *
 * @param projectRoot - Project root directory
 * @param logger - Logger for diagnostic output
 * @returns Whether daemon was successfully started
 */
async function ensureDaemonForHook(projectRoot: string, logger: Logger, home?: string): Promise<boolean> {
  // Fast-path: skip daemon entirely in sandbox mode.
  // Sandbox blocks Unix sockets, so DaemonClient.start() would timeout.
  if (isInSandbox()) {
    logger.debug('Skipping daemon start — sandbox mode')
    return false
  }

  // Check setup state before starting daemon to avoid ProviderErrors
  try {
    const setupService = new SetupStatusService(projectRoot, { homeDir: home })
    const setupState = await setupService.getSetupState()

    if (setupState !== 'healthy') {
      logger.debug('Skipping daemon start - setup not healthy', { setupState })
      return false
    }
  } catch (err) {
    // If we can't check setup status, proceed with daemon start attempt
    logger.warn('Failed to check setup status for daemon start, proceeding anyway', {
      error: toErrorMessage(err),
    })
  }

  try {
    const daemonClient = new DaemonClient(projectRoot, logger)
    await daemonClient.start()
    logger.debug('Daemon started for hook execution')
    await updateDaemonHealth(projectRoot, 'healthy', logger, undefined, home)
    return true
  } catch (err) {
    const errorMessage = toErrorMessage(err)
    await updateDaemonHealth(projectRoot, 'failed', logger, errorMessage, home)
    return false
  }
}

export interface HookCommandResult {
  exitCode: number
  output: string
}

/**
 * Parse JSON response from internal hook handler.
 * Returns empty object on parse failure or empty input.
 */
function parseInternalResponse(output: string, hookName: HookName, logger: Logger): HookResponse {
  if (!output) return {}
  try {
    return JSON.parse(output) as HookResponse
  } catch (err) {
    logger.warn('Failed to parse internal hook response', {
      hookName,
      error: toErrorMessage(err),
      output,
    })
    return {}
  }
}

/**
 * Handle `sidekick hook <hook-name>` command.
 *
 * This is the unified entry point for Claude Code plugin hooks:
 * 1. Accepts Claude Code hook input via stdin (already parsed)
 * 2. Dispatches to existing hook logic (daemon + CLI handlers)
 * 3. Translates internal response to Claude Code format
 * 4. Outputs Claude Code-compatible JSON
 *
 * @param hookName - The hook to execute
 * @param options - Hook execution options
 * @param logger - Logger for diagnostic output
 * @param stdout - Output stream for Claude Code response
 * @returns Exit code and output string
 */
export async function handleUnifiedHookCommand(
  hookName: HookName,
  options: HookCommandOptions,
  logger: Logger,
  stdout: Writable
): Promise<HookCommandResult> {
  // Recursion guard: when invoked inside a `claude -p` subprocess spawned by
  // Sidekick itself (see packages/shared-providers/src/claude-cli-spawn.ts),
  // bail before any side effects — no daemon spawn, no auto-configure, no IPC,
  // no logging, no LLM call — so nested subprocesses stay cheap and inert.
  // The env var is inherited transitively, so the guard fires at every depth.
  if (process.env.SIDEKICK_SUBPROCESS === '1') {
    stdout.write('{}\n')
    return { exitCode: 0, output: '{}' }
  }

  const { projectRoot, hookInput, correlationId, runtime, forceDevMode } = options

  // Hidden-project guard. THE chokepoint for DAEMON suppression — and only for
  // daemon suppression. It is not the chokepoint for state.
  //
  // Every automatic daemon interaction in the product funnels through this
  // function: `ensureDaemonForHook` below is the only thing that spawns a
  // daemon outside an explicit `sidekick daemon|persona|dev-mode|uninstall`
  // command, and all IPC happens downstream of it in `handleHookCommand`.
  // Returning here — before auto-configure, before spawn, before any socket
  // exists — is what makes hiding free of daemon cost: no pid file, no socket,
  // no ~/.sidekick/daemons/<hash>.pid, no LLM call.
  //
  // What this guard CANNOT do is stop state being written, because it does not
  // bracket the writers. `runCli` creates the per-session state directory
  // BEFORE routing reaches this function and persists cli-log-metrics.json
  // AFTER it returns, and the `logEvent` call below writes a per-session NDJSON
  // log. That is why the verdict is resolved up in `runCli` and handed down:
  // suppressing the daemon here while `runCli` suppresses the state writes is
  // one decision applied in two places, not two decisions. Do not "simplify"
  // this by resolving the verdict only here — that reintroduces an unbounded
  // accrual of session directories that nothing ever prunes, since the pruning
  // sweep belongs to the daemon that hiding stops from ever starting.
  //
  // Resolved locally when the caller did not supply a verdict, so no direct
  // caller of this function can run a hidden project's hook by accident.
  //
  // `{}` is the Claude Code "nothing to say" response — never an error, never
  // a stall. Fails safe: an unreadable hidden list yields hidden=false and the
  // hook proceeds normally (see isProjectHidden).
  const hiddenVerdict = options.hiddenVerdict ?? isProjectHidden(projectRoot, { homeDir: runtime.homeDir, logger })
  if (hiddenVerdict.hidden) {
    logEvent(
      logger,
      LogEvents.projectHiddenSuppressed(
        { sessionId: hookInput.sessionId, correlationId, hook: hookName },
        {
          surface: `hook:${hookName}`,
          projectRoot,
          // Passed through as-is. A fail-closed verdict has no matched entry,
          // and the builder omits what is absent rather than recording an
          // exact match on an empty path that nothing ever matched.
          matchedPath: hiddenVerdict.matchedPath,
          match: hiddenVerdict.match,
          reason: hiddenVerdict.matchedPath === undefined ? hiddenVerdict.error : undefined,
        }
      )
    )
    stdout.write('{}\n')
    return { exitCode: 0, output: '{}' }
  }

  logger.debug('Unified hook command invoked', { hookName, sessionId: hookInput.sessionId })

  // Dev-mode conflict detection.
  //
  // stdout stays '{}' and the exit code stays 0: that is the Claude Code
  // "nothing to say" contract, and suppression is a legitimate configuration,
  // not an error to surface in the transcript. The distinguishing signal goes
  // to stderr instead — see dev-mode-guard.ts, which owns it for every bail.
  const devModeGuard = await checkDevModeConflict(projectRoot, forceDevMode, logger, hookName, runtime.homeDir)
  if (devModeGuard === 'bail') {
    stdout.write('{}\n')
    return { exitCode: 0, output: '{}' }
  }

  // On SessionStart, attempt auto-configure if user preference is enabled
  // This must happen BEFORE checkSetupState so the project becomes configured
  if (hookName === 'SessionStart') {
    await maybeAutoConfigureProject(projectRoot, logger, runtime.homeDir)
  }

  // Ensure daemon is running (after auto-configure so setup state is current)
  const daemonAvailable = await ensureDaemonForHook(projectRoot, logger, runtime.homeDir)

  // Check setup state before attempting daemon/IPC operations
  // Skip daemon entirely if setup is not healthy to avoid ProviderErrors
  // Bypass degraded mode during liveness checks so the safe word gets injected
  const isLivenessCheck = !!process.env.SIDEKICK_LIVENESS_CHECK
  const degradedResponse = isLivenessCheck
    ? null
    : await checkSetupState(projectRoot, hookName, logger, runtime.homeDir)
  if (degradedResponse !== null) {
    // Return degraded mode response - no daemon interaction
    // Only SessionStart and UserPromptSubmit return informative messages;
    // other hooks return {} silently in degraded mode
    const claudeResponse = translateToClaudeCodeFormat(hookName, degradedResponse)
    const outputStr = JSON.stringify(claudeResponse)
    stdout.write(`${outputStr}\n`)
    logger.debug('Hook completed in degraded mode', { hookName })
    return { exitCode: 0, output: outputStr }
  }

  // Create a capture stream to intercept internal response
  let internalOutput = ''
  const captureStream = {
    write(chunk: string | Buffer): boolean {
      internalOutput += chunk.toString()
      return true
    },
  } as Writable

  // Execute existing hook logic, capturing internal response
  await handleHookCommand(
    hookName,
    {
      projectRoot,
      sessionId: hookInput.sessionId,
      hookInput,
      correlationId,
      runtime,
      daemonAvailable,
    },
    logger,
    captureStream
  )

  // Parse internal response (empty string yields empty object)
  const internalResponse = parseInternalResponse(internalOutput.trim(), hookName, logger)

  // Inject safe word liveness probe for SessionStart
  if (hookName === 'SessionStart') {
    const safeWord = process.env.SIDEKICK_LIVENESS_CHECK ?? 'nope'
    const safeWordContext = loadSafeWordContext(safeWord, projectRoot, logger)

    if (safeWordContext) {
      internalResponse.additionalContext = internalResponse.additionalContext
        ? `${internalResponse.additionalContext}\n\n${safeWordContext}`
        : safeWordContext
    }
  }

  // Translate to Claude Code format
  const claudeResponse = translateToClaudeCodeFormat(hookName, internalResponse)

  // Output Claude Code-compatible JSON
  const outputStr = JSON.stringify(claudeResponse)
  stdout.write(`${outputStr}\n`)

  logger.debug('Hook command completed', {
    hookName,
    hasBlocking: internalResponse.blocking,
    hasContext: !!internalResponse.additionalContext,
  })

  return { exitCode: 0, output: outputStr }
}
