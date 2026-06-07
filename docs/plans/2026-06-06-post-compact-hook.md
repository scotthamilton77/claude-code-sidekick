# PostCompact Hook Implementation Plan

> **For agentic workers:** Implement this plan task-by-task using the `test-driven-development` skill (red-green-refactor per task). For subagent dispatch, invoke one fresh subagent per task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Wire Claude Code's `PostCompact` hook so Sidekick (a) replaces fragile transcript-based compaction detection with an explicit signal, and (b) re-injects session context (persona voice + reminders) after compaction collapses the conversation window.

**Architecture:** Tasks 1–3 are pure infrastructure (types + CLI wiring). Tasks 4–5 implement Use Case 1 (replace transcript-based compaction detection). Tasks 6–7 implement Use Case 2 (context re-injection via PreCompact snapshot → PostCompact consumption). UC1 MUST land before UC2 to avoid dual-path confusion on compaction detection.

**Tech Stack:** TypeScript, Zod, Vitest, existing IPC/handler-registry/handler-factory patterns

---

## File Map

| File | Action | Purpose |
|---|---|---|
| `packages/types/src/hook-events.ts` | Modify | Add `PostCompact` to `HOOK_NAMES`, `PostCompactHookEvent` interface, `isPostCompactEvent()` guard |
| `packages/types/src/hook-input.ts` | Modify | Add `PostCompactInputSchema`, add to `HookInputSchema` union, export `PostCompactInput` type |
| `packages/sidekick-cli/src/commands/hook.ts` | Modify | Add `buildPostCompactEvent()`, add to `buildHookEvent()` switch |
| `packages/sidekick-cli/src/commands/hook-command.ts` | Modify | Add `'post-compact': 'PostCompact'` to `HOOK_ARG_TO_NAME`, add `translatePostCompact()` to `TRANSLATORS` |
| `packages/sidekick-daemon/src/daemon.ts` | Modify | Add `handlePreCompact()` (snapshot capture), `handlePostCompact()` (metrics + snapshot return), call both from `handleHookInvoke` |
| `packages/sidekick-core/src/transcript-metrics-engine.ts` | Modify | Guard `compact_boundary` detection behind a feature flag or remove it entirely (UC1 cleanup) |
| `packages/feature-reminders/src/handlers/consumption/inject-post-compact.ts` | Create | CLI-side PostCompact consumption handler |
| `packages/feature-reminders/src/handlers/consumption/index.ts` | Modify | Register `registerInjectPostCompact` |
| `assets/sidekick/hooks.json` (or plugin equivalent) | Modify | Add `PostCompact` hook entry pointing to `sidekick hook post-compact` |

---

## Task 1: Types — add PostCompact to hook system

**Files:**
- Modify: `packages/types/src/hook-events.ts`
- Modify: `packages/types/src/hook-input.ts`
- Test: `packages/types/src/__tests__/hook-input-schemas.test.ts`
- Test: `packages/types/src/__tests__/type-guards.test.ts`

- [ ] **Step 1: Write failing tests**

In `packages/types/src/__tests__/hook-input-schemas.test.ts`, add:
```typescript
it('parses PostCompact hook input with compaction_trigger', () => {
  const raw = {
    hook_event_name: 'PostCompact',
    session_id: 'sess-123',
    transcript_path: '/tmp/t.jsonl',
    compaction_trigger: 'auto',
  }
  const result = HookInputSchema.safeParse(raw)
  expect(result.success).toBe(true)
  if (result.success) {
    expect((result.data as PostCompactInput).compaction_trigger).toBe('auto')
  }
})
```

In `packages/types/src/__tests__/type-guards.test.ts`, add:
```typescript
it('isPostCompactEvent returns true for PostCompact events', () => {
  const event: PostCompactHookEvent = {
    kind: 'hook',
    hook: 'PostCompact',
    context: { sessionId: 'sess-1', timestamp: 0 },
    payload: { compactionTrigger: 'auto' },
  }
  expect(isPostCompactEvent(event)).toBe(true)
})
```

