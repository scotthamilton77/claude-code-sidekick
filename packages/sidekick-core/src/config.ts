/**
 * Configuration Service Module
 *
 * Implements the configuration service per docs/design/CONFIG-SYSTEM.md.
 *
 * Provides a multi-layer configuration cascade with YAML domain files:
 * - core.yaml (core: paths, logging)
 * - llm.yaml (provider settings, model selection)
 * - transcript.yaml (watchDebounceMs, metricsPersistIntervalMs)
 * - features.yaml (feature flags and feature-specific settings)
 *
 * Cascade order (lowest to highest priority):
 * 1. External YAML defaults (from assets)
 * 2. Internal defaults (Zod)
 * 3. Environment variables (SIDEKICK_* plus .env files)
 * 4. User domain config (~/.sidekick/{domain}.yaml)
 * 5. Project domain config (.sidekick/{domain}.yaml)
 * 6. Project-local overrides (.sidekick/{domain}.local.yaml)
 *
 * Key features per LLD requirements:
 * - Deep-merge semantics for nested objects (arrays are replaced)
 * - Zod schema validation with strict mode (rejects unknown keys per §6.4)
 * - Config immutability after loading (Object.freeze per §2)
 * - Sensible defaults applied via Zod transforms
 *
 * @see docs/design/CONFIG-SYSTEM.md
 * @see docs/design/SCHEMA-CONTRACTS.md §6.4 (strict mode)
 * @see docs/ARCHITECTURE.md §3.3 Configuration Cascade
 */

import { config as loadDotenv } from 'dotenv'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { parse as parseYaml } from 'yaml'
import { z } from 'zod/v4'
import type { AssetResolver } from './assets'
import type { Logger } from '@sidekick/types'
import { toErrorMessage } from './error-utils.js'

// =============================================================================
// Deep Freeze Utility
// =============================================================================

/**
 * Recursively freezes an object and all nested objects/arrays.
 * Per design/CONFIG-SYSTEM.md §2: Config object is immutable after loading.
 */
function deepFreeze<T>(obj: T): T {
  if (obj === null || typeof obj !== 'object') {
    return obj
  }

  Object.freeze(obj)

  for (const key of Object.keys(obj)) {
    const value = (obj as Record<string, unknown>)[key]
    if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
      deepFreeze(value)
    }
  }

  return obj
}

// =============================================================================
// Domain Names and File Mappings
// =============================================================================

/**
 * Configuration domains as defined in docs/design/CONFIG-SYSTEM.md §3
 */
export type ConfigDomain = 'core' | 'llm' | 'transcript' | 'features'

export const DOMAIN_FILES: Record<ConfigDomain, string> = {
  core: 'core.yaml',
  llm: 'llm.yaml',
  transcript: 'transcript.yaml',
  features: 'features.yaml',
}

// =============================================================================
// Legacy Config Filenames
// =============================================================================

/**
 * Config filenames the cascade no longer reads, mapped to the remedy.
 *
 * `sidekick.config` predates the domain split; `config.yaml` / `config.local.yaml`
 * were renamed when the core domain got its own file. A file left under an old
 * name is not merged and not partially applied — it is skipped entirely, so every
 * setting inside it silently has no effect.
 */
export const LEGACY_CONFIG_FILES: Record<string, string> = {
  'sidekick.config': 'Migrate its settings into the domain files (core.yaml, llm.yaml, transcript.yaml, features.yaml)',
  'config.yaml': 'Rename it to "core.yaml"',
  'config.local.yaml': 'Rename it to "core.local.yaml"',
}

/** A legacy-named config file found on disk. */
export interface LegacyConfigFile {
  /** Absolute path to the ignored file. */
  path: string
  /** The legacy filename, e.g. `config.local.yaml`. */
  legacyName: string
  /** What to do about it, naming the file(s) the cascade actually reads. */
  remedy: string
  /** Which `.sidekick` directory it was found in. */
  scope: 'user' | 'project'
}

/**
 * Find legacy-named config files under the user and project `.sidekick` directories.
 *
 * Pure filesystem probe — used both by config loading (to warn) and by
 * `sidekick doctor` (to report). Keep the two surfaces on this one source of truth.
 */
export function detectLegacyConfigFiles(options: { projectRoot?: string; homeDir?: string } = {}): LegacyConfigFile[] {
  const homeDir = options.homeDir ?? homedir()
  const dirs: { dir: string; scope: 'user' | 'project' }[] = [{ dir: join(homeDir, '.sidekick'), scope: 'user' }]
  if (options.projectRoot) {
    const projectSidekick = join(options.projectRoot, '.sidekick')
    // A project rooted at the home directory would otherwise be reported twice.
    if (projectSidekick !== dirs[0].dir) {
      dirs.push({ dir: projectSidekick, scope: 'project' })
    }
  }

  const found: LegacyConfigFile[] = []
  for (const { dir, scope } of dirs) {
    for (const [legacyName, remedy] of Object.entries(LEGACY_CONFIG_FILES)) {
      const candidate = join(dir, legacyName)
      if (existsSync(candidate)) {
        found.push({ path: candidate, legacyName, remedy, scope })
      }
    }
  }
  return found
}

