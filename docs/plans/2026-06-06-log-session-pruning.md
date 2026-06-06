# Log and Session Pruning Implementation Plan

> **For agentic workers:** Implement this plan task-by-task using the `test-driven-development` skill (red-green-refactor per task). For subagent dispatch, invoke one fresh subagent per task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Schedule the daemon's existing session-cleanup task (startup + every N hours) and extend it to prune old log files, with user-configurable retention thresholds.

**Architecture:** The daemon already has a `CleanupHandler`, a `TaskRegistry` (tracking `lastCleanupAt`), and a `TimerManager` that owns all periodic timers — but nothing ever enqueues the cleanup task. This plan adds (1) a `daemon.cleanup` config block, (2) log-file pruning as a second phase in `cleanup.handler.ts`, (3) a `startCleanupTimer()` in `TimerManager`, and (4) startup enqueue logic in `Daemon.start()` that skips when a cleanup ran within the interval. New `LogEvents` factories provide structured logging.

**Tech Stack:** TypeScript (Node ESM), Zod (config validation), Pino (logging), Vitest (tests), pnpm workspaces.

**Spec:** `docs/superpowers/specs/2026-06-06-log-session-pruning-design.md`

---

## File Structure

| File | Responsibility | Change |
|------|----------------|--------|
| `assets/sidekick/defaults/core.defaults.yaml` | Default config values | Add `daemon.cleanup` block |
| `packages/sidekick-core/src/config.ts` | Zod config schema | Add `CleanupSchema`, wire into `DaemonSchema` |
| `packages/types/src/tasks.ts` | Task payload types + Zod schemas | Add `logMaxAgeMs` to `CleanupPayload` + `CleanupPayloadSchema` |
| `packages/types/src/logging-events.ts` | Logging event types | Add 4 event interfaces + payloads + union entries |
| `packages/sidekick-core/src/log-events.ts` | Logging event factories | Add 4 factories |
| `packages/sidekick-daemon/src/handlers/cleanup.handler.ts` | Cleanup task handler | Add log-pruning phase |
| `packages/sidekick-daemon/src/daemon-timer-manager.ts` | Periodic timers | Add `startCleanupTimer`/`stopCleanupTimer`, `onCleanup` dep |
| `packages/sidekick-daemon/src/daemon.ts` | Daemon orchestration | Wire `onCleanup`, startup enqueue-with-skip |
| `docs/design/DAEMON.md` | Daemon design doc | Update cleanup task description |
| `docs/design/CONFIG-SYSTEM.md` | Config schema doc | Add `cleanup` to daemon snippet |
| `packages/sidekick-plugin/skills/sidekick-setup/SKILL.md` (+ `resources/CORE.md` if keys listed there) | Setup skill config reference | Document the 3 new keys |

**Unit conventions:** Config is in **days** / **hours** (human-friendly). Payloads and handler logic are in **milliseconds**. The enqueuer (in `daemon.ts`) performs the days→ms / hours→ms conversion; the handler only ever sees ms.

---

## Task 1: Add `daemon.cleanup` config schema and defaults

**Files:**
- Modify: `packages/sidekick-core/src/config.ts:120-132` (add `CleanupSchema`, extend `DaemonSchema`)
- Modify: `assets/sidekick/defaults/core.defaults.yaml:29-38` (add `cleanup` block)
- Test: `packages/sidekick-core/src/__tests__/config.test.ts` (locate existing daemon-config test; if none, add a new `describe`)

- [ ] **Step 1: Write the failing test**

Find the config test file first: `ls packages/sidekick-core/src/__tests__/ | grep -i config`. Add this test (adjust the import/loader call to match how the file already loads config — most tests call a `loadConfig`/`ConfigService` helper; mirror the nearest existing test):

```typescript
import { CoreConfigSchema } from '../config.js'

describe('daemon.cleanup config', () => {
  const base = {
    logging: { level: 'info', format: 'json', consoleEnabled: false },
    paths: { state: '.sidekick' },
    daemon: { idleTimeoutMs: 300000, shutdownTimeoutMs: 30000 },
    ipc: { connectTimeoutMs: 5000, requestTimeoutMs: 30000, maxRetries: 3, retryDelayMs: 100 },
    development: { enabled: false },
  }

  it('applies cleanup defaults when omitted', () => {
    const parsed = CoreConfigSchema.parse(base)
    expect(parsed.daemon.cleanup).toEqual({
      sessionMaxAgeDays: 7,
      logMaxAgeDays: 30,
      intervalHours: 4,
    })
  })

  it('accepts explicit cleanup overrides', () => {
    const parsed = CoreConfigSchema.parse({
      ...base,
      daemon: { ...base.daemon, cleanup: { sessionMaxAgeDays: 14, logMaxAgeDays: 60, intervalHours: 2 } },
    })
    expect(parsed.daemon.cleanup.sessionMaxAgeDays).toBe(14)
    expect(parsed.daemon.cleanup.logMaxAgeDays).toBe(60)
    expect(parsed.daemon.cleanup.intervalHours).toBe(2)
  })

  it('rejects zero or negative thresholds', () => {
    expect(() =>
      CoreConfigSchema.parse({
        ...base,
        daemon: { ...base.daemon, cleanup: { sessionMaxAgeDays: 0, logMaxAgeDays: 30, intervalHours: 4 } },
      })
    ).toThrow()
  })
})
```

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm --filter @sidekick/core test -- --exclude '**/{ipc,ipc-service,daemon-client}.test.ts' -t 'daemon.cleanup config'`
Expected: FAIL — `cleanup` is `undefined` (schema doesn't define it yet), and the strict schema rejects the `cleanup` override key in test 2.

- [ ] **Step 3: Add `CleanupSchema` and wire into `DaemonSchema`**

In `packages/sidekick-core/src/config.ts`, immediately after `ProjectsSchema` (ends line 124), add:

```typescript
const CleanupSchema = z
  .object({
    sessionMaxAgeDays: z.number().min(1),
    logMaxAgeDays: z.number().min(1),
    intervalHours: z.number().min(1),
  })
  .strict()