- [ ] **Step 2: Run tests — expect FAIL** (type not defined yet)
```bash
pnpm --filter @sidekick/types test -- --run
```

- [ ] **Step 3: Implement in hook-events.ts**

Add `'PostCompact'` to `HOOK_NAMES` tuple (after `'PreCompact'`, before `'SubagentStart'`):
```typescript
export const HOOK_NAMES = [
  'SessionStart',
  'SessionEnd',
  'UserPromptSubmit',
  'PreToolUse',
  'PostToolUse',
  'Stop',
  'PreCompact',
  'PostCompact',   // ← add here
  'SubagentStart',
  'SubagentStop',
] as const
```

Add event interface and type guard (after `PreCompactHookEvent`):
```typescript
export interface PostCompactHookEvent {
  kind: 'hook'
  hook: 'PostCompact'
  context: EventContext
  payload: {
    /** 'manual' (user ran /compact) or 'auto' (context window threshold) */
    compactionTrigger: 'manual' | 'auto'
  }
}
```

Add to `HookEvent` union:
```typescript
export type HookEvent =
  | SessionStartHookEvent
  | SessionEndHookEvent
  | UserPromptSubmitHookEvent
  | PreToolUseHookEvent
  | PostToolUseHookEvent
  | StopHookEvent
  | PreCompactHookEvent
  | PostCompactHookEvent   // ← add
  | SubagentStartHookEvent
  | SubagentStopHookEvent
```

Add type guard:
```typescript
export function isPostCompactEvent(event: HookEvent): event is PostCompactHookEvent {
  return event.hook === 'PostCompact'
}
```

- [ ] **Step 4: Implement in hook-input.ts**

Add `PostCompactInputSchema` (after `PreCompactInputSchema`):
```typescript
export const PostCompactInputSchema = HookInputBaseSchema.extend({
  /** 'manual' (user ran /compact) or 'auto' (context window threshold) */
  compaction_trigger: z.enum(['manual', 'auto']).optional(),
})
```

Add to `HookInputSchema` union (after `PreCompactInputSchema`):
```typescript
export const HookInputSchema = z.union([
  SessionStartInputSchema,
  SessionEndInputSchema,
  UserPromptSubmitInputSchema,
  PreToolUseInputSchema,
  PostToolUseInputSchema,
  StopInputSchema,
  PreCompactInputSchema,
  PostCompactInputSchema,   // ← add
  SubagentStartInputSchema,
  SubagentStopInputSchema,
  NotificationInputSchema,
  HookInputBaseSchema,
])
```

Add type export:
```typescript
export type PostCompactInput = z.infer<typeof PostCompactInputSchema>
```

- [ ] **Step 5: Run tests — expect PASS**
```bash
pnpm --filter @sidekick/types test -- --run
```

- [ ] **Step 6: Build to propagate types**
```bash
pnpm build
pnpm typecheck
```

- [ ] **Step 7: Commit**
```bash
git add packages/types/src/hook-events.ts packages/types/src/hook-input.ts packages/types/src/__tests__/
git commit -m "feat(types): add PostCompact to HOOK_NAMES, event types, and input schema"
```

---

## Task 2: CLI — wire PostCompact event builder and translator

**Files:**
- Modify: `packages/sidekick-cli/src/commands/hook.ts`
- Modify: `packages/sidekick-cli/src/commands/hook-command.ts`
- Test: `packages/sidekick-cli/src/commands/__tests__/hook.test.ts`
- Test: `packages/sidekick-cli/src/commands/__tests__/hook-command.test.ts`

- [ ] **Step 1: Write failing tests**

