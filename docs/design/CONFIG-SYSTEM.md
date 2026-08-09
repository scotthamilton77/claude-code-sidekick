# Configuration System Low-Level Design

## 1. Overview

The Configuration System loads, validates, and merges configuration from multiple sources (files, environment variables, defaults) to provide type-safe configuration objects to the Sidekick runtime. It uses domain-based configuration files for logical separation of concerns.

## 2. Core Principles

- **Strict Validation**: All configuration validated against Zod schemas at runtime. Invalid config prevents startup with clear error messages.
- **YAML Standard**: Domain-specific configuration files use YAML for human-readable, comment-friendly configuration.
- **Deterministic Cascade**: Configuration resolved in a specific order; higher-specificity layers override lower ones.
- **Domain Separation**: Configuration split by functional domain (LLM, features, logging, etc.).
- **Immutability**: Once loaded, configuration objects are frozen. (Hot-reloaded configs do atomic replacement; consumers of config objects must cache neither values nor references.)

## 3. Configuration Domains

Configuration is organized into logical domains, each with its own file and schema:

| Domain       | Filename          | Purpose                                   |
| ------------ | ----------------- | ----------------------------------------- |
| `core`       | `core.yaml`       | Paths, logging, general settings          |
| `llm`        | `llm.yaml`        | LLM provider settings, model selection    |
| `transcript` | `transcript.yaml` | Transcript processing, metrics            |
| `features`   | `features.yaml`   | Feature flags and feature-specific config |

**Note**: Feature-specific configuration schemas (e.g., reminders thresholds, templates) are defined in their respective feature LLDs (see `docs/design/FEATURE-REMINDERS.md` Section 8).

### 3.1 Domain File Resolution

Each domain file is resolved independently through the cascade (Section 4). The final configuration is the union of all domain configs after merge.

## 4. Configuration Cascade

Configuration is resolved in this order (lowest to highest priority):

1. **External YAML Defaults**: Bundled defaults from `assets/sidekick/defaults/*.yaml`.
2. **Internal Defaults**: Hardcoded defaults in `sidekick-core` (Zod schema defaults).
3. **Environment Variables**: `SIDEKICK_*` values plus `.env` files: `~/.sidekick/.env` → `.sidekick/.env` → `.sidekick/.env.local`.
4. **User Domain Config**: `~/.sidekick/{domain}.yaml`.
5. **Project Domain Config**: `.sidekick/{domain}.yaml` (committed to repo).
6. **Project-Local Overrides**: `.sidekick/{domain}.local.yaml` (untracked, highest priority).

### 4.1 Merge Strategy

- **Objects**: Deep merged.
- **Arrays**: Replaced (higher priority replaces lower priority).
- **Primitives**: Replaced.

### 4.2 Config vs. State Locations

Sidekick uses two distinct per-project directories with opposite lifecycles:

| Location | Holds | Lifecycle |
| --- | --- | --- |
| `<projectRoot>/.sidekick/` | **Committable config** — `core.yaml`, `llm.yaml`, `transcript.yaml`, `features.yaml`, `assets/`, plus gitignored secrets/overrides/self (`.env`, `.env.local`, `*.local.yaml`, `assets.local/`, `/.gitignore`) | Versioned with the repo; shareable with teammates |
| `~/.sidekick/projects/<encoded-id>/` | **Per-project runtime state** — `sessions/`, `state/`, `logs/`, daemon `sidekickd.pid` / `sidekickd.token` / `sidekickd.lock`, `daemon-health.json`, `setup-status.json`, session `state-history.jsonl` | Per-machine, ephemeral; regenerates on demand; never committed |

`<encoded-id>` is the absolute project root path encoded with the same encoder Claude Code uses for `~/.claude/projects/` (`/Users/x/y` → `-Users-x-y`). This is the existing project-registry directory: `registry.json` coexists with the runtime-state subdirectories under the same per-project dir.

The managed `.sidekick/.gitignore` section is **config-only**: it ignores `.env`, `.env.local`, `*.local.yaml`, `assets.local/`, and itself (`/.gitignore`). (Runtime state lives outside the project tree, so it needs no gitignore entries.)

**No-project / user scope**: when there is no project context, runtime state resolves to `~/.sidekick/` directly (the user root), preserving the dual-scope contract.

The Unix domain socket is **not** under either directory — it stays hashed under `tmp/`/XDG to respect the 108-byte socket-path limit (see `docs/design/DAEMON.md §3.1`).