```

Then extend `DaemonSchema` (currently lines 126-132) to:

```typescript
const DaemonSchema = z
  .object({
    idleTimeoutMs: z.number().min(0),
    shutdownTimeoutMs: z.number().min(0),
    projects: ProjectsSchema.default({ retentionDays: 30 }),
    cleanup: CleanupSchema.default({ sessionMaxAgeDays: 7, logMaxAgeDays: 30, intervalHours: 4 }),
  })
  .strict()
```

- [ ] **Step 4: Add defaults to the YAML**

In `assets/sidekick/defaults/core.defaults.yaml`, inside the `daemon:` block (after the `projects:` sub-block, around line 38), add:

```yaml
  # Periodic cleanup of old session data and log files
  cleanup:
    # Prune session directories older than this many days
    sessionMaxAgeDays: 7
    # Prune log files older than this many days
    logMaxAgeDays: 30
    # How often the cleanup task runs (also runs once at daemon startup)
    intervalHours: 4
```

- [ ] **Step 5: Run test to verify it passes**

Run: `pnpm --filter @sidekick/core test -- --exclude '**/{ipc,ipc-service,daemon-client}.test.ts' -t 'daemon.cleanup config'`
Expected: PASS (all 3 cases).

- [ ] **Step 6: Commit**

```bash
git add packages/sidekick-core/src/config.ts assets/sidekick/defaults/core.defaults.yaml packages/sidekick-core/src/__tests__/config.test.ts
git commit -m "feat(config): add daemon.cleanup retention config"
```

---

## Task 2: Add `logMaxAgeMs` to CleanupPayload type + schema

**Files:**
- Modify: `packages/types/src/tasks.ts:60-64` (`CleanupPayload` interface) and `:95-98` (`CleanupPayloadSchema`)
- Test: `packages/types/src/__tests__/tasks.test.ts` (create if absent)

- [ ] **Step 1: Write the failing test**

Check for an existing test: `ls packages/types/src/__tests__/ 2>/dev/null | grep tasks`. If none, create `packages/types/src/__tests__/tasks.test.ts`:

```typescript
import { describe, it, expect } from 'vitest'
import { CleanupPayloadSchema } from '../tasks.js'

describe('CleanupPayloadSchema', () => {
  it('accepts logMaxAgeMs', () => {
    const parsed = CleanupPayloadSchema.parse({ maxAgeMs: 1000, logMaxAgeMs: 2000, dryRun: true })
    expect(parsed.logMaxAgeMs).toBe(2000)
  })

  it('treats logMaxAgeMs as optional', () => {
    const parsed = CleanupPayloadSchema.parse({})
    expect(parsed.logMaxAgeMs).toBeUndefined()
  })
})
```

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm --filter @sidekick/types test -- -t 'CleanupPayloadSchema'`
Expected: FAIL — `logMaxAgeMs` is stripped/undefined because the schema doesn't define it.

- [ ] **Step 3: Add the field to interface and schema**

In `packages/types/src/tasks.ts`, update the `CleanupPayload` interface (lines 60-64) to add after `dryRun`:

```typescript
export interface CleanupPayload extends TaskPayloadBase {
  /** Maximum age in milliseconds for session directories to retain */
  maxAgeMs?: number
  /** If true, perform dry-run without actual deletion */
  dryRun?: boolean
  /** Maximum age in milliseconds for log files to retain */
  logMaxAgeMs?: number
}
```

And update `CleanupPayloadSchema` (lines 95-98) to:

```typescript
export const CleanupPayloadSchema = z.object({
  maxAgeMs: z.number().optional(),
  dryRun: z.boolean().optional(),
  logMaxAgeMs: z.number().optional(),
})
```

- [ ] **Step 4: Run test to verify it passes**

