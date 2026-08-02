/**
 * Config Writer Module
 *
 * Provides programmatic read/write access to config values via dot-path notation.
 * Supports both cascade-resolved reads (full merge) and scope-specific reads
 * (user, project, local), and comment-preserving YAML writes with validation.
 *
 * @see docs/design/CONFIG-SYSTEM.md
 */

import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import YAML from 'yaml'
import type { AssetResolver } from './assets'
import { toErrorMessage } from './error-utils.js'
import type { Logger } from '@sidekick/types'
import {
  coerceValue,
  type ConfigDomain,
  DOMAIN_FILES,
  envToConfig,
  EXTERNAL_DEFAULTS_FILES,
  featureDefaultsAssetPath,
  type FeaturesConfig,
  listBundledFeatureNames,
  loadConfig,
  resolveFeatureConfig,
  resolveFeaturesConfig,
  tryReadYaml,
} from './config'

// =============================================================================
// Types
// =============================================================================

export type ConfigScope = 'user' | 'project' | 'local'

/**
 * A layer of the config cascade, as reported to a user asking where a value
 * came from.
 *
 * `default` covers everything shipped with Sidekick — the bundled domain
 * defaults and the per-feature defaults files — i.e. exactly the values that
 * `config set` would be overriding and `config unset` would fall back to. The
 * other four are layers the user wrote: `env` is a `SIDEKICK_*` variable or a
 * `.env` file, and the remaining three are the writable scopes `config set`
 * targets.
 */
export type ConfigValueSource = 'default' | 'env' | ConfigScope

/** Cascade layers a user can write, lowest → highest priority. */
const WRITABLE_SCOPES: readonly ConfigScope[] = ['user', 'project', 'local']

export interface ConfigGetOptions {
  scope?: ConfigScope
  projectRoot?: string
  homeDir?: string
  assets?: AssetResolver
  logger?: Logger
}

export interface ConfigGetResult {
  value: unknown
  domain: ConfigDomain
  path: string[]
  /**
   * The winning layer: the highest-priority one that defines this path. For a
   * leaf this is where the returned value came from; for an object it is the
   * highest-priority layer that put anything inside it.
   */
  source: ConfigValueSource
  /**
   * Every layer defining this path or something inside it, lowest → highest
   * priority. For an object this is what keeps `source` from overclaiming:
   * `['default', 'project']` says the object is partly bundled defaults and
   * partly the user's, which a single label cannot.
   */
  sources: ConfigValueSource[]
}

export interface ConfigSetOptions {
  scope?: ConfigScope
  projectRoot?: string
  homeDir?: string
  assets?: AssetResolver
  logger?: Logger
}

export interface ConfigSetResult {
  domain: ConfigDomain
  path: string[]
  value: unknown
  filePath: string
}

export interface ConfigUnsetOptions {
  scope?: ConfigScope
  projectRoot?: string
  homeDir?: string
}

export interface ConfigUnsetResult {
  domain: ConfigDomain
  path: string[]
  filePath: string
  existed: boolean
}

export interface ConfigListOptions {
  scope?: ConfigScope
  projectRoot?: string
  homeDir?: string
}

export interface ConfigListResult {
  scope: ConfigScope
  entries: Array<{ path: string; value: unknown }>
}

export interface ParsedDotPath {
  domain: ConfigDomain
  keyPath: string[]
}

// =============================================================================
// Valid domains for path validation
// =============================================================================

const VALID_DOMAINS = new Set<string>(['core', 'llm', 'transcript', 'features'])
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

// =============================================================================
// parseDotPath
// =============================================================================

/**
 * Parse a dot-path string into domain and key path components.
 *
 * Examples:
 *   'core.logging.level'   -> { domain: 'core', keyPath: ['logging', 'level'] }
 *   'llm.defaultProfile'   -> { domain: 'llm', keyPath: ['defaultProfile'] }
 *   'core'                 -> { domain: 'core', keyPath: [] }
 *
 * @throws Error if the domain segment is not one of: core, llm, transcript, features
 */
export function parseDotPath(dotPath: string): ParsedDotPath {
  if (!dotPath || dotPath.trim() === '') {
    throw new Error('Config path must not be empty')
  }

  const segments = dotPath.split('.')
  const domainCandidate = segments[0]

  if (!VALID_DOMAINS.has(domainCandidate)) {
    throw new Error(`Unknown domain "${domainCandidate}". Valid domains: ${[...VALID_DOMAINS].join(', ')}`)
  }

  const keyPath = segments.slice(1)
  for (const key of keyPath) {
    if (FORBIDDEN_KEYS.has(key)) {
      throw new Error(`Invalid key segment "${key}" in config path`)
    }
  }

  return {
    domain: domainCandidate as ConfigDomain,
    keyPath,
  }
}

