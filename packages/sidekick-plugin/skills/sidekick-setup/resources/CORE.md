# Core Configuration Reference

**Default file:** `assets/sidekick/defaults/core.defaults.yaml`
**Override locations:** `~/.sidekick/core.yaml` or `.sidekick/core.yaml`

## Structure

```yaml
logging:
  level: <trace|debug|info|warn|error|fatal>
  format: <pretty|json>
  consoleEnabled: <boolean>
  rotation:
    maxSizeBytes: <number>      # Bytes per log file before rotation
    maxFiles: <number>          # Rotated files to retain
  components:                   # Per-component log level overrides (optional)
    <component>: <level>

paths:
  state: <string>               # State directory (default: .sidekick)
  assets: <string>              # Custom assets path (optional)

daemon:
  idleTimeoutMs: <number>       # Auto-shutdown after idle
  shutdownTimeoutMs: <number>   # Graceful shutdown timeout
  projects:
    retentionDays: <number>     # Auto-prune projects inactive for this many days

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
| `logging.level` | string | `info` | Log verbosity: `trace`, `debug`, `info`, `warn`, `error`, `fatal` |
| `logging.format` | string | `json` | Output format: `pretty` (human-readable) or `json` (structured) |
| `logging.consoleEnabled` | boolean | `false` | Also log to console in addition to file |
| `logging.rotation.maxSizeBytes` | number | 2097152 | Bytes per log file before rotation (default 2MB — sized for an ephemeral debug window, not long-term archive) |
| `logging.rotation.maxFiles` | number | 2 | Number of rotated files to retain (default cap: 4MB total = 2 × 2MB) |
| `logging.components.<name>` | string | (none) | Override log level for a specific component. Useful when one subsystem needs verbose output without flooding everything else |

### Per-Component Log Overrides

Use `logging.components` to bump the level for a single subsystem:

```yaml
# .sidekick/core.local.yaml
logging:
  level: info
  components:
    reminders: debug      # Verbose for the reminders engine only
    statusline: trace     # Even louder for the statusline
    persona-selector: debug
```

Components inherit `logging.level` if not listed. Common component names: `reminders`, `statusline`, `persona-selector`, `session-summary`, `daemon`, `ipc`, `transcript-watcher`. (Names match the component key passed to the logger; if unsure, run with `level: debug` briefly and check `.sidekick/logs/` for component prefixes.)

### Paths

| Setting | Type | Default | Description |
|---------|------|---------|-------------|
| `paths.state` | string | `.sidekick` | Directory for session data, logs, etc. |
| `paths.assets` | string | (auto) | Override bundled assets location |

### Daemon

| Setting | Type | Default | Description |
|---------|------|---------|-------------|
| `daemon.idleTimeoutMs` | number | 300000 | Shutdown after 5 min idle |
| `daemon.shutdownTimeoutMs` | number | 30000 | Graceful shutdown wait (30s) |
| `daemon.projects.retentionDays` | number | 30 | Auto-prune projects from the daemon registry after this many days of inactivity (used by UI discovery) |

### Project Registry

The daemon keeps a registry of recently-active projects so the web UI (`pnpm sidekick ui`) can surface them. Projects untouched for `daemon.projects.retentionDays` days are pruned automatically. Set higher if you switch infrequently between many projects; set lower if your registry feels cluttered.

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
| `SIDEKICK_STATE_PATH` | `core.paths.state` |
| `SIDEKICK_ASSETS_PATH` | `core.paths.assets` |
| `SIDEKICK_DEVELOPMENT_ENABLED` | `core.development.enabled` |

## Notes

- Changes to daemon/IPC settings may require a daemon restart (`sidekick daemon kill && sidekick daemon start`)
- Logging changes apply immediately (hot-reload)