Run: `pnpm --filter @sidekick/types test -- -t 'CleanupPayloadSchema'`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/types/src/tasks.ts packages/types/src/__tests__/tasks.test.ts
git commit -m "feat(types): add logMaxAgeMs to CleanupPayload"
```

---

## Task 3: Add LogEvents factories for cleanup scheduling

**Files:**
- Modify: `packages/types/src/logging-events.ts` (add 4 payload interfaces ~line 683, 4 event interfaces ~line 165, 4 union entries ~line 377)
- Modify: `packages/sidekick-core/src/log-events.ts` (add 4 factories after `sessionEvictionStarted`, ~line 291)
- Test: `packages/sidekick-core/src/__tests__/log-events.test.ts` (locate; add cases to existing file)

Four events: `cleanup:timer-started`, `cleanup:task-enqueued`, `cleanup:skipped-recent`, `cleanup:log-completed`.

- [ ] **Step 1: Write the failing test**

Locate the test file: `ls packages/sidekick-core/src/__tests__/ | grep -i log-events`. Add to it (mirror the existing `sessionEvictionStarted` test if present):

```typescript
describe('cleanup log events', () => {
  it('cleanupTimerStarted carries intervalMs', () => {
    const e = LogEvents.cleanupTimerStarted({ intervalMs: 14400000 })
    expect(e.type).toBe('cleanup:timer-started')
    expect(e.source).toBe('daemon')
    expect(e.payload.intervalMs).toBe(14400000)
  })

  it('cleanupTaskEnqueued carries reason', () => {
    const e = LogEvents.cleanupTaskEnqueued({ reason: 'startup' })
    expect(e.type).toBe('cleanup:task-enqueued')
    expect(e.payload.reason).toBe('startup')
  })

  it('cleanupSkippedRecent carries timing', () => {
    const e = LogEvents.cleanupSkippedRecent({ lastCleanupAt: 1000, intervalMs: 14400000 })
    expect(e.type).toBe('cleanup:skipped-recent')
    expect(e.payload.lastCleanupAt).toBe(1000)
  })

  it('cleanupLogCompleted carries counts', () => {
    const e = LogEvents.cleanupLogCompleted({ cleaned: 3, skipped: 5, dryRun: false })
    expect(e.type).toBe('cleanup:log-completed')
    expect(e.payload.cleaned).toBe(3)
  })
})
```

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm --filter @sidekick/core test -- --exclude '**/{ipc,ipc-service,daemon-client}.test.ts' -t 'cleanup log events'`
Expected: FAIL — `LogEvents.cleanupTimerStarted` is not a function.

- [ ] **Step 3a: Add payload interfaces**

In `packages/types/src/logging-events.ts`, after the `SessionEvictionStartedPayload` block (ends ~line 683), add:

```typescript
/** Payload for `cleanup:timer-started` — periodic cleanup timer started. */
export interface CleanupTimerStartedPayload {
  intervalMs: number
}

/** Payload for `cleanup:task-enqueued` — a cleanup task was enqueued. */
export interface CleanupTaskEnqueuedPayload {
  reason: 'startup' | 'timer'
}

/** Payload for `cleanup:skipped-recent` — startup cleanup skipped (ran recently). */
export interface CleanupSkippedRecentPayload {
  lastCleanupAt: number
  intervalMs: number
}

/** Payload for `cleanup:log-completed` — log-file pruning phase finished. */
export interface CleanupLogCompletedPayload {
  cleaned: number
  skipped: number
  dryRun: boolean
}
```

- [ ] **Step 3b: Add event interfaces**

After the `SessionEvictionStartedEvent` block (ends ~line 165), add:

```typescript
/** Periodic cleanup timer started. */
export interface CleanupTimerStartedEvent extends LoggingEventBase<CleanupTimerStartedPayload> {
  type: 'cleanup:timer-started'
  source: 'daemon'
}

/** A cleanup task was enqueued (at startup or by the timer). */
export interface CleanupTaskEnqueuedEvent extends LoggingEventBase<CleanupTaskEnqueuedPayload> {
  type: 'cleanup:task-enqueued'
  source: 'daemon'
}

/** Startup cleanup skipped because a cleanup ran within the interval. */
export interface CleanupSkippedRecentEvent extends LoggingEventBase<CleanupSkippedRecentPayload> {
  type: 'cleanup:skipped-recent'
  source: 'daemon'
}

/** Log-file pruning phase finished. */
export interface CleanupLogCompletedEvent extends LoggingEventBase<CleanupLogCompletedPayload> {
  type: 'cleanup:log-completed'
  source: 'daemon'
}
```

- [ ] **Step 3c: Add union entries**

In the `LoggingEvent` union (the block containing `| SessionEvictionStartedEvent` ~line 377), add after that line:

```typescript
  | CleanupTimerStartedEvent
  | CleanupTaskEnqueuedEvent
  | CleanupSkippedRecentEvent
  | CleanupLogCompletedEvent
```

- [ ] **Step 3d: Add factories**

In `packages/sidekick-core/src/log-events.ts`, after the `sessionEvictionStarted` factory (ends ~line 291), add (mirror its shape — `EMPTY_CONTEXT`, `source: 'daemon'`, `time: Date.now()`):