/**
 * Human-readable warning for a legacy config file. Shared by the config-load log
 * warning and `sidekick doctor` so both state the same consequence: the file is
 * ignored outright, not merged and not partially applied.
 */
export function legacyConfigFileWarning(file: LegacyConfigFile): string {
  return `Legacy config file "${file.path}" is IGNORED — nothing in it is applied, so every setting it contains has had no effect. ${file.remedy}.`
}

// =============================================================================
// Zod Schemas - Per docs/design/CONFIG-SYSTEM.md §5
// =============================================================================

// --- Core Config Schema (§5.1) ---

const LogLevelSchema = z.enum(['trace', 'debug', 'info', 'warn', 'error', 'fatal'])

const LoggingSchema = z
  .object({
    level: z.enum(['debug', 'info', 'warn', 'error']),
    format: z.enum(['pretty', 'json']),
    consoleEnabled: z.boolean(),
    /** Per-component log level overrides. Keys are component names (e.g., 'reminders', 'statusline'). */
    components: z.record(z.string(), LogLevelSchema).optional(),
    /** Log rotation settings. Defaults come from core.defaults.yaml (2MB/2 files). */
    rotation: z
      .object({
        maxSizeBytes: z.number().min(1),
        maxFiles: z.number().min(1),
      })
      .optional(),
  })
  .strict()
  .transform((val) => ({
    ...val,
    components: val.components ?? {},
  }))

const PathsSchema = z
  .object({
    state: z.string(),
    assets: z.string().optional(),
  })
  .strict()

// Daemon and IPC defaults now come from assets/sidekick/defaults/core.defaults.yaml

const ProjectsSchema = z
  .object({
    retentionDays: z.number().min(1),
  })
  .strict()

const CleanupSchema = z
  .object({
    sessionMaxAgeDays: z.number().min(1).default(7),
    logMaxAgeDays: z.number().min(1).default(30),
    intervalHours: z.number().min(1).default(4),
  })
  .strict()

const DaemonSchema = z
  .object({
    idleTimeoutMs: z.number().min(0),
    shutdownTimeoutMs: z.number().min(0),
    projects: ProjectsSchema.default({ retentionDays: 30 }),
    // Per-field defaults (see CleanupSchema) make any subset of keys valid —
    // partial overrides are filled at parse time. The object-level default
    // covers the case where `cleanup` is omitted entirely.
    cleanup: CleanupSchema.default({ sessionMaxAgeDays: 7, logMaxAgeDays: 30, intervalHours: 4 }),
  })
  .strict()

const IpcSchema = z
  .object({
    connectTimeoutMs: z.number().min(0),
    requestTimeoutMs: z.number().min(0),
    maxRetries: z.number().min(0),
    retryDelayMs: z.number().min(0),
  })
  .strict()

const DevelopmentSchema = z
  .object({
    enabled: z.boolean(),
  })
  .strict()

/**
 * Note: there is deliberately no top-level `core.projects` key. The
 * hidden-project list lives in its own file (`~/.sidekick/hidden-projects.yaml`,
 * see `hidden-projects.ts`) precisely so that a malformed hidden list cannot
 * fail this `.strict()` schema and take `loadConfig()` — and therefore every
 * command in every project on the machine — down with it.
 */
export const CoreConfigSchema = z
  .object({
    logging: LoggingSchema,
    paths: PathsSchema,
    daemon: DaemonSchema,
    ipc: IpcSchema,
    development: DevelopmentSchema,
  })
  .strict()

export type CoreConfig = z.infer<typeof CoreConfigSchema>

// --- LLM Config Schema (§5.2) ---

const LlmProviderSchema = z.enum(['claude-cli', 'openai', 'openrouter', 'custom', 'emulator'])

const EmulatedProviderSchema = z.enum(['claude-cli', 'openai', 'openrouter'])

/**
 * LLM Profile Schema - complete standalone configuration for an LLM.
 * Profiles are referenced by ID from features.
 * All fields are required - defaults come from YAML in assets/sidekick/defaults/llm.defaults.yaml
 */
const LlmProfileSchema = z.object({
  provider: LlmProviderSchema,
  model: z.string(),
  temperature: z.number().min(0).max(2),
  maxTokens: z.number().positive(),
  timeout: z.number().min(1).max(300),
  timeoutMaxRetries: z.number().min(0).max(10),
  // Optional fallback profile ID from fallbackProfiles namespace
  fallbackProfileId: z.string().optional(),
  // OpenRouter-specific provider routing (ignored for other providers)
  providerAllowlist: z.array(z.string()).optional(),
  providerBlocklist: z.array(z.string()).optional(),
  // OpenRouter-specific: toggle the model's reasoning mode (maps to reasoning.enabled).
  // Ignored for non-openrouter providers.
  reasoning: z.boolean().optional(),
})

