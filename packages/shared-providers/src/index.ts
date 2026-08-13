/**
 * Shared LLM Providers Package
 *
 * Unified interface for interacting with various LLM providers.
 * Provides OpenAI, OpenRouter, and Anthropic CLI support with
 * automatic retries, fallback handling, and structured logging.
 *
 * @example
 * ```typescript
 * import { ProviderFactory } from '@sidekick/shared-providers'
 *
 * const factory = new ProviderFactory({
 *   provider: 'openai',
 *   apiKey: process.env.OPENAI_API_KEY,
 *   model: 'gpt-4',
 * }, logger)
 *
 * const provider = factory.create()
 * const response = await provider.complete({
 *   messages: [{ role: 'user', content: 'Hello!' }]
 * })
 * ```
 */

// Core interfaces (re-exported from @sidekick/types)
export type { Message, LLMRequest, LLMResponse, LLMProvider } from '@sidekick/types'

// Error types
export {
  ProviderError,
  RateLimitError,
  AuthError,
  KeyExpiredError,
  QuotaError,
  TimeoutError,
  MalformedResponseError,
  type AccountLimitState,
} from './errors'

// Account state lookup (used to explain quota and auth failures)
export { fetchOpenRouterAccountState, type AccountStateLookupOptions } from './openrouter-account'

// Key expiry assessment (used to separate a lapsed key from a wrong one)
export {
  describeKeyExpiry,
  DEFAULT_EXPIRY_WARNING_DAYS,
  EXPIRY_REMEDY,
  type KeyExpiry,
  type KeyExpiryStatus,
} from './key-expiry'
export {
  AccountStateMemory,
  accountStateMemory,
  DEFAULT_REFRESH_INTERVAL_MS,
  type RememberedAccountState,
} from './account-state-memory'

// Factory
export { ProviderFactory, type ProviderConfig, type ProviderType, type EmulatedProviderType } from './factory'

// Profile-based factory (reads config at call time)
export { ProfileProviderFactory } from './profile-factory'

// Fallback wrapper
export { FallbackProvider } from './fallback'

// Provider implementations (exported for advanced use cases)
export { OpenAINativeProvider, type OpenAINativeConfig } from './providers/openai-native'
export { AnthropicCliProvider, type AnthropicCliConfig } from './providers/anthropic-cli'
export { AbstractProvider, type ValidationResult, type ValidatableProvider } from './providers/base'

// API key validation utilities
export { validateOpenRouterKey, validateOpenAIKey, type ValidatableProviderType } from './validation'

// Emulator implementations (for cost-effective testing)
export {
  AbstractEmulator,
  EmulatorStateManager,
  OpenAIEmulator,
  OpenRouterEmulator,
  ClaudeCliEmulator,
  type EmulatorConfig,
  type EmulatorState,
  type ProviderCallState,
  type ClaudeCliEmulatorConfig,
} from './providers/emulators'

// Claude CLI utilities
export { spawnClaudeCli, type ClaudeCliSpawnOptions, type ClaudeCliSpawnResult } from './claude-cli-spawn'