## 5. Data Structures

### 5.1 Core Config Schema

```typescript
import { z } from "zod/v4";

const LogLevelSchema = z.enum(['trace', 'debug', 'info', 'warn', 'error', 'fatal'])

export const CoreConfigSchema = z.object({
  logging: z.object({
    level: z.enum(["debug", "info", "warn", "error"]),
    format: z.enum(["pretty", "json"]),
    consoleEnabled: z.boolean(),
    /** Per-component log level overrides (e.g., 'reminders', 'statusline') */
    components: z.record(z.string(), LogLevelSchema).optional(),
  }).strict(),
  // Both `paths` fields are INERT: accepted by the schema (and settable via
  // SIDEKICK_STATE_PATH / SIDEKICK_ASSETS_PATH) but read by nothing. State location
  // is derived from the state root (§6); asset location is derived by
  // getDefaultAssetsDir() + the cascade layers (§7).
  paths: z.object({
    state: z.string(),    // Inert — do not use
    assets: z.string().optional(),  // Inert — do not use
  }).strict(),
  daemon: z.object({
    idleTimeoutMs: z.number().min(0),
    shutdownTimeoutMs: z.number().min(0),
    projects: z.object({
      retentionDays: z.number().min(1),      // default 30
    }).strict(),
    cleanup: z.object({
      sessionMaxAgeDays: z.number().min(1),  // default 7
      logMaxAgeDays: z.number().min(1),      // default 30
      intervalHours: z.number().min(1),      // default 4
    }).strict(),
  }).strict(),
  ipc: z.object({
    connectTimeoutMs: z.number().min(0),
    requestTimeoutMs: z.number().min(0),
    maxRetries: z.number().min(0),
    retryDelayMs: z.number().min(0),
  }).strict(),
  development: z.object({
    enabled: z.boolean(),
  }).strict(),
}).strict();

export type CoreConfig = z.infer<typeof CoreConfigSchema>;
```

**Note**: Defaults for all fields come from `assets/sidekick/defaults/core.defaults.yaml`. See `docs/design/CLI.md §7` and `docs/design/DAEMON.md §2` for lifecycle details.

### 5.2 LLM Config Schema

The LLM configuration uses a **profile-based system** (see `docs/design/LLM_PROFILES.md`):

```typescript
const LlmProviderSchema = z.enum(['claude-cli', 'openai', 'openrouter', 'custom', 'emulator'])

const LlmProfileSchema = z.object({
  provider: LlmProviderSchema,
  model: z.string(),
  temperature: z.number().min(0).max(2),
  maxTokens: z.number().positive(),
  timeout: z.number().min(1).max(300),
  timeoutMaxRetries: z.number().min(0).max(10),
  // OpenRouter-specific provider routing
  providerAllowlist: z.array(z.string()).optional(),
  providerBlocklist: z.array(z.string()).optional(),
})

export const LlmConfigSchema = z.object({
  defaultProfile: z.string(),
  profiles: z.record(z.string(), LlmProfileSchema),
  defaultFallbackProfileId: z.string().optional(),
  fallbackProfiles: z.record(z.string(), LlmProfileSchema).optional(),
  global: z.object({
    debugDumpEnabled: z.boolean(),
    emulatedProvider: z.enum(['claude-cli', 'openai', 'openrouter']).optional(),
  }).strict().optional(),
}).strict().superRefine((data, ctx) => {
  // Validate defaultProfile references an existing profile
  if (!data.profiles[data.defaultProfile]) {
    ctx.addIssue({
      code: 'custom',
      message: `defaultProfile "${data.defaultProfile}" not found in profiles`,
      path: ['defaultProfile'],
    })
  }
});

export type LlmConfig = z.infer<typeof LlmConfigSchema>;
```

**Note**: Features reference LLM profiles by name (e.g., `fast-lite`, `creative`). Profiles are self-contained configurations with provider, model, temperature, maxTokens, timeout, and retries. See `docs/design/LLM_PROFILES.md` for details. Defaults come from `assets/sidekick/defaults/llm.defaults.yaml`.

### 5.3 Transcript Config Schema

```typescript
export const TranscriptConfigSchema = z.object({
  // File watching settings
  watchDebounceMs: z.number().min(0).default(100),  // Debounce for file change events

  // Metrics persistence
  metricsPersistIntervalMs: z.number().default(5000),  // How often to persist metrics
});

export type TranscriptConfig = z.infer<typeof TranscriptConfigSchema>;
```