export type LlmProfile = z.infer<typeof LlmProfileSchema>

// LLM defaults now come from assets/sidekick/defaults/llm.defaults.yaml

export const LlmConfigSchema = z
  .object({
    defaultProfile: z.string(),
    defaultFallbackProfileId: z.string().optional(),
    profiles: z.record(z.string(), LlmProfileSchema),
    fallbackProfiles: z.record(z.string(), LlmProfileSchema).optional(),
    global: z
      .object({
        debugDumpEnabled: z.boolean(),
        emulatedProvider: EmulatedProviderSchema.optional(),
      })
      .strict()
      .optional(),
  })
  .strict()
  .superRefine((data, ctx) => {
    // Validate defaultProfile references an existing profile
    if (!data.profiles[data.defaultProfile]) {
      ctx.addIssue({
        code: 'custom',
        message: `defaultProfile "${data.defaultProfile}" not found in profiles`,
        path: ['defaultProfile'],
        input: data.defaultProfile,
      })
    }
    // Validate defaultFallbackProfileId references an existing fallback profile
    if (data.defaultFallbackProfileId && !data.fallbackProfiles?.[data.defaultFallbackProfileId]) {
      ctx.addIssue({
        code: 'custom',
        message: `defaultFallbackProfileId "${data.defaultFallbackProfileId}" not found in fallbackProfiles`,
        path: ['defaultFallbackProfileId'],
        input: data.defaultFallbackProfileId,
      })
    }
    // Validate per-profile fallbackProfileId references
    for (const [profileName, profile] of Object.entries(data.profiles)) {
      if (profile.fallbackProfileId && !data.fallbackProfiles?.[profile.fallbackProfileId]) {
        ctx.addIssue({
          code: 'custom',
          message: `Profile "${profileName}" fallbackProfileId "${profile.fallbackProfileId}" not found in fallbackProfiles`,
          path: ['profiles', profileName, 'fallbackProfileId'],
          input: profile.fallbackProfileId,
        })
      }
    }
  })
  .transform((val) => ({
    defaultProfile: val.defaultProfile,
    defaultFallbackProfileId: val.defaultFallbackProfileId,
    profiles: val.profiles,
    fallbackProfiles: val.fallbackProfiles ?? {},
    global: val.global ?? { debugDumpEnabled: false, emulatedProvider: undefined },
  }))

export type LlmConfig = z.infer<typeof LlmConfigSchema>

// --- Transcript Config Schema (§5.3) ---

// Transcript defaults now come from assets/sidekick/defaults/transcript.defaults.yaml

export const TranscriptConfigSchema = z
  .object({
    watchDebounceMs: z.number().min(0),
    metricsPersistIntervalMs: z.number(),
  })
  .strict()

export type TranscriptConfig = z.infer<typeof TranscriptConfigSchema>

// --- Features Config Schema (§5.4) ---

const FeatureSettingsSchema = z.record(z.string(), z.unknown())

const FeatureEntrySchema = z
  .object({
    enabled: z.boolean().optional(),
    settings: FeatureSettingsSchema.optional(),
  })
  .strict()
  .transform((val) => ({
    enabled: val.enabled ?? true,
    settings: val.settings ?? {},
  }))

export const FeaturesConfigSchema = z
  .record(z.string(), FeatureEntrySchema)
  .optional()
  .transform((val) => val ?? {})

export type FeatureConfig = z.infer<typeof FeatureEntrySchema>
export type FeaturesConfig = z.infer<typeof FeaturesConfigSchema>

// --- Unified Config Type (§5.5) ---

export interface SidekickConfig {
  core: CoreConfig
  llm: LlmConfig
  transcript: TranscriptConfig
  features: FeaturesConfig
}

// Combined schema for full validation
// All domains are required - defaults come from YAML in assets/sidekick/defaults/
export const SidekickConfigSchema = z.object({
  core: CoreConfigSchema,
  llm: LlmConfigSchema,
  transcript: TranscriptConfigSchema,
  features: FeaturesConfigSchema,
})

// =============================================================================
// Deep Merge Utility
// =============================================================================

/**
 * Deep merge two objects. Per CONFIG-SYSTEM.md §4.1:
 * - Objects: Deep merged
 * - Arrays: Replaced (higher priority replaces lower)
 * - Primitives: Replaced
 */
