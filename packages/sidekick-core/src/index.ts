// Re-export shared types from @sidekick/types for consumer convenience
export type {
  // LLM types
  LLMProvider,
  LLMRequest,
  LLMResponse,
  Message,
  // Logger types
  Logger,
  LogLevel,
  Telemetry,
  // Event types
  EventContext,
  HookName,
  HookEvent,
  SessionStartHookEvent,
  SessionEndHookEvent,
  UserPromptSubmitHookEvent,
  PreToolUseHookEvent,
  PostToolUseHookEvent,
  StopHookEvent,
  PreCompactHookEvent,
  SubagentStartHookEvent,
  SubagentStopHookEvent,
  TranscriptEventType,
  TranscriptEntry,
  TranscriptMetrics,
  TranscriptEvent,
  SidekickEvent,
  // Handler types
  HandlerFilter,
  HookFilter,
  TranscriptFilter,
  AllFilter,
  HookResponse,
  HandlerResult,
  HandlerContext,
  EventHandler,
  HandlerRegistration,
  HandlerRegistry,
  // Task types
  TaskType,
  TaskPayload,
  SessionSummaryPayload,
  ResumeGenerationPayload,
  CleanupPayload,
  MetricsPersistPayload,
  TrackedTask,
  TaskRegistryState,
  // Daemon health types
  DaemonHealth,
  DaemonHealthStatus,
} from '@sidekick/types'

// Re-export task type constants and schemas
export {
  TaskTypes,
  SessionSummaryPayloadSchema,
  ResumeGenerationPayloadSchema,
  CleanupPayloadSchema,
  MetricsPersistPayloadSchema,
} from '@sidekick/types'

// Re-export type guards from @sidekick/types
export {
  isHookEvent,
  isTranscriptEvent,
  isSessionStartEvent,
  isSessionEndEvent,
  isUserPromptSubmitEvent,
  isPreToolUseEvent,
  isPostToolUseEvent,
  isStopEvent,
  isPreCompactEvent,
  isSubagentStartEvent,
  isSubagentStopEvent,
} from '@sidekick/types'

export * from './assets'
export { encodeProjectPath, reconstructTranscriptPath, claudeConfigDir } from './claude-paths'
export * from './sidekick-paths'
export {
  createPersonaLoader,
  discoverPersonas,
  getDefaultPersonasDir,
  loadPersonaFile,
  type PersonaLoader,
  type PersonaLoaderOptions,
  type PersonaLoadResult,
} from './persona-loader'
export * from './config'
export * from './config-writer'
export * from './hidden-projects'
export * from './feature-registry'
export * from './feature-types'
export * from './ipc/client'
export * from './ipc/protocol'
export { IpcServer } from './ipc/server'
export { IpcService, type IpcServiceOptions } from './ipc-service'
export {
  getLockPath,
  getPidPath,
  getProjectHash,
  getSocketPath,
  getTokenPath,
  getUserPidPath,
  getUserDaemonsDir,
} from './ipc/transport'

export { createConsoleLogger, type Logger as ConsoleLogger, type LoggerOptions as ConsoleLoggerOptions } from './logger'
export * from './runtime-context'
export * from './project-root'
export {
  createLogManager,
  createLoggerFacade,
  createDeferredLogger,
  setupGlobalErrorHandlers,
  getComponentLogLevel,
  DEFAULT_ROTATE_SIZE_BYTES,
  DEFAULT_MAX_FILES,
  LogEvents,
  logEvent,
  setSessionLogWriter,
  SessionLogWriter,
  type EventLogContext,
  type LogContext,
  type LogManager,
  type LogManagerOptions,
  type LoggerFacade,
  type LoggerFacadeOptions,
  type DeferredLogger,
  type UpgradeOptions,
  type SessionLogWriterOptions,
} from './structured-logging'