// =============================================================================
// getNestedValue
// =============================================================================

/**
 * Navigate a nested object using a key path array.
 * Returns undefined if any intermediate key is missing or not an object.
 */
export function getNestedValue(obj: unknown, keyPath: string[]): unknown {
  if (keyPath.length === 0) {
    return obj
  }

  let current: unknown = obj
  for (const key of keyPath) {
    if (current === null || current === undefined || typeof current !== 'object') {
      return undefined
    }
    current = (current as Record<string, unknown>)[key]
  }

  return current
}

// =============================================================================
// getScopeFilePath
// =============================================================================

/**
 * Get the file path for a domain+scope combination.
 *
 * Scope file locations:
 *   user    -> ~/.sidekick/{domain-file}
 *   project -> {projectRoot}/.sidekick/{domain-file}
 *   local   -> {projectRoot}/.sidekick/{domain-file.replace('.yaml', '.local.yaml')}
 */
export function getScopeFilePath(
  domain: ConfigDomain,
  scope: ConfigScope,
  projectRoot: string | undefined,
  homeDir: string
): string | null {
  const filename = DOMAIN_FILES[domain]

  switch (scope) {
    case 'user':
      return join(homeDir, '.sidekick', filename)
    case 'project':
      if (!projectRoot) return null
      return join(projectRoot, '.sidekick', filename)
    case 'local':
      if (!projectRoot) return null
      return join(projectRoot, '.sidekick', filename.replace('.yaml', '.local.yaml'))
  }
}

// =============================================================================
// configGet
// =============================================================================

/**
 * Read a config value by dot-path.
 *
 * Without `scope` option: returns the cascade-resolved value — what Sidekick
 * itself would act on, including values that come only from bundled defaults.
 * With `scope` option: returns only the value written in that specific scope
 * file.
 *
 * Returns undefined only when the path genuinely resolves to nothing, which is
 * a different answer from "you have not set this". `source` and `sources` on
 * the result carry that distinction: a defaulted value is reported with
 * `source: 'default'`, a user-set one with the scope that set it.
 */
export function configGet(dotPath: string, options: ConfigGetOptions = {}): ConfigGetResult | undefined {
  const { domain, keyPath } = parseDotPath(dotPath)
  const home = options.homeDir ?? homedir()

  if (options.scope) {
    // Scope-specific read: read only the raw YAML from that scope file
    const filePath = getScopeFilePath(domain, options.scope, options.projectRoot, home)
    if (!filePath) {
      return undefined
    }

    const raw = tryReadYaml(filePath)
    if (!raw || Object.keys(raw).length === 0) {
      return undefined
    }

    const value = getNestedValue(raw, keyPath)
    if (value === undefined) {
      return undefined
    }

    return { value, domain, path: keyPath, source: options.scope, sources: [options.scope] }
  }

  // Cascade-resolved read: load full config and extract
  const config = loadConfig({
    projectRoot: options.projectRoot,
    homeDir: home,
    assets: options.assets,
    logger: options.logger,
  })

  // The features domain needs a second resolution step: loadConfig merges only
  // the four domain files, and per-feature defaults are not in any of them.
  const value =
    domain === 'features'
      ? resolveFeaturesValue(config.features, keyPath, options.assets, options.logger)
      : getNestedValue(config[domain], keyPath)

  if (value === undefined) {
    return undefined
  }

  const sources = attributeSources(domain, keyPath, options.projectRoot, home, options.assets)

  return { value, domain, path: keyPath, source: sources[sources.length - 1], sources }
}

/**
 * Extract a value from the features domain with per-feature defaults applied.
 *
 * Only the named feature is resolved for a feature-scoped path, so the common
 * read costs one extra YAML lookup rather than a scan of every bundled feature.
 */
function resolveFeaturesValue(
  features: FeaturesConfig,
  keyPath: string[],
  assets?: AssetResolver,
  logger?: Logger
): unknown {
  if (keyPath.length === 0) {
    return resolveFeaturesConfig(features, assets, logger)
  }

  const [featureName, ...rest] = keyPath
  const featureConfig = resolveFeatureConfig(featureName, features, assets, logger)
  if (!featureConfig) {
    return undefined
  }

  return getNestedValue(featureConfig, rest)
}

/**
 * Determine which cascade layers define a path, lowest → highest priority.
 *
 * Each layer is asked about the exact path rather than about its parent: a
 * scope file that sets `features.statusline.enabled` does not thereby own
 * `features.statusline.settings.format`, and reporting otherwise would tell a
 * user to unset a key they never set.
 *
 * Never returns an empty array. A value present in the resolved config but in
 * no source file at all came from a Zod schema default, which is still
 * something Sidekick ships rather than something the user chose — `default`.
 */