export function deepMerge<T extends Record<string, unknown>>(base: T, override: Record<string, unknown>): T {
  const result = { ...base } as Record<string, unknown>

  for (const key of Object.keys(override)) {
    const baseVal = result[key]
    const overrideVal = override[key]

    if (
      baseVal !== null &&
      typeof baseVal === 'object' &&
      !Array.isArray(baseVal) &&
      overrideVal !== null &&
      typeof overrideVal === 'object' &&
      !Array.isArray(overrideVal)
    ) {
      result[key] = deepMerge(baseVal as Record<string, unknown>, overrideVal as Record<string, unknown>)
    } else {
      result[key] = overrideVal
    }
  }

  return result as T
}

/**
 * Coerce a string value to its appropriate type.
 * Supports: boolean, number, JSON arrays/objects, string
 */
export function coerceValue(raw: string): unknown {
  // Boolean
  if (raw === 'true') return true
  if (raw === 'false') return false

  // Number
  const num = Number(raw)
  if (!isNaN(num) && raw !== '') return num

  // JSON array or object
  if ((raw.startsWith('[') && raw.endsWith(']')) || (raw.startsWith('{') && raw.endsWith('}'))) {
    try {
      return JSON.parse(raw)
    } catch {
      // Fall through to string
    }
  }

  // String (remove quotes if present)
  if ((raw.startsWith('"') && raw.endsWith('"')) || (raw.startsWith("'") && raw.endsWith("'"))) {
    return raw.slice(1, -1)
  }

  return raw
}

/**
 * Set a nested value in an object given a path array.
 */
export function setNestedValue(obj: Record<string, unknown>, path: string[], value: unknown): void {
  let current = obj
  for (let i = 0; i < path.length - 1; i++) {
    const key = path[i]
    if (!(key in current) || typeof current[key] !== 'object' || current[key] === null) {
      current[key] = {}
    }
    current = current[key] as Record<string, unknown>
  }
  current[path[path.length - 1]] = value
}

// =============================================================================
// YAML File Loading
// =============================================================================

/**
 * Try to read and parse a YAML file. Returns null if file doesn't exist.
 * Throws on parse errors.
 */
export function tryReadYaml(filePath: string): Record<string, unknown> | null {
  if (!existsSync(filePath)) {
    return null
  }

  const content = readFileSync(filePath, 'utf8')

  try {
    const parsed = parseYaml(content) as Record<string, unknown> | null
    // YAML.parse returns undefined/null for empty files
    return parsed ?? {}
  } catch (err) {
    const message = toErrorMessage(err)
    throw new Error(`Failed to parse YAML at ${filePath}: ${message}`, { cause: err })
  }
}

// =============================================================================
// Environment Variable Loading
// =============================================================================

/**
 * Load environment files in cascade order.
 * Per docs/design/CONFIG-SYSTEM.md §4: env is layer 2.
 */
function loadEnvFiles(homeDir: string, projectRoot?: string): void {
  const envPaths: string[] = []

  // User env (~/.sidekick/.env)
  const userEnv = join(homeDir, '.sidekick', '.env')
  if (existsSync(userEnv)) {
    envPaths.push(userEnv)
  }

  if (projectRoot) {
    // Project .sidekick/.env
    const projectEnv = join(projectRoot, '.sidekick', '.env')
    if (existsSync(projectEnv)) {
      envPaths.push(projectEnv)
    }

    // Project .sidekick/.env.local (highest env priority)
    const projectLocalEnv = join(projectRoot, '.sidekick', '.env.local')
    if (existsSync(projectLocalEnv)) {
      envPaths.push(projectLocalEnv)
    }
  }

  // Load in order (each subsequent file overrides previous values)
  for (const envPath of envPaths) {
    loadDotenv({ path: envPath, override: true, quiet: true })
  }
}

/**
 * Map environment variables to config structure.
 * Uses SIDEKICK_* prefix with underscore-to-path mapping.
 *
 * Exported so that surfaces which report where a value came from can name the
 * environment as a layer instead of mis-attributing it to the bundled defaults.
 * Callers that want the `.env` files applied first must run through
 * `loadConfig`/`createConfigService`, which populate `process.env`.
 */