In `hook.test.ts`, add:
```typescript
it('buildHookEvent builds PostCompact event from parsed input', () => {
  const input: ParsedHookInput = {
    sessionId: 'sess-1',
    transcriptPath: '/tmp/t.jsonl',
    cwd: '/project',
    hookEventName: 'PostCompact',
    permissionMode: 'default',
    raw: { compaction_trigger: 'manual' },
  }
  const event = buildHookEvent('PostCompact', input, 'corr-1')
  expect(event.hook).toBe('PostCompact')
  expect((event as PostCompactHookEvent).payload.compactionTrigger).toBe('manual')
})
```

In `hook-command.test.ts`, add:
```typescript
it('translateToClaudeCodeFormat maps PostCompact additionalContext', () => {
  const response: HookResponse = { additionalContext: 'session context here' }
  const result = translateToClaudeCodeFormat('PostCompact', response)
  expect(result.hookSpecificOutput?.hookEventName).toBe('PostCompact')
  expect(result.hookSpecificOutput?.additionalContext).toBe('session context here')
})

it('parseHookArg resolves post-compact to PostCompact', () => {
  expect(parseHookArg('post-compact')).toBe('PostCompact')
  expect(parseHookArg('PostCompact')).toBe('PostCompact')
})
```

- [ ] **Step 2: Run tests — expect FAIL**
```bash
pnpm --filter @sidekick/sidekick-cli test -- --run
```

- [ ] **Step 3: Implement in hook.ts**

Add import at top:
```typescript
import type {
  // ... existing imports ...
  PostCompactHookEvent,
} from '@sidekick/types'
```

Add builder function (after `buildPreCompactEvent`):
```typescript
function buildPostCompactEvent(context: EventContext, input: ParsedHookInput): PostCompactHookEvent {
  const trigger = input.raw.compaction_trigger
  return {
    kind: 'hook',
    hook: 'PostCompact',
    context,
    payload: {
      compactionTrigger: trigger === 'manual' ? 'manual' : 'auto',
    },
  } satisfies PostCompactHookEvent
}
```

Add to `buildHookEvent` switch (after `'PreCompact'` case):
```typescript
case 'PostCompact':
  return buildPostCompactEvent(context, input)
```

Add to `HOOK_ARG_TO_NAME` map in hook-command.ts (after `'pre-compact'`):
```typescript
'post-compact': 'PostCompact',
PostCompact: 'PostCompact',
```

- [ ] **Step 4: Implement translator in hook-command.ts**

Add `translatePostCompact` function (after `translateSubagentStart`):
```typescript
function translatePostCompact(internal: HookResponse): ClaudeCodeHookResponse {
  const response: ClaudeCodeHookResponse = {}
  if (internal.additionalContext) {
    response.hookSpecificOutput = {
      hookEventName: 'PostCompact',
      additionalContext: internal.additionalContext,
    }
  }
  addUserMessage(response, internal.userMessage)
  return response
}
```

Add to `TRANSLATORS` record (after `PreCompact`):
```typescript
PostCompact: translatePostCompact,
```

- [ ] **Step 5: Run tests — expect PASS**
```bash
pnpm --filter @sidekick/sidekick-cli test -- --run
```

- [ ] **Step 6: Build + typecheck**
```bash
pnpm build && pnpm typecheck
```

- [ ] **Step 7: Commit**
```bash
git add packages/sidekick-cli/src/commands/hook.ts packages/sidekick-cli/src/commands/hook-command.ts packages/sidekick-cli/src/commands/__tests__/
git commit -m "feat(cli): wire PostCompact event builder, arg mapping, and translator"
```

---

## Task 3: Register PostCompact hook in hooks.json

**Files:**
- Modify: hook registration file (find with: `grep -rn "pre-compact\|PreCompact" assets/ packages/sidekick-plugin/ --include="*.json" -l`)

- [ ] **Step 1: Find the hooks registration file**
```bash
grep -rn "pre-compact" /Users/scott/src/projects/claude-code-sidekick/assets /Users/scott/src/projects/claude-code-sidekick/packages/sidekick-plugin --include="*.json" -l
```

- [ ] **Step 2: Add PostCompact entry**

