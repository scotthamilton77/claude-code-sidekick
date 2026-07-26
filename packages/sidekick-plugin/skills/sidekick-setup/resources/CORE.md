# Core Configuration Reference

**Default file:** `assets/sidekick/defaults/core.defaults.yaml`
**Override locations:** `~/.sidekick/core.yaml` or `.sidekick/core.yaml`

## Structure

```yaml
logging:
  level: <debug|info|warn|error>            # top-level accepts only these four
  format: <pretty|json>
  consoleEnabled: <boolean>
  rotation:
    maxSizeBytes: <number>      # Bytes per log file before rotation
    maxFiles: <number>          # Rotated files to retain
  components:                   # Per-component log level overrides (optional)
    <component>: <level>

paths:
  state: <string>               # INERT - read by nothing; see Paths table below
  assets: <string>              # Custom assets path (optional)

daemon:
  idleTimeoutMs: <number>       # Auto-shutdown after idle
  shutdownTimeoutMs: <number>   # Graceful shutdown timeout
  projects:
    retentionDays: <number>     # Auto-prune projects inactive for this many days
  cleanup:
    sessionMaxAgeDays: <number> # Prune session dirs older than this many days
    logMaxAgeDays: <number>     # Prune log files older than this many days
    intervalHours: <number>     # Cleanup cadence (also runs at startup)

ipc:
  connectTimeoutMs: <number>
  requestTimeoutMs: <number>
  maxRetries: <number>
  retryDelayMs: <number>

development:
  enabled: <boolean>            # Dev mode (changes behavior)
```

## Settings

### Logging

| Setting | Type | Default | Description |
|---------|------|---------|-------------|
| `logging.level` | string | `info` | Log verbosity. **Top-level accepts only `debug`, `info`, `warn`, `error`** (per `LoggingSchema.level`). For finer granularity (`trace`, `fatal`), set them on a specific component via `logging.components` |
| `logging.format` | string | `json` | Output format: `pretty` (human-readable) or `json` (structured) |
| `logging.consoleEnabled` | boolean | `false` | Also log to console in addition to file |
| `logging.rotation.maxSizeBytes` | number | 2097152 | Bytes per log file before rotation (default 2MB — sized for an ephemeral debug window, not long-term archive) |
| `logging.rotation.maxFiles` | number | 2 | Number of rotated files to retain (default cap: 4MB total = 2 × 2MB) |
| `logging.components.<name>` | string | (none) | Schema slot for per-component log-level overrides. Values accept `trace` / `debug` / `info` / `warn` / `error` / `fatal`. **Not yet wired**: as of HEAD the daemon stores these but does not apply them to child loggers — see [`bd sidekick-251t`](https://github.com/scotthamilton77/claude-code-sidekick/issues?q=sidekick-251t) for the wiring task |

### Per-Component Log Overrides

> ⚠️ **Currently unwired.** The schema accepts `logging.components.<name>: <level>` overrides and the helper `getComponentLogLevel()` exists, but the daemon does not call it when creating child loggers (see `packages/sidekick-daemon/src/daemon.ts:985-991`). Setting an override here will load without error but will not change verbosity until the wiring lands.

When wired, this is how you'd use it:

```yaml
# .sidekick/core.local.yaml
logging:
  level: info
  components:
    reminders: debug      # Verbose for the reminders engine only
    statusline: trace     # Even louder for the statusline
    persona-selector: debug
```

Components inherit `logging.level` if not listed. Component names match the key passed to `logger.child({ context: { component } })`; common names include `reminders`, `statusline`, `persona-selector`, `session-summary`, `daemon`, `ipc`, `transcript-watcher`. Until the wiring lands, use `logging.level: debug` globally instead.

### Paths

| Setting | Type | Default | Description |
|---------|------|---------|-------------|
| `paths.state` | string | `.sidekick` | **Inert — do not use.** Accepted by the schema but read by nothing. The state location is derived, not configured: `~/.sidekick/projects/<encoded-id>/` (project scope) or `~/.sidekick/` (user scope). |
| `paths.assets` | string | (auto) | **Inert — do not use.** Accepted by the schema but read by nothing. The assets location is derived, not configured: `getDefaultAssetsDir()` locates the bundled defaults, and overrides come from the asset cascade layers (see `buildCascadeLayers` in `packages/sidekick-core/src/assets.ts`). |

### Daemon

| Setting | Type | Default | Description |
|---------|------|---------|-------------|
| `daemon.idleTimeoutMs` | number | 300000 | Shutdown after 5 min idle |
| `daemon.shutdownTimeoutMs` | number | 30000 | Graceful shutdown wait (30s) |
| `daemon.projects.retentionDays` | number | 30 | Auto-prune projects from the daemon registry after this many days of inactivity (used by UI discovery) |
| `daemon.cleanup.sessionMaxAgeDays` | number | 7 | Prune session directories older than this many days |
| `daemon.cleanup.logMaxAgeDays` | number | 30 | Prune log files older than this many days |
| `daemon.cleanup.intervalHours` | number | 4 | How often the cleanup task runs (also runs once at daemon startup) |

### Project Registry

The daemon keeps a registry of recently-active projects so the web UI (`npx @scotthamilton77/sidekick ui`) can surface them. Projects untouched for `daemon.projects.retentionDays` days are pruned automatically. Set higher if you switch infrequently between many projects; set lower if your registry feels cluttered.

### Periodic Cleanup

A cleanup task prunes both old session directories and old log files (in `~/.sidekick/projects/<encoded-id>/logs/`) by modification time. It is enqueued once at daemon startup — skipped if a cleanup already ran within `daemon.cleanup.intervalHours` — and then re-enqueued every `daemon.cleanup.intervalHours`. Session directories older than `daemon.cleanup.sessionMaxAgeDays` and log files older than `daemon.cleanup.logMaxAgeDays` are removed. This age-based log pruning is separate from log rotation (`logging.rotation`); it is an additional time-based safety net.

### IPC (Inter-Process Communication)

| Setting | Type | Default | Description |
|---------|------|---------|-------------|
| `ipc.connectTimeoutMs` | number | 5000 | Connection timeout |
| `ipc.requestTimeoutMs` | number | 30000 | Request timeout |
| `ipc.maxRetries` | number | 3 | Retry attempts |
| `ipc.retryDelayMs` | number | 100 | Delay between retries |

### Development

| Setting | Type | Default | Description |
|---------|------|---------|-------------|
| `development.enabled` | boolean | `false` | Enable dev mode behaviors |

## Local Overrides (core.local.yaml)

For local-only changes that are not tracked in git, create `.sidekick/core.local.yaml`:

```yaml
# .sidekick/core.local.yaml
logging:
  level: debug
  consoleEnabled: true

daemon:
  idleTimeoutMs: 1800000   # Extend to 30 min

development:
  enabled: true
```

## Environment Variables

| Variable | Maps To |
|----------|---------|
| `SIDEKICK_LOG_LEVEL` | `core.logging.level` |
| `SIDEKICK_LOG_FORMAT` | `core.logging.format` |
| `SIDEKICK_STATE_PATH` | `core.paths.state` (inert — see Paths above; setting it has no effect) |
| `SIDEKICK_ASSETS_PATH` | `core.paths.assets` (inert — see Paths above; setting it has no effect) |
| `SIDEKICK_DEVELOPMENT_ENABLED` | `core.development.enabled` |

## Notes

- Changes to daemon/IPC settings may require a daemon restart (`sidekick daemon kill && sidekick daemon start`)
- Logging changes apply immediately (hot-reload)