export function envToConfig(env: NodeJS.ProcessEnv): Record<string, Record<string, unknown>> {
  const result: Record<string, Record<string, unknown>> = {}

  // Define explicit mappings for environment variables
  const mappings: Record<string, { domain: ConfigDomain; path: string[] }> = {
    // Core domain
    SIDEKICK_LOG_LEVEL: { domain: 'core', path: ['logging', 'level'] },
    SIDEKICK_LOG_FORMAT: { domain: 'core', path: ['logging', 'format'] },
    SIDEKICK_STATE_PATH: { domain: 'core', path: ['paths', 'state'] },
    SIDEKICK_ASSETS_PATH: { domain: 'core', path: ['paths', 'assets'] },
    SIDEKICK_DEVELOPMENT_ENABLED: { domain: 'core', path: ['development', 'enabled'] },

    // LLM domain (profile-based - limited env var support)
    SIDEKICK_EMULATED_PROVIDER: { domain: 'llm', path: ['global', 'emulatedProvider'] },
    SIDEKICK_LLM_DEBUG_DUMP: { domain: 'llm', path: ['global', 'debugDumpEnabled'] },

    // Transcript domain
    SIDEKICK_TRANSCRIPT_WATCH_DEBOUNCE: { domain: 'transcript', path: ['watchDebounceMs'] },
    SIDEKICK_TRANSCRIPT_METRICS_INTERVAL: { domain: 'transcript', path: ['metricsPersistIntervalMs'] },
  }

  for (const [envKey, mapping] of Object.entries(mappings)) {
    const val = env[envKey]
    if (val !== undefined) {
      if (!result[mapping.domain]) {
        result[mapping.domain] = {}
      }
      setNestedValue(result[mapping.domain], mapping.path, coerceValue(val))
    }
  }

  return result
}

// =============================================================================
// Config Loading
// =============================================================================

export interface ConfigServiceOptions {
  projectRoot?: string
  homeDir?: string
  /** AssetResolver for loading external defaults from YAML files */
  assets?: AssetResolver
  /** Logger for config loading diagnostics (overrides, warnings) */
  logger?: Logger
}

interface LoadedSource {
  source: string
  domain?: ConfigDomain
}

/**
 * External YAML defaults file paths by domain.
 * These are loaded from assets as Layer 0 of the cascade.
 */
export const EXTERNAL_DEFAULTS_FILES: Record<ConfigDomain, string> = {
  core: 'defaults/core.defaults.yaml',
  llm: 'defaults/llm.defaults.yaml',
  transcript: 'defaults/transcript.defaults.yaml',
  features: 'defaults/features.defaults.yaml',
}

/**
 * Load external defaults from YAML asset files.
 * Returns null if no asset resolver provided or file not found.
 */
function loadExternalDefaults(domain: ConfigDomain, assets?: AssetResolver): Record<string, unknown> | null {
  if (!assets) {
    return null
  }

  const filePath = EXTERNAL_DEFAULTS_FILES[domain]
  return assets.resolveYaml<Record<string, unknown>>(filePath) ?? null
}

/**
 * Load domain configuration with full cascade.
 *
 * Cascade order per docs/design/CONFIG-SYSTEM.md §4:
 * 1. External YAML defaults (from assets)
 * 2. Internal defaults (via Zod)
 * 3. Environment variables
 * 4. User domain config (~/.sidekick/{domain}.yaml)
 * 5. Project domain config (.sidekick/{domain}.yaml)
 * 6. Project-local override (.sidekick/{domain}.local.yaml)
 */
function loadDomainConfig(
  domain: ConfigDomain,
  envConfig: Record<string, Record<string, unknown>>,
  userDomainPath: string,
  projectDomainPath: string | null,
  projectLocalPath: string | null,
  assets?: AssetResolver
): { config: Record<string, unknown>; sources: LoadedSource[] } {
  const sources: LoadedSource[] = []
  let merged: Record<string, unknown> = {}

  // 1. External YAML defaults (lowest priority)
  const externalDefaults = loadExternalDefaults(domain, assets)
  if (externalDefaults) {
    merged = deepMerge(merged, externalDefaults)
    sources.push({ source: `assets:${EXTERNAL_DEFAULTS_FILES[domain]}`, domain })
  }

  // 2. Environment variables for this domain
  if (envConfig[domain]) {
    merged = deepMerge(merged, envConfig[domain])
    sources.push({ source: 'environment', domain })
  }

  // 3. User domain YAML
  const userDomain = tryReadYaml(userDomainPath)
  if (userDomain) {
    merged = deepMerge(merged, userDomain)
    sources.push({ source: userDomainPath, domain })
  }

  // 4. Project domain YAML
  if (projectDomainPath) {
    const projectDomain = tryReadYaml(projectDomainPath)
    if (projectDomain) {
      merged = deepMerge(merged, projectDomain)
      sources.push({ source: projectDomainPath, domain })
    }
  }

  // 5. Project-local override
  if (projectLocalPath) {
    const projectLocal = tryReadYaml(projectLocalPath)
    if (projectLocal) {
      merged = deepMerge(merged, projectLocal)
      sources.push({ source: projectLocalPath, domain })
    }
  }

  return { config: merged, sources }
}

/**
 * Validate that all profile references in feature configs point to valid profiles.
 * Called after Zod parsing to ensure referential integrity.
 */