Add alongside the existing `PreCompact` entry (exact structure will mirror it):
```json
{
  "hooks": {
    "PostCompact": [
      {
        "type": "command",
        "command": "npx @scotthamilton77/sidekick hook post-compact"
      }
    ]
  }
}
```

- [ ] **Step 3: Verify the hook file is valid JSON**
```bash
node -e "JSON.parse(require('fs').readFileSync('<path-to-hooks-file>', 'utf8'))"
```

- [ ] **Step 4: Commit**
```bash
git add <hooks-file-path>
git commit -m "feat(hooks): register PostCompact hook in hooks.json"
```

---

## Task 4: UC1 — Daemon handles PostCompact for compaction detection

**Files:**
- Modify: `packages/sidekick-daemon/src/daemon.ts`
- Test: `packages/sidekick-daemon/src/__tests__/daemon-session-flow.test.ts` (or create a companion)

The daemon's `handleHookInvoke` currently handles special cases for `SessionStart`, `SessionEnd`, and `UserPromptSubmit` before delegating to the handler registry. PostCompact needs the same treatment to trigger metrics updates.

**Before coding:** Read `daemon.ts:674–731` to understand `handleHookInvoke`. Read `transcript-metrics-engine.ts:255–280` to understand `handleCompactBoundary`. Read `packages/sidekick-core/src/transcript-service.ts` to understand what the `TranscriptService` exposes for triggering a compaction event programmatically.

- [ ] **Step 1: Write failing test**

In `packages/sidekick-daemon/src/__tests__/daemon-session-flow.test.ts`, add:
```typescript
it('PostCompact hook triggers compaction metrics update on TranscriptService', async () => {
  const { daemon, transcriptServiceMock } = createTestDaemon()

  await daemon.handleHookInvokeForTest({
    hook: 'PostCompact',
    event: {
      kind: 'hook',
      hook: 'PostCompact',
      context: { sessionId: 'sess-1', timestamp: Date.now() },
      payload: { compactionTrigger: 'auto' },
    },
  })

  expect(transcriptServiceMock.handleCompactBoundaryFromHook).toHaveBeenCalledOnce()
})
```
_(The exact mock API depends on how `TranscriptService` is exposed in tests — follow the pattern from existing `daemon-session-flow.test.ts` tests.)_

- [ ] **Step 2: Run test — expect FAIL**
```bash
pnpm --filter @sidekick/sidekick-daemon test -- --run
```

- [ ] **Step 3: Add handlePostCompact method to daemon.ts**

In `daemon.ts`, add a private method (near `handleSessionStart`):
```typescript
private async handlePostCompact(event: HookEvent, options?: { logger?: Logger }): Promise<void> {
  const log = options?.logger ?? this.logger
  const sessionId = event.context?.sessionId
  if (!sessionId) {
    log.warn('PostCompact event missing sessionId')
    return
  }

  const session = this.sessions.get(sessionId)
  if (!session?.transcriptService) {
    log.warn('PostCompact: no transcript service for session', { sessionId })
    return
  }

  // Trigger compaction detection: sets isPostCompactIndeterminate = true
  // and emits the Compact transcript event — same semantics as compact_boundary detection
  await session.transcriptService.handleCompactBoundaryFromHook()
  log.info('PostCompact: compaction detection triggered via hook', { sessionId })
}
```

**Note:** `handleCompactBoundaryFromHook()` is a new method you'll add to `TranscriptService` in this task (see Step 4). Its implementation calls the existing `handleCompactBoundary()` in `transcript-metrics-engine.ts`.

- [ ] **Step 4: Add handleCompactBoundaryFromHook to TranscriptService**

In `packages/sidekick-core/src/transcript-service.ts`, add:
```typescript
/**
 * Trigger compaction detection from the PostCompact hook signal.
 * Sets isPostCompactIndeterminate = true and emits the Compact event,
 * replacing the transcript-based compact_boundary detection.
 */
async handleCompactBoundaryFromHook(): Promise<void> {
  // Reuse the existing logic: pass a synthetic entry for the Compact event
  const syntheticEntry = { type: 'system', subtype: 'compact_boundary' } as TranscriptEntry
  await handleCompactBoundary(syntheticEntry, this.metrics.lastProcessedLine, this.metrics, this.emitEvent.bind(this))
}
```

