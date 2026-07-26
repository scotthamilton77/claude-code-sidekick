# Daemon Low-Level Design

## 1. Overview

The Daemon is a long-running, detached Node.js background process responsible for:

1.  **State Management**: Acting as the _single writer_ to shared state and staging files to prevent race conditions.
2.  **Handler Execution**: Running registered handlers in response to hook events from the CLI.
3.  **Async Task Execution**: Handling heavy compute tasks (e.g., session summarization, resume generation) off the critical path of the CLI.
4.  **Resource Management**: Managing concurrency and ensuring system stability.

It is **always project-scoped**. Even if the user invokes Sidekick from a global install, the daemon runs within the context of the specific project (`$CLAUDE_PROJECT_DIR`).

**Related Documentation:**

- `docs/design/flow.md`: Authoritative source for event model, hook flows, and CLI/Daemon interaction patterns.
- `docs/design/TRANSCRIPT-PROCESSING.md`: TranscriptService as metrics owner, event emission, compaction history.
- `docs/design/CORE-RUNTIME.md`: RuntimeContext, HandlerRegistry API, service interfaces.
- `docs/design/STRUCTURED-LOGGING.md`: Logging infrastructure and conventions.

## 2. Process Architecture

### 2.1 Filesystem Layout

All daemon runtime files live in the **per-project state directory**,
`~/.sidekick/projects/<encoded-id>/` (where `<encoded-id>` is the absolute project root path encoded
`/Users/x/y` → `-Users-x-y`, the same encoder Claude Code uses for `~/.claude/projects/`). This is the
existing project-registry directory: the runtime files below coexist with the registry's `registry.json`.
Committable project config (`core.yaml`, `assets/`, etc.) stays under `<project-root>/.sidekick/` — see
`docs/design/CONFIG-SYSTEM.md §4.2`. The Unix socket is the one exception (see §3.1).

| File                                                        | Purpose                                                                 |
| ----------------------------------------------------------- | ----------------------------------------------------------------------- |
| `sidekickd.pid`                                             | Contains the Process ID of the running daemon. Plain file — **not** a lock. |
| `sidekickd.token`                                           | Randomly generated auth token for IPC connection verification.          |
| `sidekickd.lock`                                            | Daemon startup/coordination lock — the only mutual-exclusion primitive (`O_CREAT \| O_EXCL`, staleness-checked; see `DaemonClient` in `packages/sidekick-core/src/daemon-client.ts`). |
| `state/daemon-status.json`                                  | Global daemon status (not session-specific).                            |
| `state/daemon-health.json`                                  | Daemon startup health (written by CLI, read by statusline).             |
| `logs/sidekickd.<n>.log`                                    | Structured JSON log file for daemon events (`<n>` = rotation counter).   |
| `sessions/{session_id}/*.json`                              | Session-specific persistent state (e.g., `summary.json`).               |
| `sessions/{session_id}/stage/{hook_name}/*.json`            | Staged reminders for CLI consumption (see §4.1).                        |
| `sessions/{session_id}/transcripts/pre-compact-{ts}.jsonl`  | Transcript snapshots captured by CLI before compaction (see §4.7).      |
| `sessions/{session_id}/state/compaction-history.json`       | Compaction metadata for Monitoring UI timeline (see §4.7).              |

The Unix socket (`sidekickd.sock`) is **not** in this directory — it stays hashed under `tmp/`/XDG
to respect the socket-path length limit (see §3.1).

### 2.2 Lifecycle Management

#### Startup Sequence (Initiated by CLI)

1.  **Check Liveness**: CLI reads `sidekickd.pid`.
    - If file exists: Check if process is running (`kill -0 <pid>`).
    - If process dead: Remove stale `.pid`, `.sock`, `.token` files.
2.  **Connect**: Attempt to connect to `sidekickd.sock`.
    - **Handshake**: Send `{ jsonrpc: "2.0", method: "handshake", params: { version: "<build-identity>", token: "<read-from-file>" } }`. The `version` field carries the **build identity**: the published release version in a bundle, or a fingerprint of the on-disk build output in development (see `build-identity.ts`).
    - **Identity Mismatch**: If the daemon's build identity differs from the CLI's, send `shutdown`, wait, then spawn. This fires when local code is rebuilt (development) or the released version changes (production).
3.  **Spawn (if needed)**:
    - Launch new Node.js process: `node dist/sidekickd.js`.
    - **Detached**: `spawn(..., { detached: true, stdio: 'ignore' }).unref()`.
    - **Wait**: Poll for `sidekickd.sock` and `sidekickd.token` creation (timeout: 5s).

#### Shutdown Sequence