```typescript
  /** Create a CleanupTimerStarted event (logged when the cleanup timer starts). */
  cleanupTimerStarted(metadata: { intervalMs: number }): CleanupTimerStartedEvent {
    return {
      type: 'cleanup:timer-started',
      time: Date.now(),
      source: 'daemon',
      context: EMPTY_CONTEXT,
      payload: { intervalMs: metadata.intervalMs },
    }
  },

  /** Create a CleanupTaskEnqueued event (logged when a cleanup task is enqueued). */
  cleanupTaskEnqueued(metadata: { reason: 'startup' | 'timer' }): CleanupTaskEnqueuedEvent {
    return {
      type: 'cleanup:task-enqueued',
      time: Date.now(),
      source: 'daemon',
      context: EMPTY_CONTEXT,
      payload: { reason: metadata.reason },
    }
  },

  /** Create a CleanupSkippedRecent event (logged when startup cleanup is skipped). */
  cleanupSkippedRecent(metadata: { lastCleanupAt: number; intervalMs: number }): CleanupSkippedRecentEvent {
    return {
      type: 'cleanup:skipped-recent',
      time: Date.now(),
      source: 'daemon',
      context: EMPTY_CONTEXT,
      payload: { lastCleanupAt: metadata.lastCleanupAt, intervalMs: metadata.intervalMs },
    }
  },

  /** Create a CleanupLogCompleted event (logged when log pruning finishes). */
  cleanupLogCompleted(metadata: { cleaned: number; skipped: number; dryRun: boolean }): CleanupLogCompletedEvent {
    return {
      type: 'cleanup:log-completed',
      time: Date.now(),
      source: 'daemon',
      context: EMPTY_CONTEXT,
      payload: { cleaned: metadata.cleaned, skipped: metadata.skipped, dryRun: metadata.dryRun },
    }
  },
```

Add the four type names to the existing import from `@sidekick/types` at the top of `log-events.ts` (find the line importing `SessionEvictionStartedEvent` and append the four new event type names).

- [ ] **Step 4: Run test to verify it passes**

Run: `pnpm --filter @sidekick/core test -- --exclude '**/{ipc,ipc-service,daemon-client}.test.ts' -t 'cleanup log events'`
Expected: PASS (all 4 cases).

- [ ] **Step 5: Commit**

```bash
git add packages/types/src/logging-events.ts packages/sidekick-core/src/log-events.ts packages/sidekick-core/src/__tests__/log-events.test.ts
git commit -m "feat(logging): add cleanup scheduling log events"
```

---

## Task 4: Add log-file pruning phase to CleanupHandler

**Files:**
- Modify: `packages/sidekick-daemon/src/handlers/cleanup.handler.ts` (add a log-pruning loop after the session loop; add `DEFAULT_LOG_MAX_AGE_MS`)
- Test: `packages/sidekick-daemon/src/handlers/__tests__/cleanup.handler.test.ts` (add a `describe('log pruning')`)

The handler keeps its session loop untouched and adds a second loop. Log dir comes from `deps.stateService.logsDir()`. Age threshold comes from `p.logMaxAgeMs ?? DEFAULT_LOG_MAX_AGE_MS`. Only **files** are pruned (skip directories). Honors `dryRun` and `ctx.signal.aborted`.

- [ ] **Step 1: Write the failing test**

Add to `cleanup.handler.test.ts` (the suite already sets up `tmpDir`, `stateService`, `taskRegistry`, `logger`, `createContext`). `stateService.logsDir()` returns `<projectDir>/.sidekick/logs`:

```typescript
import { utimes, mkdir, writeFile, readdir } from 'fs/promises'

describe('log pruning', () => {
  async function makeLog(name: string, ageMs: number): Promise<string> {
    const logsDir = stateService.logsDir()
    await mkdir(logsDir, { recursive: true })
    const filePath = path.join(logsDir, name)
    await writeFile(filePath, 'log line\n')
    const when = new Date(Date.now() - ageMs)
    await utimes(filePath, when, when)
    return filePath
  }

  it('deletes log files older than logMaxAgeMs', async () => {
    await makeLog('old.log', 40 * 24 * 60 * 60 * 1000) // 40 days
    await makeLog('fresh.log', 1 * 24 * 60 * 60 * 1000) // 1 day
    const handler = createCleanupHandler({ taskRegistry, stateService, projectDir, logger })

    await handler({ logMaxAgeMs: 30 * 24 * 60 * 60 * 1000 }, createContext())

    const remaining = await readdir(stateService.logsDir())
    expect(remaining).toContain('fresh.log')
    expect(remaining).not.toContain('old.log')
  })

  it('does not delete in dry-run mode', async () => {
    await makeLog('old.log', 40 * 24 * 60 * 60 * 1000)
    const handler = createCleanupHandler({ taskRegistry, stateService, projectDir, logger })

    await handler({ logMaxAgeMs: 30 * 24 * 60 * 60 * 1000, dryRun: true }, createContext())

    const remaining = await readdir(stateService.logsDir())
    expect(remaining).toContain('old.log')
  })

  it('skips subdirectories in the logs dir', async () => {
    const logsDir = stateService.logsDir()
    await mkdir(path.join(logsDir, 'subdir'), { recursive: true })
    const when = new Date(Date.now() - 40 * 24 * 60 * 60 * 1000)
    await utimes(path.join(logsDir, 'subdir'), when, when)
    const handler = createCleanupHandler({ taskRegistry, stateService, projectDir, logger })

    await handler({ logMaxAgeMs: 30 * 24 * 60 * 60 * 1000 }, createContext())

    const remaining = await readdir(stateService.logsDir())
    expect(remaining).toContain('subdir')
  })

  it('tolerates a missing logs directory', async () => {
    const handler = createCleanupHandler({ taskRegistry, stateService, projectDir, logger })
    // no logs dir created
    await expect(handler({ logMaxAgeMs: 1000 }, createContext())).resolves.toBeUndefined()
  })
})
```

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm --filter @sidekick/daemon test -- handlers/__tests__/cleanup.handler.test.ts -t 'log pruning'`
Expected: FAIL — old.log is not deleted (no log-pruning code yet).

- [ ] **Step 3: Implement the log-pruning loop**

In `packages/sidekick-daemon/src/handlers/cleanup.handler.ts`:

Add the constant after `DEFAULT_MAX_AGE_MS` (line ~16):

```typescript
/** Default max age for log file cleanup: 30 days */
const DEFAULT_LOG_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000
```

Import the log-completed event factory — the file already imports from `@sidekick/core`; add `LogEvents` and `logEvent` to that import if not present.

In the handler, after the session loop's `await deps.taskRegistry.updateLastCleanup()` and BEFORE the final `ctx.logger.info('Cleanup task completed', ...)`, insert the log-pruning phase. (Place it inside the same outer `try` so the existing ENOENT/error handling covers session-dir issues; the log phase has its own ENOENT guard so a missing logs dir is non-fatal.)

```typescript
    // --- Log file pruning phase ---
    const logMaxAgeMs = p.logMaxAgeMs ?? DEFAULT_LOG_MAX_AGE_MS
    const logsDir = deps.stateService.logsDir()
    let logsCleaned = 0
    let logsSkipped = 0

    try {
      const logEntries = await fs.readdir(logsDir, { withFileTypes: true })
      for (const entry of logEntries) {
        if (ctx.signal.aborted) {
          ctx.logger.info('Log cleanup cancelled mid-execution')
          break
        }
        if (!entry.isFile()) continue

        const filePath = path.join(logsDir, entry.name)
        try {
          const stats = await fs.stat(filePath)
          const age = now - stats.mtimeMs
          if (age > logMaxAgeMs) {
            if (dryRun) {
              ctx.logger.debug('Would clean log file (dry-run)', { file: entry.name, ageMs: age })
            } else {
              await fs.rm(filePath, { force: true })
              ctx.logger.debug('Cleaned log file', { file: entry.name, ageMs: age })
            }
            logsCleaned++
          } else {
            logsSkipped++
          }
        } catch (statErr) {
          ctx.logger.warn('Failed to stat log file', {
            file: entry.name,
            error: toErrorMessage(statErr),
          })
        }
      }
      if (logsCleaned === 0 && logsSkipped === 0) {
        ctx.logger.debug('No log files eligible for cleanup')
      }
      ctx.logger.info('Log cleanup completed', { cleaned: logsCleaned, skipped: logsSkipped, dryRun })
      logEvent(ctx.logger, LogEvents.cleanupLogCompleted({ cleaned: logsCleaned, skipped: logsSkipped, dryRun }))
    } catch (logErr) {
      if ((logErr as NodeJS.ErrnoException).code === 'ENOENT') {
        ctx.logger.debug('Logs directory does not exist, nothing to clean')
      } else {
        ctx.logger.warn('Log cleanup phase failed', { error: toErrorMessage(logErr) })
      }
    }
```

> Note: `now` and `dryRun` are already declared earlier in the handler (the session phase). Reuse them — do not redeclare.

- [ ] **Step 4: Run test to verify it passes**

Run: `pnpm --filter @sidekick/daemon test -- handlers/__tests__/cleanup.handler.test.ts`
Expected: PASS (existing session tests + new log-pruning tests).

- [ ] **Step 5: Commit**

```bash
git add packages/sidekick-daemon/src/handlers/cleanup.handler.ts packages/sidekick-daemon/src/handlers/__tests__/cleanup.handler.test.ts
git commit -m "feat(daemon): prune old log files in cleanup handler"
```

---

## Task 5: Add `startCleanupTimer`/`stopCleanupTimer` to TimerManager

**Files:**
- Modify: `packages/sidekick-daemon/src/daemon-timer-manager.ts` (add `onCleanup` dep, `cleanupTimer` field, start/stop methods, wire into `startAll`/`stopAll` and `clearTimer` union)
- Test: `packages/sidekick-daemon/src/__tests__/daemon-timer-manager.test.ts` (add a `describe('cleanup timer')`)

The timer reads `config.core.daemon.cleanup.intervalHours`, converts to ms, fires `deps.onCleanup()`, logs `info` + emits `cleanup:timer-started`.

- [ ] **Step 1: Write the failing test**

First read the top of the existing test to copy its `TimerManager` construction helper (it must already build `TimerManagerDeps`). Add `onCleanup: vi.fn()` to that helper's deps. Then add:

```typescript
import { vi } from 'vitest'