_(Read `transcript-service.ts` to understand how `emitEvent` is wired — follow the pattern from `capturePreCompactState`.)_

- [ ] **Step 5: Call handlePostCompact from handleHookInvoke**

In `handleHookInvoke` in `daemon.ts`, add after the `UserPromptSubmit` block:
```typescript
if (hook === 'PostCompact') {
  await this.handlePostCompact(event, { logger: requestLogger })
}
```

- [ ] **Step 6: Run tests — expect PASS**
```bash
pnpm --filter @sidekick/sidekick-daemon test -- --run
```

- [ ] **Step 7: Commit**
```bash
git add packages/sidekick-daemon/src/daemon.ts packages/sidekick-core/src/transcript-service.ts packages/sidekick-daemon/src/__tests__/
git commit -m "feat(daemon): handle PostCompact hook for explicit compaction detection"
```

---

## Task 5: UC1 — Remove transcript-based compact_boundary detection

**Files:**
- Modify: `packages/sidekick-core/src/transcript-metrics-engine.ts`
- Test: `packages/sidekick-core/src/__tests__/transcript-metrics-engine.test.ts`

Now that PostCompact drives compaction detection, the `compact_boundary` transcript detection is redundant. Remove it to eliminate dual-path confusion.

- [ ] **Step 1: Read existing tests before modifying**

Read `packages/sidekick-core/src/__tests__/transcript-metrics-engine.test.ts` lines covering `compact_boundary` detection. These tests will need updating: they should now test `handleCompactBoundaryFromHook()` directly rather than feeding a `compact_boundary` entry.

- [ ] **Step 2: Update tests to use hook-based detection**

Remove test cases that feed `compact_boundary` entries expecting compaction effects. Replace with direct calls to the new `handleCompactBoundaryFromHook()` logic. Keep `handleCompactBoundary()` as an internal function tested directly — it's still used by `handleCompactBoundaryFromHook`.

- [ ] **Step 3: Run tests — expect FAIL** (transcript detection still present)
```bash
pnpm --filter @sidekick/core test -- --exclude '**/{ipc,ipc-service,daemon-client}.test.ts' --run
```

- [ ] **Step 4: Remove compact_boundary detection**

In `packages/sidekick-core/src/transcript-metrics-engine.ts`, change the `system` case from:
```typescript
case 'system': {
  const subtype = (entry as { subtype?: string }).subtype
  if (subtype === 'compact_boundary') {
    await handleCompactBoundary(entry, lineNumber, metrics, emitEvent)
  }
  break
}
```
To:
```typescript
case 'system':
  // compact_boundary detection removed: PostCompact hook provides an explicit signal
  break
```

- [ ] **Step 5: Run tests — expect PASS**
```bash
pnpm --filter @sidekick/core test -- --exclude '**/{ipc,ipc-service,daemon-client}.test.ts' --run
```

- [ ] **Step 6: Build + typecheck**
```bash
pnpm build && pnpm typecheck
```

- [ ] **Step 7: Commit**
```bash
git add packages/sidekick-core/src/transcript-metrics-engine.ts packages/sidekick-core/src/__tests__/transcript-metrics-engine.test.ts
git commit -m "feat(core): remove transcript-based compact_boundary detection (PostCompact hook replaces it)"
```

---

## Task 6: UC2 — PreCompact daemon handler captures session context snapshot

**Files:**
- Modify: `packages/sidekick-daemon/src/daemon.ts`
- Test: `packages/sidekick-daemon/src/__tests__/staging-lifecycle.test.ts` (or companion)

**Before coding:** Read `packages/feature-reminders/src/handlers/staging/stage-persona-reminders.ts` and `stage-user-profile-reminders.ts` to understand how persona voice text is generated. The daemon must generate the same content during PreCompact without going through the staging pipeline.