function validateProfileReferences(config: SidekickConfig): void {
  const validProfiles = new Set(Object.keys(config.llm.profiles))
  const validFallbacks = new Set(Object.keys(config.llm.fallbackProfiles))
  const errors: string[] = []

  for (const [featureName, featureConfig] of Object.entries(config.features)) {
    const llmConfig = featureConfig.settings?.llm
    if (!llmConfig || typeof llmConfig !== 'object') continue

    for (const [subFeature, subConfig] of Object.entries(llmConfig as Record<string, unknown>)) {
      if (typeof subConfig !== 'object' || subConfig === null) continue
      const sub = subConfig as Record<string, unknown>

      // profile must reference a primary profile (not a fallback)
      if (typeof sub.profile === 'string') {
        if (!validProfiles.has(sub.profile)) {
          errors.push(`features.${featureName}.settings.llm.${subFeature}.profile: Unknown profile "${sub.profile}"`)
        }
        if (validFallbacks.has(sub.profile)) {
          errors.push(
            `features.${featureName}.settings.llm.${subFeature}.profile: "${sub.profile}" is a fallback profile, not a primary profile`
          )
        }
      }

      // fallbackProfile must reference a fallback profile
      if (typeof sub.fallbackProfile === 'string' && !validFallbacks.has(sub.fallbackProfile)) {
        errors.push(
          `features.${featureName}.settings.llm.${subFeature}.fallbackProfile: Unknown fallback "${sub.fallbackProfile}"`
        )
      }
    }
  }

  if (errors.length > 0) {
    throw new Error(`Invalid profile references:\n${errors.join('\n')}`)
  }
}

/**
 * Load and validate the full Sidekick configuration.
 */