describe('cleanup timer', () => {
  it('startCleanupTimer fires onCleanup on the configured interval', () => {
    vi.useFakeTimers()
    const onCleanup = vi.fn().mockResolvedValue(undefined)
    // build deps with cleanup.intervalHours = 4 and the onCleanup spy (see helper)
    const tm = makeTimerManager({ onCleanup, cleanupIntervalHours: 4 })

    tm.startCleanupTimer()
    expect(onCleanup).not.toHaveBeenCalled()
    vi.advanceTimersByTime(4 * 60 * 60 * 1000)
    expect(onCleanup).toHaveBeenCalledTimes(1)

    tm.stopCleanupTimer()
    vi.advanceTimersByTime(4 * 60 * 60 * 1000)
    expect(onCleanup).toHaveBeenCalledTimes(1) // no further calls after stop
    vi.useRealTimers()
  })
})
```

> Adapt `makeTimerManager` to however the existing test builds the manager. The `configService` mock must expose `core.daemon.cleanup.intervalHours`. If the existing test stubs `configService` with a partial object, extend it to include `daemon.cleanup`.

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm --filter @sidekick/daemon test -- daemon-timer-manager.test.ts -t 'cleanup timer'`
Expected: FAIL — `tm.startCleanupTimer is not a function`.

- [ ] **Step 3: Implement timer methods**

In `packages/sidekick-daemon/src/daemon-timer-manager.ts`:

Add to the `LogEvents`/`logEvent` import (already imported from `@sidekick/core`) — no change needed if `LogEvents` is already imported (it is, used by `startEvictionTimer`).

Add `onCleanup` to `TimerManagerDeps` (after `onHeartbeat`, ~line 25):

```typescript
  /** Called when the cleanup timer fires (daemon should enqueue a cleanup task). */
  onCleanup: () => Promise<void>
```

Add the private field (after `evictionTimer`, ~line 35):

```typescript
  private cleanupTimer: ReturnType<typeof setInterval> | null = null
```

Add the methods (after `stopEvictionTimer`, ~line 98):

```typescript
  /** Start periodic cleanup timer (runs every config.core.daemon.cleanup.intervalHours hours). */
  startCleanupTimer(): void {
    const intervalMs = this.deps.configService.core.daemon.cleanup.intervalHours * 60 * 60 * 1000
    this.cleanupTimer = setInterval(() => {
      void this.deps.onCleanup()
    }, intervalMs)
    this.cleanupTimer.unref()

    this.deps.logger.info('Cleanup timer started', { intervalMs })
    logEvent(this.deps.logger, LogEvents.cleanupTimerStarted({ intervalMs }))
  }

  stopCleanupTimer(): void {
    this.clearTimer('cleanupTimer')
  }
```

Wire into `startAll()` (after `this.startEvictionTimer()`):

```typescript
    this.startCleanupTimer()
```

Wire into `stopAll()` (after `this.stopEvictionTimer()`):

```typescript
    this.stopCleanupTimer()
```

Extend the `clearTimer` parameter union (currently lists `'evictionTimer'` etc.) to include `'cleanupTimer'`:

```typescript
  private clearTimer(
    field: 'idleCheckInterval' | 'heartbeatInterval' | 'evictionTimer' | 'registryHeartbeatInterval' | 'cleanupTimer'
  ): void {
```

- [ ] **Step 4: Run test to verify it passes**

Run: `pnpm --filter @sidekick/daemon test -- daemon-timer-manager.test.ts`
Expected: PASS (existing timer tests + new cleanup-timer test).

- [ ] **Step 5: Commit**

```bash
git add packages/sidekick-daemon/src/daemon-timer-manager.ts packages/sidekick-daemon/src/__tests__/daemon-timer-manager.test.ts
git commit -m "feat(daemon): add cleanup timer to TimerManager"
```

---

## Task 6: Wire `onCleanup` + startup enqueue-with-skip in Daemon

**Files:**
- Modify: `packages/sidekick-daemon/src/daemon.ts` (add `onCleanup` to `TimerManager` construction ~line 258; add a private `enqueueCleanup` method; add startup skip-check before `startAll()` ~line 350)
- Test: `packages/sidekick-daemon/src/__tests__/daemon-cleanup-scheduling.test.ts` (new file) — unit-test the skip logic in isolation

The skip logic is the only branching behavior, so extract it into a small pure helper and test that directly (the full `Daemon.start()` path is covered by existing integration tests, which require unsandboxed run).

- [ ] **Step 1: Write the failing test**

Create `packages/sidekick-daemon/src/__tests__/daemon-cleanup-scheduling.test.ts`:

```typescript
import { describe, it, expect } from 'vitest'
import { shouldRunStartupCleanup } from '../daemon-helpers.js'

describe('shouldRunStartupCleanup', () => {
  const intervalMs = 4 * 60 * 60 * 1000
  const now = 1_000_000_000

  it('runs when lastCleanupAt is undefined', () => {
    expect(shouldRunStartupCleanup(undefined, intervalMs, now)).toBe(true)
  })

  it('skips when last cleanup is within the interval', () => {
    expect(shouldRunStartupCleanup(now - intervalMs / 2, intervalMs, now)).toBe(false)
  })

  it('runs when last cleanup is older than the interval', () => {
    expect(shouldRunStartupCleanup(now - intervalMs * 2, intervalMs, now)).toBe(true)
  })
})
```

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm --filter @sidekick/daemon test -- daemon-cleanup-scheduling.test.ts`
Expected: FAIL — `shouldRunStartupCleanup` is not exported from `daemon-helpers.js`.

- [ ] **Step 3a: Add the helper**

In `packages/sidekick-daemon/src/daemon-helpers.ts`, add:

```typescript
/**
 * Decide whether to enqueue a cleanup task at daemon startup.
 * Skips if a cleanup ran within the interval window.
 */