The snapshot is an in-memory `Map<sessionId, string>` on the `Daemon` class. It holds the `additionalContext` string that PostCompact will inject. It's populated by PreCompact and consumed (once) by PostCompact.

- [ ] **Step 1: Write failing test**

```typescript
it('PostCompact returns compaction snapshot as additionalContext when PreCompact ran first', async () => {
  const { daemon } = createTestDaemon()
  const sessionId = 'sess-snapshot-test'

  // Fire PreCompact to capture snapshot
  await daemon.handleHookInvokeForTest({
    hook: 'PreCompact',
    event: {
      kind: 'hook',
      hook: 'PreCompact',
      context: { sessionId, timestamp: Date.now() },
      payload: { transcriptPath: '/tmp/t.jsonl', transcriptSnapshotPath: '' },
    },
  })

  // Fire PostCompact — should return snapshot
  const response = await daemon.handleHookInvokeForTest({
    hook: 'PostCompact',
    event: {
      kind: 'hook',
      hook: 'PostCompact',
      context: { sessionId, timestamp: Date.now() },
      payload: { compactionTrigger: 'auto' },
    },
  }) as HookResponse

  expect(response.additionalContext).toBeDefined()
  expect(response.additionalContext).toContain('context was compacted')
})

it('PostCompact returns empty response when no PreCompact snapshot exists', async () => {
  const { daemon } = createTestDaemon()

  const response = await daemon.handleHookInvokeForTest({
    hook: 'PostCompact',
    event: {
      kind: 'hook',
      hook: 'PostCompact',
      context: { sessionId: 'no-snapshot', timestamp: Date.now() },
      payload: { compactionTrigger: 'auto' },
    },
  }) as HookResponse

  expect(response.additionalContext).toBeUndefined()
})
```

- [ ] **Step 2: Run tests — expect FAIL**
```bash
pnpm --filter @sidekick/sidekick-daemon test -- --run
```

- [ ] **Step 3: Add compactionSnapshots map to Daemon class**

In `daemon.ts`, add to the class field declarations:
```typescript
/** In-memory compaction snapshots keyed by sessionId. Populated by PreCompact, consumed by PostCompact. */
private readonly compactionSnapshots = new Map<string, string>()
```

- [ ] **Step 4: Add handlePreCompact method**

```typescript
private async handlePreCompact(event: HookEvent, options?: { logger?: Logger }): Promise<void> {
  const log = options?.logger ?? this.logger
  const sessionId = event.context?.sessionId
  if (!sessionId) return

  // Generate the context text to re-inject after compaction.
  // Read stage-persona-reminders.ts and stage-user-profile-reminders.ts to understand
  // how to obtain persona voice and user profile text from the service factory.
  const personaContext = await this.generateCompactionSnapshotContext(sessionId, log)
  if (!personaContext) {
    log.debug('PreCompact: no context to snapshot', { sessionId })
    return
  }

  this.compactionSnapshots.set(sessionId, personaContext)
  log.info('PreCompact: compaction snapshot captured', { sessionId, contextLength: personaContext.length })
}

private async generateCompactionSnapshotContext(sessionId: string, logger: Logger): Promise<string | undefined> {
  // Read packages/feature-reminders/src/handlers/staging/stage-persona-reminders.ts
  // and stage-user-profile-reminders.ts to understand the API for generating
  // persona voice and user profile reminder text.
  //
  // This method should return the combined text that was injected at SessionStart:
  //   - Persona voice/system prompt
  //   - User profile reminders
  //
  // Frame the output with a compaction notice so the model understands why
  // context is being re-injected:
  //   "Your context was compacted. Re-establishing session context:\n\n<content>"

  try {
    // TODO: implement using serviceFactory to get persona config and user profile
    // Follow the pattern from stage-persona-reminders.ts
    return undefined  // Replace with actual implementation
  } catch (err) {
    logger.warn('PreCompact: failed to generate snapshot context', { sessionId, error: String(err) })
    return undefined
  }
}
```