export function loadConfig(options: ConfigServiceOptions): SidekickConfig {
  const homeDir = options.homeDir ?? homedir()
  const projectRoot = options.projectRoot

  // Step 1: Load env files (populates process.env)
  loadEnvFiles(homeDir, projectRoot)

  // Step 2: Parse env vars into domain structure
  const envConfig = envToConfig(process.env)

  // Step 3: Build paths for domain files
  const userSidekick = join(homeDir, '.sidekick')
  const projectSidekick = projectRoot ? join(projectRoot, '.sidekick') : null

  // Step 4: Load each domain with full cascade
  const domains: ConfigDomain[] = ['core', 'llm', 'transcript', 'features']
  const domainConfigs: Record<string, Record<string, unknown>> = {}

  for (const domain of domains) {
    const filename = DOMAIN_FILES[domain]
    const userDomainPath = join(userSidekick, filename)
    const projectDomainPath = projectSidekick ? join(projectSidekick, filename) : null
    const projectLocalPath = projectSidekick
      ? join(projectSidekick, `${filename.replace('.yaml', '.local.yaml')}`)
      : null

    const { config } = loadDomainConfig(
      domain,
      envConfig,
      userDomainPath,
      projectDomainPath,
      projectLocalPath,
      options.assets
    )

    domainConfigs[domain] = config
  }

  // Step 4b: Warn about legacy-named config files (present on disk, never read)
  for (const legacy of detectLegacyConfigFiles({ projectRoot, homeDir })) {
    options.logger?.warn(legacyConfigFileWarning(legacy), {
      path: legacy.path,
      legacyName: legacy.legacyName,
      scope: legacy.scope,
    })
  }

  // Step 5: Validate with Zod (applies defaults)
  const result = SidekickConfigSchema.safeParse(domainConfigs)
  if (!result.success) {
    const issues = result.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`).join('; ')
    options.logger?.error('Configuration validation failed', { issues })
    throw new Error(`Configuration validation failed: ${issues}`)
  }

  // Step 6: Validate profile references in feature configs
  try {
    validateProfileReferences(result.data)
  } catch (err) {
    options.logger?.error('Profile reference validation failed', { error: (err as Error).message })
    throw err
  }

  // Step 7: Freeze config for immutability
  return deepFreeze(result.data)
}

// =============================================================================
// ConfigService
// =============================================================================

export interface ConfigService {
  /** Get a specific domain config */
  get core(): CoreConfig
  get llm(): LlmConfig
  get transcript(): TranscriptConfig
  get features(): FeaturesConfig

  /** Get the full config object */
  getAll(): SidekickConfig

  /** Get a specific feature's config */
  getFeature<T = Record<string, unknown>>(name: string): FeatureConfig & { settings: T }

  /** Sources loaded for debugging */
  sources: string[]
}

/** Directory, relative to an asset cascade layer, holding per-feature defaults. */
const FEATURE_DEFAULTS_DIR = 'defaults/features'

/** Filename suffix that marks a per-feature defaults file. */
const FEATURE_DEFAULTS_SUFFIX = '.defaults.yaml'

/**
 * A feature name is an identifier, never a path fragment.
 *
 * `FeaturesConfigSchema` is a `z.record(z.string(), ...)`, so a feature name is
 * whatever a YAML key happened to be, and the name is interpolated straight
 * into a relative asset path. Two untrusted sources reach it: keys read from
 * `features.yaml`, which is committable and therefore attacker-chosen in a
 * cloned repository, and the first segment of a `config get features.<name>`
 * dot-path. Without this constraint a name of `../../..` escapes the asset
 * cascade entirely.
 *
 * `.` is excluded along with the separators: `..` is the traversal primitive,
 * and a name containing a dot could never be addressed through a dot-path
 * anyway, since `parseDotPath` splits on exactly that character.
 */
const FEATURE_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]*$/

/** Whether a string is usable as a feature name. See {@link FEATURE_NAME_PATTERN}. */
export function isValidFeatureName(featureName: string): boolean {
  return FEATURE_NAME_PATTERN.test(featureName)
}

/**
 * Relative asset path of a feature's bundled defaults file, or null when the
 * name is not a valid feature identifier.
 *
 * Per-feature defaults deliberately do NOT live in `features.defaults.yaml`
 * (see {@link EXTERNAL_DEFAULTS_FILES}), which is why loading the four domain
 * files is not enough to know a feature's effective configuration.
 *
 * Returning null rather than a path is what makes the unsafe lookup
 * unrepresentable: this is the only place a feature name becomes a path, so a
 * caller that cannot get a string cannot reach the filesystem with one.
 */
export function featureDefaultsAssetPath(featureName: string): string | null {
  if (!isValidFeatureName(featureName)) {
    return null
  }
  return `${FEATURE_DEFAULTS_DIR}/${featureName}${FEATURE_DEFAULTS_SUFFIX}`
}

/**
 * Load feature defaults from YAML.
 * The YAML file is expected to have nested structure: { enabled, settings }.
 */
function loadFeatureDefaults(
  featureName: string,
  assets?: AssetResolver,
  logger?: Logger
): { enabled: boolean; settings: Record<string, unknown> } | null {
  if (!assets) {
    logger?.debug('loadFeatureDefaults: no assets resolver', { featureName })
    return null
  }

  const filePath = featureDefaultsAssetPath(featureName)
  if (filePath === null) {
    // Not an error: a feature the user named oddly simply ships no bundled
    // defaults, and its own config below still applies. Throwing here would let
    // one junk key in `features.yaml` take down `config get features`.
    logger?.debug('loadFeatureDefaults: not a valid feature name, no bundled defaults', { featureName })
    return null
  }

  const resolvedPath = assets.resolvePath(filePath)
  logger?.debug('loadFeatureDefaults: resolving YAML', {
    featureName,
    filePath,
    resolvedPath,
    cascadeLayers: assets.cascadeLayers,
  })

  const defaults = assets.resolveYaml<Record<string, unknown>>(filePath)

  if (!defaults) {
    logger?.debug('loadFeatureDefaults: YAML not found or empty', { featureName, filePath })
    return null
  }

  // Expect YAML to already have { enabled, settings } structure
  const validated = FeatureEntrySchema.parse(defaults)
  logger?.debug('loadFeatureDefaults: loaded and validated', {
    featureName,
    enabled: validated.enabled,
    settingsKeys: Object.keys(validated.settings),
    settings: validated.settings,
  })
  return validated
}

/**
 * Names of every feature that ships a bundled defaults file, across all asset
 * cascade layers.
 *
 * A feature exists as far as configuration is concerned if it has bundled
 * defaults, whether or not the user has ever written a line about it — so this
 * is the only way to enumerate the features domain without hard-coding names.
 * Layers are unioned rather than shadowed: a layer that adds a feature adds it,
 * and one that overrides an existing file changes that feature's values (which
 * `resolveYaml` already handles), not the set of names.
 */
export function listBundledFeatureNames(assets?: AssetResolver): string[] {
  if (!assets) {
    return []
  }

  const names = new Set<string>()
  for (const layer of assets.cascadeLayers) {
    const dir = join(layer, FEATURE_DEFAULTS_DIR)
    if (!existsSync(dir)) {
      continue
    }
    for (const entry of readdirSync(dir)) {
      if (!entry.endsWith(FEATURE_DEFAULTS_SUFFIX)) {
        continue
      }
      const name = entry.slice(0, -FEATURE_DEFAULTS_SUFFIX.length)
      // Never advertise a name that cannot be resolved back to its own file
      // (`..defaults.yaml` would yield `.`), which keeps the null branch in
      // `resolveFeaturesConfig` genuinely unreachable for enumerated names.
      if (isValidFeatureName(name)) {
        names.add(name)
      }
    }
  }

  return [...names].sort()
}

/**
 * Resolve one feature's effective configuration: bundled per-feature defaults
 * with the cascade-loaded user config merged on top.
 *
 * This is the single definition of what a feature's configuration IS. Every
 * surface that answers that question — the runtime accessor
 * {@link ConfigService.getFeature} and `configGet`'s reporting of the features
 * domain — must route through here, or a reporting surface can disagree with
 * the code it claims to describe.
 *
 * Returns null when the feature is unknown to both sides: no bundled defaults
 * file and nothing in the user's config. Callers that must return a value for
 * any name substitute `{ enabled: true, settings: {} }`; callers that report
 * what exists use the null to say "no such feature".
 */
export function resolveFeatureConfig(
  featureName: string,
  features: FeaturesConfig,
  assets?: AssetResolver,
  logger?: Logger
): FeatureConfig | null {
  const externalDefaults = loadFeatureDefaults(featureName, assets, logger)
  const userConfig = features[featureName]

  logger?.debug('resolveFeatureConfig: loaded configs', {
    featureName,
    hasExternalDefaults: !!externalDefaults,
    hasUserConfig: !!userConfig,
    externalSettings: externalDefaults?.settings,
    userSettings: userConfig?.settings,
  })

  if (!externalDefaults && !userConfig) {
    logger?.debug('resolveFeatureConfig: feature unknown to defaults and user config', { featureName })
    return null
  }

  if (!externalDefaults) {
    logger?.debug('resolveFeatureConfig: user config only', { featureName, settings: userConfig.settings })
    return userConfig
  }

  if (!userConfig) {
    logger?.debug('resolveFeatureConfig: external defaults only', {
      featureName,
      settings: externalDefaults.settings,
    })
    return externalDefaults
  }

  const mergedSettings = deepMerge(externalDefaults.settings, userConfig.settings)

  logger?.debug('resolveFeatureConfig: merged config', { featureName, mergedSettings })

  return {
    // User enabled takes precedence if explicitly set
    enabled: userConfig.enabled,
    settings: mergedSettings,
  }
}

/**
 * Resolve the whole features domain: every feature known to the bundled
 * defaults or to the user's config, each with defaults and user config merged.
 *
 * Note this is NOT what `loadConfig().features` returns. That is the raw
 * cascade of the `features` domain files, which is empty for a feature the user
 * has never overridden even though the feature is fully configured by its
 * bundled defaults.
 */
export function resolveFeaturesConfig(
  features: FeaturesConfig,
  assets?: AssetResolver,
  logger?: Logger
): FeaturesConfig {
  const names = [...new Set([...Object.keys(features), ...listBundledFeatureNames(assets)])].sort()

  const resolved: Record<string, FeatureConfig> = {}
  for (const name of names) {
    const featureConfig = resolveFeatureConfig(name, features, assets, logger)
    // Unreachable for these names — each came from one of the two sides
    // resolveFeatureConfig consults — but keeps the null contract honoured.
    if (featureConfig) {
      resolved[name] = featureConfig
    }
  }

  return resolved
}

export function createConfigService(options: ConfigServiceOptions): ConfigService {
  const homeDir = options.homeDir ?? homedir()
  const projectRoot = options.projectRoot
  const assets = options.assets
  const logger = options.logger

  // Collect sources for debugging
  const sources: string[] = []

  // Load env files
  loadEnvFiles(homeDir, projectRoot)

  // Check for env config
  const envConfig = envToConfig(process.env)
  if (Object.keys(envConfig).length > 0) {
    sources.push('environment')
  }

  // Check for domain files
  const userSidekick = join(homeDir, '.sidekick')
  const projectSidekick = projectRoot ? join(projectRoot, '.sidekick') : null

  for (const domain of Object.keys(DOMAIN_FILES) as ConfigDomain[]) {
    const filename = DOMAIN_FILES[domain]
    const userDomainPath = join(userSidekick, filename)
    if (existsSync(userDomainPath)) {
      sources.push(userDomainPath)
    }

    if (projectSidekick) {
      const projectDomainPath = join(projectSidekick, filename)
      if (existsSync(projectDomainPath)) {
        sources.push(projectDomainPath)
      }

      const projectLocalPath = join(projectSidekick, `${filename.replace('.yaml', '.local.yaml')}`)
      if (existsSync(projectLocalPath)) {
        sources.push(projectLocalPath)
      }
    }
  }

  const config = loadConfig(options)

  return {
    get core(): CoreConfig {
      return config.core
    },
    get llm(): LlmConfig {
      return config.llm
    },
    get transcript(): TranscriptConfig {
      return config.transcript
    },
    get features(): FeaturesConfig {
      return config.features
    },
    getAll(): SidekickConfig {
      return config
    },
    getFeature<T = Record<string, unknown>>(name: string): FeatureConfig & { settings: T } {
      // An unknown feature still gets a usable config here: callers index into
      // `.settings` unconditionally and treat a feature as enabled by default.
      const resolved = resolveFeatureConfig(name, config.features, assets, logger) ?? { enabled: true, settings: {} }
      return resolved as FeatureConfig & { settings: T }
    },
    sources,
  }
}