export {
  killAllDaemons,
  killZombieDaemons,
  findZombieDaemons,
  DaemonClient,
  type KillResult,
  type KillAllOptions,
  type UserPidInfo,
  type ZombieProcess,
} from './daemon-client'
export {
  SetupStatusService,
  createSetupStatusService,
  type SetupStatusServiceOptions,
  type ApiKeyName,
  type SetupState,
  type DoctorCheckOptions,
  type DoctorCheckResult,
  type DoctorItemResult,
  type DoctorApiKeyResult,
  type PluginInstallationStatus,
  type PluginLivenessStatus,
  type ApiKeySource,
  type ApiKeyDetectionResult,
  type ScopeDetectionResult,
  type AllScopesDetectionResult,
  USER_STATUS_FILENAME,
  PROJECT_STATUS_FILENAME,
} from './setup-status-service'
// Extracted modules — direct access to detection and reconciliation functions
export {
  toScopeStatus,
  determineOverallStatus,
  readKeyFromEnvFile,
  detectActualApiKey,
  detectAllApiKeys,
  buildUserApiKeyStatus,
  buildProjectApiKeyStatus,
  userApiKeyStatusFromHealth,
  projectApiKeyStatusFromHealth,
  DOCTOR_TIMEOUTS,
  getDoctorTimeout,
} from './api-key-detector'
export {
  spawnWithTimeout,
  detectActualStatusline,
  detectDevModeFromSettings,
  detectPluginInstallation,
  detectPluginLiveness,
} from './plugin-detector'
export {
  ClaudeCodeStatuslineProbe,
  checkStatuslineAvailability,
  DEFAULT_STATUSLINE_TTL_MS,
  type ClaudeCodeStatuslineProbeOptions,
  type StatuslineDetector,
} from './statusline-availability'
export { runDoctorCheck, type StatusFileIO } from './doctor-engine'
// Re-export validation utilities from shared-providers
export { validateOpenRouterKey, validateOpenAIKey, type ValidationResult } from '@sidekick/shared-providers'
export {
  installGitignoreSection,
  removeGitignoreSection,
  detectGitignoreStatus,
  detectLegacyGitignoreSection,
  removeLegacyGitignoreSection,
  SIDEKICK_SECTION_START,
  SIDEKICK_SECTION_END,
  SIDEKICK_GITIGNORE_HEADER,
  GITIGNORE_ENTRIES,
  type GitignoreResult,
} from './gitignore'
export { StagingServiceCore, SessionScopedStagingService, type StagingServiceCoreOptions } from './staging-service'
export {
  getStagingRoot,
  getHookDir,
  getReminderPath,
  isValidPathSegment,
  validatePathSegment,
  filterActiveReminderFiles,
  CONSUMED_FILE_PATTERN,
  createConsumedFilePattern,
  extractConsumedTimestamp,
} from './staging-paths'
export { HandlerRegistryImpl, type HandlerRegistryOptions } from './handler-registry'
export {
  extractContentPreview,
  extractTextFromContent,
  extractToolCallPreview,
  extractToolResultPreview,
} from './transcript-content'
export {
  getTimestampedPath,
  copyWithTimestamp,
  renameWithTimestamp,
  renameWithTimestampSync,
  copyWithTimestampSync,
  type TimestampedFileOptions,
} from './file-utils'
export {
  createDefaultMetrics,
  createDefaultTokenUsage,
  TranscriptServiceImpl,
  type TranscriptServiceOptions,
} from './transcript-service'
export { ServiceFactoryImpl, type ServiceFactoryOptions } from './service-factory'
export { InstrumentedLLMProvider, type InstrumentedLLMProviderConfig } from './instrumented-llm-provider'
export { InstrumentedProfileProviderFactory, type InstrumentationConfig } from './instrumented-profile-factory'
export { createHookableLogger, type LogHook, type HookableLoggerOptions } from './hookable-logger'
export {
  StateService,
  StateNotFoundError,
  StateCorruptError,
  type StateReadResult,
  type StateServiceOptions,
  // Typed state accessors
  sessionState,
  globalState,
  SessionStateAccessor,
  GlobalStateAccessor,
  type StateDescriptor,
  // Descriptors for state files owned by @sidekick/core
  TranscriptMetricsDescriptor,
  CompactionHistoryDescriptor,
  DaemonLogMetricsDescriptor,
  CliLogMetricsDescriptor,
  DaemonGlobalLogMetricsDescriptor,
  // Types for state schemas
  type PersistedTranscriptState,
} from './state/index.js'

export { encodeProjectDir, ProjectRegistryService, type PruneOptions, type PruneResult } from './project-registry'
export { readDaemonHealth, updateDaemonHealth } from './daemon-health'
export {
  touchStatuslineHeartbeat,
  hasRecentStatuslineRender,
  readStatuslineHeartbeat,
  STATUSLINE_HEARTBEAT_TTL_MS,
  STATUSLINE_HEARTBEAT_DEBOUNCE_MS,
} from './statusline-heartbeat'
export { isInSandbox } from './sandbox'
export { toErrorMessage } from './error-utils'
export { getGitFileStatus, parseGitStatusOutput } from './git-status'
export { loadUserProfile, type LoadUserProfileOptions } from './user-profile-loader'
export { CoalescingGuard } from './coalescing-guard'
export { computeBuildIdentity } from './build-identity'

// Note: LLMService should be imported directly from '@sidekick/shared-providers'
// to avoid circular dependencies between packages