- [ ] **Step 5: Update handlePostCompact to return snapshot**

Update the `handlePostCompact` method added in Task 4. The daemon's `handleHookInvoke` returns the result of `handlerRegistry.invokeHook(...)`. For PostCompact, we need to MERGE the snapshot into the response. Update the PostCompact block in `handleHookInvoke`:

```typescript
if (hook === 'PostCompact') {
  await this.handlePostCompact(event, { logger: requestLogger })
}
```

Modify `handlePostCompact` to return `HookResponse`:
```typescript
private async handlePostCompact(event: HookEvent, options?: { logger?: Logger }): Promise<HookResponse> {
  const log = options?.logger ?? this.logger
  const sessionId = event.context?.sessionId
  if (!sessionId) {
    log.warn('PostCompact event missing sessionId')
    return {}
  }

  // UC1: trigger compaction detection
  const session = this.sessions.get(sessionId)
  if (session?.transcriptService) {
    await session.transcriptService.handleCompactBoundaryFromHook()
    log.info('PostCompact: compaction detection triggered', { sessionId })
  } else {
    log.warn('PostCompact: no transcript service for session', { sessionId })
  }

  // UC2: return compaction snapshot as additionalContext (consumed once)
  const snapshot = this.compactionSnapshots.get(sessionId)
  if (snapshot) {
    this.compactionSnapshots.delete(sessionId)
    log.info('PostCompact: re-injecting compaction snapshot', { sessionId, contextLength: snapshot.length })
    return { additionalContext: snapshot }
  }

  return {}
}
```

Update `handleHookInvoke` to use the return value:
```typescript
// Handle PostCompact: metrics update + snapshot re-injection
let postCompactResponse: HookResponse | undefined
if (hook === 'PostCompact') {
  postCompactResponse = await this.handlePostCompact(event, { logger: requestLogger })
}

// Call handlePreCompact for snapshot capture (fire-and-forget, no response contribution)
if (hook === 'PreCompact') {
  await this.handlePreCompact(event, { logger: requestLogger })
}

// Dispatch to registered handlers
const response = await this.handlerRegistry.invokeHook(hook, event, { logger: requestLogger })

// Merge PostCompact response (additionalContext) into handler registry response
if (postCompactResponse?.additionalContext) {
  const existing = (response as HookResponse).additionalContext
  ;(response as HookResponse).additionalContext = existing
    ? `${existing}\n\n${postCompactResponse.additionalContext}`
    : postCompactResponse.additionalContext
}

return response
```

- [ ] **Step 6: Implement generateCompactionSnapshotContext**

Read `packages/feature-reminders/src/handlers/staging/stage-persona-reminders.ts` and `stage-user-profile-reminders.ts`. Use the service factory to get the persona config and generate the content string. The output format:

```
Your context was compacted. Re-establishing your session context:

<persona voice content here>

<user profile reminder content here>
```

- [ ] **Step 7: Run tests — expect PASS**
```bash
pnpm --filter @sidekick/sidekick-daemon test -- --run
```

- [ ] **Step 8: Build + typecheck**
```bash
pnpm build && pnpm typecheck
```

- [ ] **Step 9: Commit**
```bash
git add packages/sidekick-daemon/src/daemon.ts packages/sidekick-daemon/src/__tests__/
git commit -m "feat(daemon): capture PreCompact snapshot and return as PostCompact additionalContext"
```

---

## Task 7: UC2 — CLI PostCompact consumption handler

**Files:**
- Create: `packages/feature-reminders/src/handlers/consumption/inject-post-compact.ts`
- Modify: `packages/feature-reminders/src/handlers/consumption/index.ts`
- Test: `packages/feature-reminders/src/__tests__/staging-handlers.test.ts` (or companion)

The daemon already returns `additionalContext` from PostCompact (Task 6). This task wires the CLI-side consumption handler so `registerCLIFeatures` registers it for PostCompact — completing the injection path.