function attributeSources(
  domain: ConfigDomain,
  keyPath: string[],
  projectRoot: string | undefined,
  homeDir: string,
  assets?: AssetResolver
): ConfigValueSource[] {
  const sources: ConfigValueSource[] = []

  if (definedInBundledDefaults(domain, keyPath, assets)) {
    sources.push('default')
  }

  // loadConfig has already applied the .env files to process.env by this point.
  const domainEnv = envToConfig(process.env)[domain]
  if (domainEnv && getNestedValue(domainEnv, keyPath) !== undefined) {
    sources.push('env')
  }

  for (const scope of WRITABLE_SCOPES) {
    const filePath = getScopeFilePath(domain, scope, projectRoot, homeDir)
    if (!filePath) continue

    const raw = tryReadYaml(filePath)
    if (!raw || Object.keys(raw).length === 0) continue

    if (getNestedValue(raw, keyPath) !== undefined) {
      sources.push(scope)
    }
  }

  return sources.length > 0 ? sources : ['default']
}

/** Whether Sidekick's own bundled YAML defines this path. */
function definedInBundledDefaults(domain: ConfigDomain, keyPath: string[], assets?: AssetResolver): boolean {
  if (!assets) {
    return false
  }

  if (domain === 'features') {
    // The features domain file carries no feature entries by design; every
    // bundled feature value lives in its own defaults file.
    if (keyPath.length === 0) {
      return listBundledFeatureNames(assets).length > 0
    }
    const assetPath = featureDefaultsAssetPath(keyPath[0])
    if (assetPath === null) {
      return false
    }
    const raw = assets.resolveYaml<Record<string, unknown>>(assetPath)
    return raw ? getNestedValue(raw, keyPath.slice(1)) !== undefined : false
  }

  const raw = assets.resolveYaml<Record<string, unknown>>(EXTERNAL_DEFAULTS_FILES[domain])
  return raw ? getNestedValue(raw, keyPath) !== undefined : false
}

// =============================================================================
// configSet
// =============================================================================

/**
 * Set a config value by dot-path, writing to the appropriate scope file.
 *
 * Uses the `yaml` package's Document API to preserve YAML comments when
 * modifying existing files. When creating a new file, seeds from bundled
 * defaults (if available) to include helpful comments.
 *
 * Validates the change against the full cascade config via `loadConfig()`.
 * If validation fails, the original file is restored and an error is thrown.
 *
 * @throws Error if the dot-path points to an entire domain (empty keyPath)
 * @throws Error if the scope file path cannot be resolved (e.g., no projectRoot for project scope)
 * @throws Error if the new value fails cascade validation
 */
export function configSet(dotPath: string, rawValue: string, options: ConfigSetOptions = {}): ConfigSetResult {
  const { domain, keyPath } = parseDotPath(dotPath)

  if (keyPath.length === 0) {
    throw new Error('Cannot set an entire domain. Specify a key path (e.g., "core.logging.level")')
  }

  const home = options.homeDir ?? homedir()
  const scope = options.scope ?? 'project'
  const coercedValue = coerceValue(rawValue)

  // Default projectRoot to cwd for project/local scopes
  const projectRoot = options.projectRoot ?? (scope !== 'user' ? process.cwd() : undefined)

  // Resolve the target file path
  const filePath = getScopeFilePath(domain, scope, projectRoot, home)
  if (!filePath) {
    throw new Error(`Cannot resolve file path for domain "${domain}" at scope "${scope}". Is projectRoot set?`)
  }

  // Save original state for rollback on validation failure
  const fileExisted = existsSync(filePath)
  const originalContent = fileExisted ? readFileSync(filePath, 'utf8') : null

  // Build the YAML document (comment-preserving AST)
  let doc: YAML.Document
  if (fileExisted) {
    doc = YAML.parseDocument(originalContent!)
    throwOnYamlErrors(doc, `Failed to parse YAML at "${filePath}"`)
  } else {
    // Try to seed from bundled defaults
    doc = seedDocumentFromDefaults(domain, options.assets) ?? new YAML.Document({})
  }

  // Set the value in the document AST
  doc.setIn(keyPath, coercedValue)

  // Write the file
  const dir = dirname(filePath)
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true })
  }
  writeFileSync(filePath, doc.toString(), 'utf8')

  // Validate: load the full cascade with the change applied
  try {
    loadConfig({
      projectRoot,
      homeDir: home,
      assets: options.assets,
      logger: options.logger,
    })
  } catch (err) {
    // Rollback: restore original file or delete if it didn't exist
    if (fileExisted) {
      writeFileSync(filePath, originalContent!, 'utf8')
    } else {
      try {
        unlinkSync(filePath)
      } catch {
        // Best effort cleanup
      }
    }

    const message = toErrorMessage(err)
    throw new Error(`Configuration validation failed after setting "${dotPath}": ${message}`, { cause: err })
  }

  return {
    domain,
    path: keyPath,
    value: coercedValue,
    filePath,
  }
}