export function shouldRunStartupCleanup(
  lastCleanupAt: number | undefined,
  intervalMs: number,
  now: number
): boolean {
  if (lastCleanupAt === undefined) return true
  return now - lastCleanupAt >= intervalMs
}
```

- [ ] **Step 3b: Add `onCleanup` wiring + `enqueueCleanup` in daemon.ts**

Pass `onCleanup` when constructing the `TimerManager` (the object literal at ~line 251-260), after `onHeartbeat`:

```typescript
      onCleanup: () => this.enqueueCleanup('timer'),
```

Add a private method on the `Daemon` class (place it near the other private helpers, e.g. after `startEvictionTimer` ~line 1283). It reads config, converts days→ms, emits the enqueued event, and enqueues:

```typescript
  /** Build the cleanup payload from config and enqueue a cleanup task. */
  private async enqueueCleanup(reason: 'startup' | 'timer'): Promise<void> {
    const cleanup = this.configService.core.daemon.cleanup
    const payload = {
      maxAgeMs: cleanup.sessionMaxAgeDays * 24 * 60 * 60 * 1000,
      logMaxAgeMs: cleanup.logMaxAgeDays * 24 * 60 * 60 * 1000,
      dryRun: false,
    }
    this.taskEngine.enqueue(TaskTypes.CLEANUP, payload)
    this.logger.info('Cleanup task enqueued', { reason })
    logEvent(this.logger, LogEvents.cleanupTaskEnqueued({ reason }))
  }
```

Ensure `TaskTypes` is imported in `daemon.ts` (check the existing imports from `@sidekick/core`; add `TaskTypes` if absent). `LogEvents`/`logEvent` are already imported (used throughout `start()`).

- [ ] **Step 3c: Add startup enqueue-with-skip**

In `Daemon.start()`, immediately BEFORE `await this.timerManager.startAll()` (~line 350), add:

```typescript
      // Enqueue a startup cleanup unless one ran within the interval
      const cleanupCfg = this.configService.core.daemon.cleanup
      const cleanupIntervalMs = cleanupCfg.intervalHours * 60 * 60 * 1000
      const registryState = await this.taskRegistry.getState()
      if (shouldRunStartupCleanup(registryState.lastCleanupAt, cleanupIntervalMs, Date.now())) {
        await this.enqueueCleanup('startup')
      } else {
        this.logger.info('Cleanup skipped — ran recently', {
          lastCleanupAt: registryState.lastCleanupAt,
          intervalMs: cleanupIntervalMs,
        })
        logEvent(
          this.logger,
          LogEvents.cleanupSkippedRecent({
            lastCleanupAt: registryState.lastCleanupAt as number,
            intervalMs: cleanupIntervalMs,
          })
        )
      }
```

Add `shouldRunStartupCleanup` to the import from `./daemon-helpers.js` at the top of `daemon.ts`.

- [ ] **Step 4: Run test to verify it passes**

Run: `pnpm --filter @sidekick/daemon test -- daemon-cleanup-scheduling.test.ts`
Expected: PASS (all 3 cases).

- [ ] **Step 5: Verify the daemon still type-checks and builds**

Run: `pnpm --filter @sidekick/daemon build && pnpm --filter @sidekick/daemon typecheck`
Expected: clean — confirms `onCleanup` (now required on `TimerManagerDeps`) is supplied and `enqueueCleanup`/imports resolve.

- [ ] **Step 6: Commit**

```bash
git add packages/sidekick-daemon/src/daemon.ts packages/sidekick-daemon/src/daemon-helpers.ts packages/sidekick-daemon/src/__tests__/daemon-cleanup-scheduling.test.ts
git commit -m "feat(daemon): schedule cleanup at startup and on timer"
```

---

## Task 7: Update documentation and the setup skill

**Files:**
- Modify: `docs/design/DAEMON.md` (cleanup task table row ~line 188; §4.3 details)
- Modify: `docs/design/CONFIG-SYSTEM.md` (daemon schema snippet ~line 70-73)
- Modify: `packages/sidekick-plugin/skills/sidekick-setup/SKILL.md` (and `resources/CORE.md` if it enumerates core config keys)

Docs-only task — no tests. Verify by reading back.

- [ ] **Step 1: Update DAEMON.md**

In the task table (~line 188), change the `cleanup` row from:

```
| `cleanup`             | Periodic timer             | Prunes old session data                       |
```

to:

```
| `cleanup`             | Startup + every N hours    | Prunes old session dirs and log files         |
```

In §4.3, add a short paragraph documenting: the schedule (enqueued once at startup unless a cleanup ran within `intervalHours`, then every `intervalHours`), the config keys (`daemon.cleanup.sessionMaxAgeDays`, `logMaxAgeDays`, `intervalHours`), and that it prunes both session directories (by mtime) and log files in `.sidekick/logs/` (by mtime). State the current decision only — no change-log narration.

- [ ] **Step 2: Update CONFIG-SYSTEM.md**

In the daemon schema snippet (~line 70-73), update to include the cleanup sub-object:

```typescript
  daemon: z.object({
    idleTimeoutMs: z.number().min(0),
    shutdownTimeoutMs: z.number().min(0),
    cleanup: z.object({
      sessionMaxAgeDays: z.number().min(1),  // default 7
      logMaxAgeDays: z.number().min(1),      // default 30
      intervalHours: z.number().min(1),      // default 4
    }),
  }).strict(),