- [ ] **Step 1: Write failing test**

Add to `packages/feature-reminders/src/__tests__/staging-handlers.test.ts`:
```typescript
it('registerInjectPostCompact registers a handler for PostCompact hook', () => {
  const context = createMockRuntimeContext()
  registerInjectPostCompact(context)
  expect(context.handlerRegistry.hasHandler('PostCompact', 'reminders:inject-post-compact')).toBe(true)
})
```
_(Follow the existing pattern for `registerInjectSessionStart` test setup.)_

- [ ] **Step 2: Run test — expect FAIL**
```bash
pnpm --filter @sidekick/feature-reminders test -- --run
```

- [ ] **Step 3: Create inject-post-compact.ts**

```typescript
/**
 * Inject compaction snapshot into PostCompact hook (CLI-side)
 *
 * The daemon returns the snapshot as additionalContext in its PostCompact
 * IPC response. This handler wires the PostCompact hook into the CLI
 * consumption pipeline so that additionalContext is forwarded to Claude Code.
 */
import type { RuntimeContext } from '@sidekick/core'
import { createConsumptionHandler } from './consumption-handler-factory.js'

export function registerInjectPostCompact(context: RuntimeContext): void {
  createConsumptionHandler(context, {
    id: 'reminders:inject-post-compact',
    hook: 'PostCompact',
  })
}
```

- [ ] **Step 4: Register in index.ts**

```typescript
import { registerInjectPostCompact } from './inject-post-compact.js'

export function registerConsumptionHandlers(context: RuntimeContext): void {
  registerInjectUserPromptSubmit(context)
  registerInjectPreToolUse(context)
  registerInjectPostToolUse(context)
  registerInjectStop(context)
  registerInjectSessionStart(context)
  registerInjectPostCompact(context)  // ← add
}
```

- [ ] **Step 5: Run tests — expect PASS**
```bash
pnpm --filter @sidekick/feature-reminders test -- --run
```

- [ ] **Step 6: Build + full lint**
```bash
pnpm build && pnpm typecheck && pnpm lint
```

- [ ] **Step 7: Commit**
```bash
git add packages/feature-reminders/src/handlers/consumption/inject-post-compact.ts packages/feature-reminders/src/handlers/consumption/index.ts packages/feature-reminders/src/__tests__/
git commit -m "feat(reminders): register PostCompact CLI consumption handler for context re-injection"
```

---

## Self-Review

### Spec coverage

| Requirement | Task |
|---|---|
| Add PostCompact to HOOK_NAMES and type system | Task 1 |
| Wire CLI event builder and translator | Task 2 |
| Register PostCompact in hooks.json | Task 3 |
| UC1: PostCompact triggers compaction metrics update | Task 4 |
| UC1: Remove transcript-based compact_boundary detection | Task 5 |
| UC2: PreCompact captures session context snapshot | Task 6 |
| UC2: PostCompact re-injects snapshot as additionalContext | Task 6 |
| UC2: CLI consumption handler forwards additionalContext | Task 7 |

All acceptance criteria from bead e8110f57 are covered.

### Known implementation gap

Task 6, Step 6 (`generateCompactionSnapshotContext`) is the one place where the plan cannot be fully prescriptive without reading deeper into `stage-persona-reminders.ts` and `stage-user-profile-reminders.ts`. The implementer MUST read those files before coding. The interface contract is clear (returns `string | undefined`); the internals depend on the service factory API.

### Type consistency check

- `PostCompactHookEvent.payload.compactionTrigger` (camelCase) — used in Task 1, Task 2, Task 6 ✓
- `PostCompactInputSchema.compaction_trigger` (snake_case from Claude Code) — used in Task 1, Task 2 ✓
- `HookResponse.additionalContext` — used in Tasks 4, 6, 7 ✓
- `createConsumptionHandler` signature — Task 7 matches Task 1's `inject-session-start.ts` pattern ✓