1.  **Graceful**: CLI sends `shutdown` method via IPC.
2.  **Signal**: Daemon catches `SIGTERM`/`SIGINT`.
3.  **Cleanup**:
    - Stop accepting new tasks.
    - Stop TranscriptService file watchers (flush pending state).
    - Wait for in-flight tasks to complete (configurable via `daemon.shutdownTimeoutMs`, default 30s).
    - Remove `.pid`, `.sock`, `.token`.
    - Exit.

**Note**: TranscriptService file watchers are configured with `watcher.unref()` so they don't prevent shutdown even if cleanup is delayed.

## 3. Communication Layer (IPC)

### 3.1 Transport

- **Linux/macOS**: Unix Domain Sockets (`net.createServer`). Path: `<runtimeDir>/sidekick-<project-hash>.sock`,
  where `<runtimeDir>` is `XDG_RUNTIME_DIR` (Linux) or `os.tmpdir()` elsewhere. The socket stays in `tmp/`/XDG —
  **not** in the project state dir — because Unix domain socket paths are capped at 108 bytes
  (`struct sockaddr_un.sun_path`); a hashed tmp path stays within that limit. The daemon-client therefore
  reads `sidekickd.pid` / `sidekickd.token` / `sidekickd.lock` from the project state dir (§2.1), not from
  next to the socket.
- **Windows**: Named Pipes (`\\.\pipe\sidekick-<project-hash>-sock`).
- **Abstraction**: `IPCServer` and `IPCClient` classes in `sidekick-core` hide these differences.

### 3.2 Protocol: JSON-RPC 2.0

All messages follow the JSON-RPC 2.0 specification.

**Request:**

```json
{
  "jsonrpc": "2.0",
  "method": "state.update",
  "params": { "key": "status", "value": { ... } },
  "id": 1
}
```

**Response:**

```json
{
  "jsonrpc": "2.0",
  "result": "ok",
  "id": 1
}
```

### 3.3 Security

- **Token Auth**: On startup, daemon generates a crypto-random token and writes it to `sidekickd.token` (0600 permissions).
- **Handshake**: The first message on any new connection _must_ be `handshake` with the correct token. Connection dropped otherwise.

## 4. Subsystems

### 4.1 State Manager (Single Writer)

The Daemon is the **only** entity allowed to write to the project state dir (§2.1) and its staging files. The State Manager provides two distinct APIs:

#### Persistent State

For long-lived session data (summaries, transcript metadata):

- **API**: `state.update(file: string, data: any, merge: boolean = false)`
- **Location**: `<stateRoot>/sessions/{session_id}/*.json` (state root per §2.1)
- **Mechanism**:
  1.  Receive update request via IPC or handler invocation.
  2.  Apply change to in-memory cache.
  3.  **Atomic Write**: Write to `<path>.tmp`, then `rename` to `<path>.json`.

#### Staging (Reminder Files)

For files prepared by the Daemon and consumed by the CLI on subsequent hook invocations:

- **API**: `stage.write(session_id: string, hook_name: string, reminder: StagedReminder)`
- **API**: `stage.suppress(session_id: string, hook_name: string)` — creates `.suppressed` marker
- **API**: `stage.clear(session_id: string, hook_name?: string)`
- **Location**: `<stateRoot>/sessions/{session_id}/stage/{hook_name}/*.json`
- **Mechanism**:
  1.  Create/overwrite reminder file at staging path.
  2.  Emit `ReminderStaged` event (see §4.5).
- **Consumption**: CLI reads staged files directly. No IPC required for reads.

See **docs/design/flow.md §4** for reminder file schema and **docs/design/FEATURE-REMINDERS.md §3.3** for suppression semantics.

### 4.2 Handler System (Unified Event Model)

The Daemon registers **handlers** that execute in response to events from two sources:
1. **Hook Events**: Received via IPC from CLI (processed sequentially for synchronous response).
2. **Transcript Events**: Emitted by TranscriptService on file changes (handlers run concurrently within each event via `Promise.all`; events are serialized across lines — each line fully settles before the next starts).

Per **docs/design/flow.md §2.3** and **docs/design/CORE-RUNTIME.md §3.5**, handlers register with filters to specify which events they process:

```typescript
context.handlers.register({
  id: 'feature:handler-name',
  priority: 70,
  filter: { kind: 'hook', hooks: ['PostToolUse'] }  // or 'transcript' or 'all'
             | { kind: 'transcript', eventTypes: ['UserPrompt', 'ToolCall'] }
             | { kind: 'all' },
  handler: async (event, ctx) => { ... }
});
```