**Note**: Token metrics are extracted from native transcript metadata (the `usage` object in Claude Code responses). This is always enabled and not configurable. See **docs/design/TRANSCRIPT-PROCESSING.md §3.4** for extraction details.

See **docs/design/TRANSCRIPT-PROCESSING.md** for TranscriptService specification.

### 5.4 Features Config Schema

```typescript
export const FeatureConfigSchema = z.object({
  enabled: z.boolean().default(true),
  settings: z.record(z.string(), z.unknown()).default({}),
});

export const FeaturesConfigSchema = z.record(z.string(), FeatureConfigSchema);

export type FeatureConfig = z.infer<typeof FeatureConfigSchema>;
export type FeaturesConfig = z.infer<typeof FeaturesConfigSchema>;
```

**Note**: Each feature uses the standardized `{ enabled, settings }` structure:
- `enabled`: Boolean flag to enable/disable the feature
- `settings`: Feature-specific configuration (opaque to the config system)

Features define their own `settings` schema in their feature LLD. The config system treats `settings` as opaque `Record<string, unknown>` and passes it to the feature for validation. Use `configService.getFeature<T>(name)` for type-safe access to feature settings.

**Feature names are identifiers, not paths.** A name is interpolated into the relative asset path `defaults/features/<name>.defaults.yaml`, so only `/^[A-Za-z0-9][A-Za-z0-9_-]*$/` is accepted (`isValidFeatureName`). The record key itself stays an unconstrained `z.string()` — a name outside the pattern parses, appears in `config list`, and resolves against the user's own config; it simply cannot address a bundled defaults file. This matters because both sources of a feature name are untrusted: keys read from the committable `features.yaml`, and the leading segment of a `config get features.<name>` dot-path. Independently, the asset cascade refuses to resolve any relative path that leaves the layer it was joined to, so no caller can turn runtime data into a read of an arbitrary file.

### 5.5 Unified Config Type

```typescript
export interface SidekickConfig {
  core: CoreConfig;
  llm: LlmConfig;
  transcript: TranscriptConfig;
  features: FeaturesConfig;
}
```

## 6. Derived Paths

Runtime-state paths are derived from the per-project **state root**
(`~/.sidekick/projects/<encoded-id>/`; see §4.2), not directly configurable. `StateService`/`PathResolver`
own this derivation; the `core.paths.state` config field is not joined under the project root.

| Path                                                | Derivation                          | Purpose               |
| --------------------------------------------------- | ----------------------------------- | --------------------- |
| `<stateRoot>/sessions/{session_id}/`                | Under the project state root        | Session state root    |
| `<stateRoot>/sessions/{session_id}/stage/`          | Hardcoded subfolder                 | Reminder staging area |
| `<stateRoot>/sessions/{session_id}/stage/{hook_name}/` | Per docs/design/flow.md Section 2.2 | Hook-specific staging |

**Example**: For project `/Users/scott/proj` (state root `~/.sidekick/projects/-Users-scott-proj/`)
and session ID `abc123`:
- Session root: `~/.sidekick/projects/-Users-scott-proj/sessions/abc123/`
- Staging root: `~/.sidekick/projects/-Users-scott-proj/sessions/abc123/stage/`
- UserPromptSubmit staging: `~/.sidekick/projects/-Users-scott-proj/sessions/abc123/stage/UserPromptSubmit/`

## 7. Asset Resolution

Assets (prompts, schemas, templates) follow a separate **6-layer** cascade for file discovery, built by
`buildCascadeLayers` in `packages/sidekick-core/src/assets.ts` (listed lowest → highest priority):

1. **Bundled Defaults**: `assets/sidekick/` from the installed package.
2. **User Installed**: `~/.claude/hooks/sidekick/assets/` (written by the plugin installer).
3. **User Persistent**: `~/.sidekick/assets/` (survives reinstall).
4. **Project Installed**: `.claude/hooks/sidekick/assets/` (written by the plugin installer / dev-mode).
5. **Project Persistent**: `.sidekick/assets/` (committed with project).
6. **Project-Local Overrides**: `.sidekick/assets.local/` (untracked, highest priority).

Layers 4–6 are only present when a project root is known; in user scope the cascade is layers 1–3.

The `AssetResolver` finds the first matching file traversing from highest to lowest priority. Features reference assets by relative path (e.g., `prompts/are-you-stuck.md`). See `docs/design/FEATURE-REMINDERS.md` §8.1 for the same cascade applied to reminder YAML.