```

- [ ] **Step 3: Update the setup skill**

Read `packages/sidekick-plugin/skills/sidekick-setup/SKILL.md`. It references `resources/CORE.md` for core config keys (line ~228). Open that resource: `cat packages/sidekick-plugin/skills/sidekick-setup/resources/CORE.md`. Add the three `daemon.cleanup.*` keys to whichever file enumerates core keys (the resource if it lists them; otherwise the SKILL.md table), documenting name, default, and meaning:

| Key | Default | Meaning |
|-----|---------|---------|
| `daemon.cleanup.sessionMaxAgeDays` | 7 | Prune session dirs older than this |
| `daemon.cleanup.logMaxAgeDays` | 30 | Prune log files older than this |
| `daemon.cleanup.intervalHours` | 4 | Cleanup cadence (also runs at startup) |

- [ ] **Step 4: Verify docs read correctly**

Re-read the three changed sections. Confirm: no `idleTimeoutMs`-only stale snippet remains in CONFIG-SYSTEM.md; the DAEMON.md row reflects both sessions and logs; the setup skill lists all three keys with correct defaults.

- [ ] **Step 5: Commit**

```bash
git add docs/design/DAEMON.md docs/design/CONFIG-SYSTEM.md packages/sidekick-plugin/skills/sidekick-setup/
git commit -m "docs: document daemon.cleanup config and scheduling"
```

---

## Task 8: Full verification gate

**Files:** none (verification only)

- [ ] **Step 1: Build, typecheck, lint the whole workspace**

Run: `pnpm build && pnpm typecheck && pnpm lint`
Expected: all clean. (Per project AGENTS.md `<directives>`, this is the completion bar.)

- [ ] **Step 2: Run the affected package test suites**

Run:
```bash
pnpm --filter @sidekick/types test
pnpm --filter @sidekick/core test -- --exclude '**/{ipc,ipc-service,daemon-client}.test.ts'
pnpm --filter @sidekick/daemon test -- --exclude '**/{ipc,ipc-service,daemon-client}.test.ts'
```
Expected: PASS. (IPC tests excluded under sandbox per AGENTS.md `<sandbox_testing>`; if running unsandboxed, drop the `--exclude` and run `INTEGRATION_TESTS=1 pnpm test` for full coverage.)

- [ ] **Step 3: Sanity-check end to end (optional, unsandboxed)**

Build, enable dev-mode, restart the daemon, and confirm the log line appears:
```bash
pnpm build && pnpm sidekick daemon kill && pnpm sidekick daemon start
grep -i "Cleanup timer started\|Cleanup task enqueued\|Cleanup skipped" .sidekick/logs/sidekickd.*.log | tail
```
Expected: a "Cleanup timer started" line and either "Cleanup task enqueued {reason: startup}" or "Cleanup skipped — ran recently".

- [ ] **Step 4: No commit** — verification only. Proceed to the completion gate (quality-reviewer → simplify → verify-checklist) and delivery.

---

## Self-Review

**Spec coverage:**
- Config keys (`sessionMaxAgeDays`/`logMaxAgeDays`/`intervalHours`) → Task 1 ✓
- `CleanupPayload.logMaxAgeMs` → Task 2 ✓
- LogEvents factories (timer-started, task-enqueued, skipped-recent, log-completed) → Task 3 ✓
- Log-file pruning phase in handler → Task 4 ✓
- `startCleanupTimer`/`stopCleanupTimer` + `onCleanup` → Task 5 ✓
- Startup enqueue + skip-when-recent → Task 6 ✓
- Docs (DAEMON.md, CONFIG-SYSTEM.md, defaults yaml in Task 1, setup skill) → Tasks 1 & 7 ✓
- Logging table (every site in the spec) → covered across Tasks 3–6 ✓
- Testing section (handler cases, timer cases, startup skip) → Tasks 4–6 ✓

**Placeholder scan:** No TBD/TODO/"handle edge cases" — every code step shows actual code. Step instructions that say "mirror the nearest existing test" point at a concrete existing pattern, not a vague placeholder.

**Type consistency:** Factory names match between Task 3 (definition) and Tasks 4/5/6 (use): `cleanupLogCompleted`, `cleanupTimerStarted`, `cleanupTaskEnqueued`, `cleanupSkippedRecent`. `shouldRunStartupCleanup` signature matches between Task 6 Step 3a (def) and Step 3c (call) and the test (Step 1). `logMaxAgeMs` consistent across Tasks 2, 4, 6. Config path `core.daemon.cleanup.{sessionMaxAgeDays,logMaxAgeDays,intervalHours}` consistent across Tasks 1, 5, 6, 7.

**Deviation from spec (intentional):** The spec's earlier draft listed `logsDir` as a payload field; the plan resolves `logsDir` from `stateService.logsDir()` instead (symmetric with the session loop's use of `sessionsDir()`). The spec has been updated to match.