- **Priority**: Determines execution order (higher = earlier).
- **Error Handling**: Handlers implement internal try/catch. Unhandled exceptions are logged; execution continues to next handler.
- **Concurrency**:
  - Hook events: Sequential execution (must produce single response to CLI).
  - Transcript events: Concurrent execution (handlers manage their own concurrency via StateManager's atomic operations).

**Example Daemon Handlers:**

| Filter Type   | Event(s)        | Handler                          | Priority | Behavior                                   |
| ------------- | --------------- | -------------------------------- | -------- | ------------------------------------------ |
| hook          | `SessionStart`  | `InitSessionState`               | 100      | Initialize session, start TranscriptService|
| hook          | `SessionStart`  | `StageDefaultUserPromptReminder` | 90       | Stage initial UserPromptSubmit reminder    |
| hook          | `PreCompact`    | `CapturePreCompactState`         | 100      | Invoke TranscriptService.capturePreCompactState() |
| hook          | `SessionEnd`    | `StopTranscriptService`          | 100      | Stop file watcher, flush pending state     |
| transcript    | `UserPrompt`    | `CheckSummaryCadence`            | 80       | Trigger summary if threshold met           |
| transcript    | `ToolCall`      | `StageAreYouStuckReminder`       | 70       | Stage reminder if tools-this-turn threshold met |

Note: Handlers DO NOT increment counters. Metrics (turn count, tool count, tokens) are owned by TranscriptService (see §4.7).

### 4.3 Task Execution Engine

Handlers may trigger **tasks**—long-running async jobs that run off the critical path.

- **Queue**: In-memory `PriorityQueue`.
- **Concurrency**: Configurable limit (default: 2 concurrent tasks).
- **Task Registry**: Task types register executor functions.
- **API**: `task.enqueue(type: string, payload: any, priority?: number)`

**Standard Task Types:**

| Task Type             | Triggered By               | Output                                        |
| --------------------- | -------------------------- | --------------------------------------------- |
| `cleanup`             | Startup + every N hours    | Prunes old session dirs and log files         |

> **Note**: Session summary and resume generation are handled by event-driven handlers in `feature-session-summary`, not by background tasks. See `docs/design/FEATURE-SESSION-SUMMARY.md`.

**Cleanup scheduling.** The `cleanup` task is enqueued once at daemon startup — skipped if a cleanup already ran within `daemon.cleanup.intervalHours` (tracked via `lastCleanupAt` in the task registry) — and then re-enqueued every `daemon.cleanup.intervalHours` by a timer in `TimerManager`. The handler prunes both **session directories** (older than `daemon.cleanup.sessionMaxAgeDays`) and **log files** in the project state dir's `logs/` (older than `daemon.cleanup.logMaxAgeDays`), both by modification time; only files are pruned in the logs directory. The three thresholds are configured under `daemon.cleanup` (`sessionMaxAgeDays`, `logMaxAgeDays`, `intervalHours`). Age-based log pruning is independent of log rotation (`pino-roll`, see §6.3) — it is an additional time-based safety net.

### 4.4 Watcher Service

Watches files to trigger reactive behaviors.

#### Configuration Watching
- **Targets**: `.sidekick/core.yaml`, `.env`.
- **Action**: On change, reload config in-memory. If critical config changes (e.g., log level), apply immediately.

#### Transcript Watching (via TranscriptService)
- **Target**: Claude Code transcript file (`$CLAUDE_SESSION_TRANSCRIPT_PATH`).
- **Action**: On file change, TranscriptService parses new entries and emits `TranscriptEvent` to HandlerRegistry.
- **Debouncing**: 100ms debounce to batch rapid file updates.
- **See**: §4.7 for TranscriptService details.

### 4.5 Monitoring UI Integration

The Daemon emits **SidekickEvents** (see `docs/design/flow.md` §3.2 for schema) that the Monitoring UI aggregates for time-travel debugging.

#### 4.5.1 Event Schema

All Daemon events follow the unified `SidekickEvent` schema:

```typescript
interface SidekickEvent {
  type: string
  time: number                    // Unix timestamp (ms)
  source: 'cli' | 'daemon' | 'transcript'
  context: {
    session_id: string            // Required: correlates all events
    correlation_id?: string       // Unique ID for CLI command execution
    trace_id?: string             // Links causally-related events
    hook?: string                 // Which hook triggered this event
    task_id?: string              // Background task identifier
  }
  payload: {
    state?: Record<string, unknown>
    metadata?: Record<string, unknown>
    reason?: string
  }
}
```

#### 4.5.2 Daemon-Emitted Events

| Event Type         | When                                   | Payload                                    |
| ------------------ | -------------------------------------- | ------------------------------------------ |
| `EventReceived`    | IPC event arrives from CLI             | `{ metadata: { hook, params } }`           |
| `EventProcessed`   | Handler completes (success or failure) | `{ state: { handlerId, success }, metadata: { durationMs } }` |
| `ReminderStaged`   | Reminder file created/updated          | `{ state: { hook, reminder_name } }`       |
| `SummaryUpdated`   | Session summary recalculated           | `{ state: { summary } }`                   |
| `RemindersCleared` | Stage directory cleaned (SessionStart) | `{ metadata: { session_id } }`             |
| `TaskQueued`       | Task added to execution queue          | `{ state: { type, priority, queue_depth }}`|
| `TaskStarted`      | Task execution begins                  | `{ metadata: { type } }`                   |
| `TaskCompleted`    | Task execution succeeds                | `{ state: { duration_ms } }`               |
| `TaskFailed`       | Task execution fails                   | `{ reason, metadata: { error } }`          |

#### 4.5.3 Example Events

```json
// Handler executed successfully
{
  "type": "EventProcessed",
  "time": 1678888888888,
  "source": "daemon",
  "context": {
    "session_id": "sess-001",
    "trace_id": "req-abc",
    "hook": "PostToolUse"
  },
  "payload": {
    "state": { "handler": "StageAreYouStuckReminder", "result": "staged" }
  }
}

// Reminder staged for future consumption
{
  "type": "ReminderStaged",
  "time": 1678888888900,
  "source": "daemon",
  "context": {
    "session_id": "sess-001",
    "trace_id": "req-abc",
    "hook": "PostToolUse"
  },
  "payload": {
    "state": { "hook": "PreToolUse", "reminder_name": "AreYouStuckReminder" }
  }
}

// Task failed with error details
{
  "type": "TaskFailed",
  "time": 1678888920000,
  "source": "daemon",
  "context": {
    "session_id": "sess-001",
    "task_id": "task-001"
  },
  "payload": {
    "reason": "LLM_TIMEOUT",
    "metadata": { "error": "LLM call timed out after 30s", "recoverable": true }
  }
}
```

### 4.6 Internal State Visibility

To allow the Monitoring UI to display system health, the Daemon must periodically (e.g., every 5s or on change) write its internal status to `state/daemon-status.json` under the project state dir (§2.1).

**Schema:**

```json
{
  "timestamp": 1678888888888,
  "pid": 12345,
  "uptime_seconds": 3600,
  "memory": {
    "heapUsed": 102400,
    "heapTotal": 204800,
    "rss": 512000
  },
  "queue": {
    "pending": 2,
    "active": 1
  },
  "active_tasks": [
    {
      "id": "task-1",
      "type": "cleanup",
      "start_time": 1678888880000
    }
  ]
}
```

### 4.7 TranscriptService Integration

The Daemon owns the `TranscriptService` instance, which serves as the canonical source of transcript-derived metrics. See **docs/design/TRANSCRIPT-PROCESSING.md** for complete specification.

#### Initialization

On `SessionStart`, the Daemon initializes TranscriptService:

```typescript
// In SessionStart handler (priority 100)
// event is typed as SessionStartHookEvent
ctx.transcript.initialize({
  transcriptPath: event.payload.transcriptPath,
  sessionId: event.context.sessionId
});
ctx.transcript.startWatching();  // Begin file watching
```

#### Shutdown

On `SessionEnd` (reason: `clear` | `logout` | `prompt_input_exit` | `other`), TranscriptService stops watching:

```typescript
// In SessionEnd handler (priority 100)
await ctx.transcript.shutdown();  // Stop watching, flush pending state
```

**Note**: The file watcher is configured with `watcher.unref()` so it doesn't prevent process shutdown even if the SessionEnd event is missed.

#### Metrics Ownership

TranscriptService maintains authoritative metrics:

| Metric            | Description                              |
| ----------------- | ---------------------------------------- |
| `turnCount`       | Total user prompts in session            |
| `toolsThisTurn`   | Tools since last UserPrompt (resets)     |
| `toolCount`       | Total tool invocations                   |
| `inputTokens`     | Extracted from native transcript metadata |
| `outputTokens`    | Estimated output tokens                  |
| `lastProcessedLine` | Watermark for incremental processing   |

Features access via `ctx.transcript.getMetrics()` rather than maintaining independent counters.

#### Event Emission

On transcript file changes, TranscriptService:
1. Parses new lines since `lastProcessedLine`.
2. Updates metrics incrementally.
3. Emits `TranscriptEvent` for each new entry to HandlerRegistry.
4. Persists metrics to StateManager for crash recovery.

#### Compaction Handling

Per **docs/design/flow.md §5.6** (PreCompact flow):

1. CLI copies full transcript to `<stateRoot>/sessions/{session_id}/transcripts/pre-compact-{timestamp}.jsonl` (state root per §2.1).
2. CLI sends `PreCompact` event with `transcriptSnapshotPath` reference.
3. Daemon's PreCompact handler invokes `ctx.transcript.capturePreCompactState(snapshotPath)`.
4. TranscriptService snapshots current metrics and records compaction metadata.
5. On next file change, TranscriptService detects shortened file → triggers full recompute.

### 4.8 ContextMetricsService Integration

The Daemon owns the `ContextMetricsService` instance, which captures Claude Code's actual context window overhead. See **docs/design/TRANSCRIPT_METRICS.md** for complete specification.

#### Purpose

The Statusline displays context window utilization, but requires visibility into Claude Code's token overhead:
- **System prompt**: ~3.2k tokens (Claude Code's base instructions)
- **System tools**: ~17.9k tokens (built-in tool definitions)
- **MCP tools**: Variable (project-specific MCP server tools)
- **Custom agents**: Variable (plugin-defined agents)
- **Memory files**: Variable (CLAUDE.md, AGENTS.md, etc.)
- **Autocompact buffer**: ~45k tokens (reserved for context management)

#### Initialization

On `SessionStart`, the Daemon initializes ContextMetricsService:

```typescript
// In daemon constructor
this.contextMetricsService = createContextMetricsService({
  stateManager: this.stateManager,
  sessionId: this.sessionId,
  transcriptPath: this.transcriptPath,
});

// In start() method (step 4, after TranscriptService)
await this.contextMetricsService.initialize();
```

The `initialize()` method:
1. Writes default metrics immediately (statusline can use these right away)
2. Async-captures real metrics via CLI (non-blocking)

#### Transcript Monitoring

ContextMetricsService monitors transcripts for `/context` command output:

```typescript
// Pattern-match on content (self-identifying)
if (content.includes('<local-command-stdout>') &&
    content.includes('System prompt') &&
    content.includes('System tools')) {
  const metrics = parseContextTable(content);
  if (metrics) {
    await this.updateProjectMetrics(metrics);
  }
}
```

#### State Files

| File | Location | Contents | Updated When |
|------|----------|----------|--------------|
| `baseline-user-context-token-metrics.json` | `~/.sidekick/state/` (user scope) | System prompt, system tools, autocompact buffer | Daemon startup |
| `baseline-project-context-token-metrics.json` | `<stateRoot>/state/` | MCP tools, custom agents, memory files | /context observed |
| `context-metrics.json` | `<stateRoot>/sessions/{id}/state/` | Full context metrics for this session | /context observed |

(`<stateRoot>` = the per-project state dir `~/.sidekick/projects/<encoded-id>/`; see §2.1.)

#### Statusline Integration

Statusline reads context metrics to calculate accurate context utilization:

```typescript
// Effective limit = context window - overhead
const effectiveLimit = contextWindowSize - getTotalOverhead();
```

## 5. Error Handling & Resilience

- **Uncaught Exceptions**: Log fatal error to `logs/sidekickd.<n>.log`, attempt graceful cleanup, then exit. CLI will restart it on next run.
- **Stuck Tasks**: Tasks have a strict timeout (default 5m, but task metadata can override this). If timed out, the worker is terminated/promise rejected, and error logged.
- **Corrupt State**: On startup, if state files are malformed JSON, they are moved to `.bak` and reset to empty.

## 6. Outstanding Questions / Recommendations

### 6.1 Task Persistence

_Current Design_: In-memory queue. If daemon crashes, pending tasks are lost.
_Recommendation_: Accept this for V1. Most tasks (summary, status update) are transient or can be re-triggered.

### 6.2 Windows Named Pipe Security

_Question_: Unix sockets have file permissions. Named pipes are accessible by local users.
_Recommendation_: Rely on the auth token mechanism. The token file is protected by filesystem permissions (NTFS ACLs), effectively securing the pipe.

### 6.3 Log Rotation

_Question_: the daemon log will grow indefinitely.
_Recommendation_: The Daemon should use the shared logging setup from `sidekick-core`, which implements log rotation via `pino-roll` (2MB limit, 2 files — `DEFAULT_ROTATE_SIZE_BYTES` / `DEFAULT_MAX_FILES` in `packages/sidekick-core/src/structured-logging.ts`). This ensures consistent behavior with the CLI logs (`logs/sidekick.<n>.log`).