## 8. Component Architecture

### 8.1 `ConfigService`

Main entry point for loading and accessing configuration.

```typescript
class ConfigService {
  private config: SidekickConfig;

  constructor(private options: ConfigOptions) {}

  public async load(): Promise<void> {
    // For each domain:
    // 1. Load external YAML defaults (from assets)
    // 2. Load internal defaults (Zod schema defaults)
    // 3. Apply environment variables
    // 4. Load and merge user domain config ({domain}.yaml)
    // 5. Load and merge project domain config ({domain}.yaml)
    // 6. Load and merge project-local config ({domain}.local.yaml)
    // 7. Validate against schema
    // 8. Freeze
  }

  public get core(): CoreConfig { return this.config.core; }
  public get llm(): LlmConfig { return this.config.llm; }
  public get transcript(): TranscriptConfig { return this.config.transcript; }
  public get features(): FeaturesConfig { return this.config.features; }

  public getFeature<T>(name: string): FeatureConfig & { settings: T } {
    return this.config.features[name] as FeatureConfig & { settings: T };
  }

  /** Derived path helpers - see Section 6 */
  public get paths(): DerivedPaths { return this.derivedPaths; }

  /** Config sources loaded (for debugging) */
  public get sources(): string[] { return this.loadedSources; }
}
```

**Feature Access Pattern**: Use `getFeature<T>()` for type-safe access to feature configuration:

```typescript
// Define feature settings type
interface RemindersSettings {
  turn_cadence: number;
  tool_cadence: number;
  pause_and_reflect_threshold: number;
}

// Access feature config with type safety
const reminders = configService.getFeature<RemindersSettings>('reminders');
if (reminders.enabled) {
  const threshold = reminders.settings.pause_and_reflect_threshold;
  // ...
}
```

### 8.2 `AssetResolver`

Resolves asset paths through the cascade.

```typescript
class AssetResolver {
  constructor(private config: CoreConfig) {}

  public async resolve(assetPath: string): Promise<string> {
    // Check locations in reverse priority order (highest first)
    // Return absolute path of first match
    // Throw if not found in any location
  }
}
```

## 9. Example Configuration Files

### 9.1 `.sidekick/core.yaml` (Project Core)

```yaml
# Core Sidekick configuration
logging:
  level: info
  format: pretty

paths:
  state: .sidekick          # inert: read by nothing (see §6)

# Daemon settings (optional - defaults shown)
daemon:
  idleTimeoutMs: 300000     # 5 minutes
  shutdownTimeoutMs: 30000  # 30 seconds
```

### 9.2 `.sidekick/llm.yaml` (Project LLM)

```yaml
# LLM provider configuration (profile-based)
# API keys should be in .env files, not here
defaultProfile: fast-lite

profiles:
  fast-lite:
    provider: openrouter
    model: google/gemini-2.5-flash-lite
    temperature: 0
    maxTokens: 1000
    timeout: 15
    timeoutMaxRetries: 2

defaultFallbackProfileId: cheap-fallback

fallbackProfiles:
  cheap-fallback:
    provider: openrouter
    model: google/gemini-2.5-flash-lite
    temperature: 0
    maxTokens: 1000
    timeout: 30
    timeoutMaxRetries: 3

global:
  debugDumpEnabled: false
```

### 9.3 `.sidekick/features.yaml` (Project Features)

```yaml
# Feature flags and settings
reminders:
  enabled: true
  settings:
    turn_cadence: 4
    tool_cadence: 50
    stuck_threshold: 20

session_summary:
  enabled: true
  settings:
    snarky_mode: true
```

## 10. Configuration Logging

The configuration system provides diagnostic logging to help troubleshoot configuration issues.

### 10.1 Load-Time Logging

When configuration is loaded via `createConfigService()`, sources are collected into a `sources` array for debugging but no info-level log messages are emitted. The loaded sources are available via `configService.sources` for diagnostic inspection.

| Level | Condition | Message |
|-------|-----------|---------|
| `debug` | Feature defaults loaded | `resolveFeatureConfig: loaded configs` with feature name and settings |
| `error` | Validation fails | `Configuration validation failed` with Zod issues |
| `error` | Profile reference invalid | `Profile reference validation failed` with error message |

### 10.2 Hot-Reload Logging

When configuration files change and the daemon reloads config, the following is logged:

| Level | Condition | Message |
|-------|-----------|---------|
| `info` | File change detected | `Configuration change detected` with filename and event type |
| `info` | Values changed | `Configuration values changed` with array of `{ path, old, new }` diffs |
| `info` | Reload complete | `Configuration reloaded successfully` |
| `error` | Reload failed | `Failed to reload configuration` with error message |

**Example:**
```
info: Configuration change detected { file: "features.yaml", eventType: "change" }
info: Configuration values changed { changes: [{ path: "features.reminders.settings.pause_and_reflect_threshold", old: 15, new: 4 }] }
info: Configuration reloaded successfully
```

### 10.3 Enabling Config Logging

To see config logging, pass a logger to `createConfigService()`:

```typescript
const configService = createConfigService({
  projectRoot: process.cwd(),
  logger: myLogger,  // Optional - enables load-time logging
});
```

Hot-reload logging uses the daemon's logger automatically.

## 11. Internal Implementation Details

The following are internal implementation concerns, not exposed via configuration:

- **Handler execution priorities**: Hardcoded in handler registration (see docs/design/flow.md Section 2.3).
- **Staging directory structure**: Fixed at `<stateRoot>/sessions/{session_id}/stage/{hook_name}/` (see §6).
- **Event schema**: Defined in code, not configurable (see docs/design/flow.md Section 3.2).

## 11.1 State deliberately kept out of the cascade: the hidden-project list

Not every user-scope YAML file Sidekick reads is configuration. The list of
projects where Sidekick is disabled lives in
**`~/.sidekick/hidden-projects.yaml`**, a file of its own with a single
top-level `hidden:` key, parsed directly by
`packages/sidekick-core/src/hidden-projects.ts`. It is not a domain (§3), it is
not merged (§4), it has no Zod schema here, and there is deliberately **no
top-level `core.projects` key in `CoreConfigSchema`**.

Two properties make cascade membership the wrong home for it, and both are
worth generalising to any future key of the same shape.

**1. Blast radius under a strict schema.** `CoreConfigSchema` is `.strict()` and
`loadConfig()` throws on a validation failure (§9). Any user-editable list
carried inside `~/.sidekick/core.yaml` therefore sits in the bootstrap path of
every command in every project on the machine: a single mistyped line —
`hidden: /not/a/list` — fails Zod and takes `sidekick hook` down everywhere.
It also fails *upstream* of the owning module, so that module's own fail-safes
can never be reached. A file parsed outside `loadConfig()` cannot participate in
config validation, so it cannot take config validation down with it.

The corollary is a trap worth naming: because the schema is `.strict()`,
re-introducing a `core.projects:` block anywhere — including in
`assets/sidekick/defaults/core.defaults.yaml` — makes it an **unrecognized key**
that throws at bootstrap, machine-wide. `core.defaults.yaml` carries a comment
at that spot saying so. (`core.daemon.projects.retentionDays` is unrelated: it
configures daemon registry pruning and is a normal cascade key.)

**2. Trust direction.** Hiding is a statement the *user* makes *about* a
project. Cascade resolution would let a project ship a `.sidekick/core.yaml`
that removes itself from the list and thereby un-hide itself — the thing being
suppressed getting a vote on its own suppression. A file read only from user
scope, with no project-scope equivalent and no `configGet` involved, cannot be
overridden by its subject.

**Test for a future key:** if a malformed value would be *user-authored* and its
failure would be *machine-wide*, or if the entity the key describes must not be
able to override it, keep it out of the cascade rather than relying on schema
declaration plus out-of-band reads. Declaring a key in a strict schema purely so
that reading it elsewhere does not break validation couples the two anyway — the
crash simply moves to validation time.

See `docs/design/HIDDEN-PROJECTS.md` §2.

## 12. Decisions

- **Domain-based files**: Configuration split by functional domain for clarity and independent override.
- **Local overrides**: `.local.yaml` files provide untracked per-developer overrides without editing shared YAML files.
- **Feature-specific schemas in feature LLDs**: Feature settings schemas live in their respective feature docs, not here.
- **Derived vs. configurable paths**: Session/staging paths derived from the per-project state root (§6); internal structure is not configurable.
- **Daemon in core domain**: Daemon settings (`idleTimeoutMs`, `shutdownTimeoutMs`) live in CoreConfig as they are operational/runtime concerns alongside logging and paths.
- **Hot reloading**: ConfigService watches domain files for changes. On file change, the entire config is reloaded and atomically replaced. Consumers must not cache config values or references—always access via `configService.{domain}` accessors. File watching uses chokidar with debouncing to avoid thrashing on rapid edits.
