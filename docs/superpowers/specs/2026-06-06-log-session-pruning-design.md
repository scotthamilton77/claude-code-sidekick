# Log and Session Pruning Design

## Overview

The daemon has a `CleanupHandler` and `TaskRegistry` infrastructure for session pruning, but the cleanup task is never scheduled. This feature wires up that infrastructure, extends it to cover log file pruning, adds user-configurable retention thresholds, and ensures thorough structured logging throughout.

## Scope

- Schedule the existing session cleanup task: run at daemon startup and every N hours via `TimerManager`
- Extend `CleanupHandler` to also prune old log files from `.sidekick/logs/`
- Add three config keys under `daemon.cleanup`: `sessionMaxAgeDays`, `logMaxAgeDays`, `intervalHours`
- Add `LogEvents` factories for new log lines
- Update `docs/design/DAEMON.md`, `docs/design/CONFIG-SYSTEM.md`, `assets/sidekick/defaults/core.defaults.yaml`, and `packages/sidekick-plugin/skills/sidekick-setup/SKILL.md`

Out of scope: log rotation (already handled by `pino-roll` in `structured-logging.ts`), session eviction (handled by `TimerManager.startEvictionTimer`).

## Configuration

New sub-object under the existing `daemon` config block:

```yaml
daemon:
  cleanup:
    sessionMaxAgeDays: 7     # prune session dirs older than this (default: 7)
    logMaxAgeDays: 30        # prune log files older than this (default: 30)
    intervalHours: 4         # how often the cleanup timer fires (default: 4)
```

All three fields are optional. Each carries a Zod `.default()` (7 / 30 / 4) and the `cleanup` object itself defaults, so any subset of keys is valid and missing keys are filled at parse time. These live in `CoreConfig` alongside the existing `idleTimeoutMs` and `shutdownTimeoutMs` — cleanup is an operational/runtime concern.

## CleanupPayload Extension

`CleanupPayload` gains one new optional field:

```typescript
interface CleanupPayload {
  maxAgeMs?: number        // existing — session retention
  dryRun?: boolean         // existing
  logMaxAgeMs?: number     // new — log file retention
}
```

`logMaxAgeMs` is optional, mirroring the existing `maxAgeMs`. The enqueuer resolves both from config (days → ms) at dispatch time. The logs directory is **not** a payload field: the handler resolves it from `stateService.logsDir()`, symmetric with how the existing session loop uses `stateService.sessionsDir()`.

## CleanupHandler Changes

`cleanup.handler.ts` gains a second phase after the existing session pruning loop:

1. Resolve `logsDir` from `stateService.logsDir()`
2. List all files in `.sidekick/logs/`
3. For each file: check `mtime`; if `age > logMaxAgeMs`, delete (or log dry-run)
4. Respects `ctx.signal.aborted` between files — same pattern as session loop
5. Logs `debug` per file deleted, `info` summary at completion

The session pruning code is untouched. Log pruning is a second loop that runs after sessions complete.

## Scheduling

### TimerManager

New method `startCleanupTimer()` (and matching `stopCleanupTimer()`), following the `startEvictionTimer()` pattern:

```typescript
startCleanupTimer(): void {
  const intervalMs = config.core.daemon.cleanup.intervalHours * 60 * 60 * 1000
  this.cleanupTimer = setInterval(() => {
    void this.deps.onCleanup()
  }, intervalMs)
  this.cleanupTimer.unref()
  logger.info('Cleanup timer started', { intervalMs })
  logEvent(logger, LogEvents.cleanupTimerStarted({ intervalMs }))
}
```

`TimerManagerDeps` gains an `onCleanup: () => Promise<void>` callback (injected from `Daemon`, same as `onIdle`/`onHeartbeat`).

### Daemon startup

During the startup sequence (after `cleanupOrphans()`, before accepting connections):

1. Check `taskRegistry.lastCleanupAt` — if it exists and `Date.now() - lastCleanupAt < intervalMs`, skip and log `info`: "Cleanup skipped — ran recently"
2. Otherwise enqueue `TaskTypes.CLEANUP` with config-resolved payload and log `info`: "Cleanup task enqueued at startup"

Then call `timerManager.startCleanupTimer()` alongside the other timer starts.

## Structured Logging

All new log lines follow existing `LogEvents` factory pattern:

| Site | Level | Message | Fields |
|------|-------|---------|--------|
| Timer start | `info` | "Cleanup timer started" | `{ intervalMs }` |
| Startup enqueue | `info` | "Cleanup task enqueued" | `{ reason: 'startup' }` |
| Startup skip | `info` | "Cleanup skipped — ran recently" | `{ lastCleanupAt, intervalMs }` |
| Timer enqueue | `info` | "Cleanup task enqueued" | `{ reason: 'timer' }` |
| Log file deleted | `debug` | "Cleaned log file" | `{ file, ageMs }` |
| Log file dry-run | `debug` | "Would clean log file (dry-run)" | `{ file, ageMs }` |
| Log loop done | `info` | "Log cleanup completed" | `{ cleaned, skipped, dryRun }` |
| No log files | `debug` | "No log files eligible for cleanup" | |

New `LogEvents` factories: `cleanupTimerStarted`, `cleanupTaskEnqueued`, `cleanupSkippedRecent`, `logCleanupCompleted`.

## Documentation Updates

| Artifact | Change |
|----------|--------|
| `docs/design/DAEMON.md` §4.3 | Update cleanup task entry: add schedule (startup + timer), config keys, log file coverage |
| `docs/design/CONFIG-SYSTEM.md` | Add `cleanup` sub-object to `daemon` schema snippet |
| `assets/sidekick/defaults/core.defaults.yaml` | Add `cleanup:` block under `daemon:` with defaults and comments |
| `packages/sidekick-plugin/skills/sidekick-setup/SKILL.md` (or referenced `resources/CORE.md`) | Document `daemon.cleanup.sessionMaxAgeDays`, `daemon.cleanup.logMaxAgeDays`, `daemon.cleanup.intervalHours` |

## Testing

- `cleanup.handler.test.ts` — extend with log pruning cases: files older/newer than threshold, dry-run, abort mid-loop, missing logs dir (ENOENT)
- `daemon-timer-manager.test.ts` — add `startCleanupTimer` / `stopCleanupTimer` cases
- `daemon.test.ts` (startup sequence) — enqueue on startup, skip when recent
- No new integration tests required; existing IPC test exclusion applies