// =============================================================================
// configUnset
// =============================================================================

/**
 * Remove a config key from the specified scope file.
 *
 * Uses the `yaml` package's Document API to preserve YAML comments.
 * Returns `existed: false` if the file doesn't exist or the key wasn't present.
 * After unset, the cascade falls through to the next lower-priority scope.
 *
 * Note: Empty parent maps are intentionally not pruned after deletion.
 * They are harmless in the cascade (deep-merge treats `{}` as a no-op).
 *
 * @throws Error if the dot-path points to an entire domain (empty keyPath)
 * @throws Error if the scope file path cannot be resolved
 */
export function configUnset(dotPath: string, options: ConfigUnsetOptions = {}): ConfigUnsetResult {
  const { domain, keyPath } = parseDotPath(dotPath)

  if (keyPath.length === 0) {
    throw new Error('Cannot unset an entire domain. Specify a key path (e.g., "core.logging.level")')
  }

  const home = options.homeDir ?? homedir()
  const scope = options.scope ?? 'project'

  const filePath = getScopeFilePath(domain, scope, options.projectRoot, home)
  if (!filePath) {
    throw new Error(`Cannot resolve file path for domain "${domain}" at scope "${scope}". Is projectRoot set?`)
  }

  if (!existsSync(filePath)) {
    return { domain, path: keyPath, filePath, existed: false }
  }

  const content = readFileSync(filePath, 'utf8')
  const doc = YAML.parseDocument(content)
  throwOnYamlErrors(doc, `Failed to parse YAML at "${filePath}"`)

  const existed = doc.getIn(keyPath) !== undefined
  if (existed) {
    doc.deleteIn(keyPath)
    writeFileSync(filePath, doc.toString(), 'utf8')
  }

  return { domain, path: keyPath, filePath, existed }
}

// =============================================================================
// configList
// =============================================================================

/**
 * List all config overrides at a given scope, flattened into dot-path entries.
 *
 * Iterates over all valid domains, reads the scope file for each, and
 * flattens nested objects into `domain.key.subkey` format.
 */
export function configList(options: ConfigListOptions = {}): ConfigListResult {
  const home = options.homeDir ?? homedir()
  const scope = options.scope ?? 'project'
  const entries: Array<{ path: string; value: unknown }> = []

  for (const domain of VALID_DOMAINS) {
    const filePath = getScopeFilePath(domain as ConfigDomain, scope, options.projectRoot, home)
    if (!filePath) continue

    const raw = tryReadYaml(filePath)
    if (!raw || Object.keys(raw).length === 0) continue

    flattenObject(raw, domain, entries)
  }

  return { scope, entries }
}

// =============================================================================
// Internal Helpers
// =============================================================================

/**
 * Recursively flatten a nested object into dot-path entries.
 * Arrays and non-object values are treated as leaf entries.
 */
function flattenObject(
  obj: Record<string, unknown>,
  prefix: string,
  entries: Array<{ path: string; value: unknown }>
): void {
  for (const [key, value] of Object.entries(obj)) {
    const path = `${prefix}.${key}`
    if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
      flattenObject(value as Record<string, unknown>, path, entries)
    } else {
      entries.push({ path, value })
    }
  }
}

/**
 * Throw if a parsed YAML document contains errors.
 */
function throwOnYamlErrors(doc: YAML.Document, context: string): void {
  if (doc.errors.length > 0) {
    const messages = doc.errors.map((e) => e.message).join('; ')
    throw new Error(`${context}: ${messages}`)
  }
}

/**
 * Attempt to seed a YAML Document from bundled defaults.
 * Returns null if no defaults file is available.
 */
function seedDocumentFromDefaults(domain: ConfigDomain, assets?: AssetResolver): YAML.Document | null {
  if (!assets) return null

  const defaultsRelPath = EXTERNAL_DEFAULTS_FILES[domain]
  const defaultsAbsPath = assets.resolvePath(defaultsRelPath)
  if (!defaultsAbsPath || !existsSync(defaultsAbsPath)) return null

  const raw = readFileSync(defaultsAbsPath, 'utf8')
  const doc = YAML.parseDocument(raw)
  throwOnYamlErrors(doc, `Invalid bundled defaults YAML for domain "${domain}"`)
  return doc
}
