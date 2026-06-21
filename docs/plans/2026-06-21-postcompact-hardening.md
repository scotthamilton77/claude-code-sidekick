# PostCompact Hardening Implementation Plan

> **For agentic workers:** Implement this plan task-by-task using the `test-driven-development` skill (red-green-refactor per task). For subagent dispatch, invoke one fresh subagent per task. Steps use checkbox (`- [ ]`) syntax for tracking. This is a fresh worktree — run `pnpm install && pnpm build` once before Task 1, or test files fail to resolve workspace packages.

**Goal:** Restore the transcript `compact_boundary` fallback removed by PR #193 (idempotent against the PostCompact hook), and recompute the post-compaction re-injection snapshot when the in-memory copy is lost.

**Architecture:** F1 adds one idempotency guard to `TranscriptService.signalCompaction()` and routes the engine's `compact_boundary` detection back to that single guarded method via an injected callback — no duplicated signal logic. F2 extracts the daemon's snapshot builder into one method called from both PreCompact (store) and PostCompact (recompute on map-miss).

**Tech Stack:** TypeScript (ESM, `.js` import specifiers), pnpm workspaces, vitest 4.x. Core changes in `@sidekick/core`; handler changes in `@sidekick/daemon`.

**Spec:** `docs/superpowers/specs/2026-06-21-postcompact-hardening-design.md`.

---

## File Structure

**Modify:**
- `packages/sidekick-core/src/transcript-service.ts` — idempotency guard in `signalCompaction` (~449); pass `signalCompaction` callback into the engine (~547).
- `packages/sidekick-core/src/transcript-metrics-engine.ts` — `processEntry` gains a `signalCompaction` callback param; `case 'system'` detects `compact_boundary`.
- `packages/sidekick-core/src/__tests__/transcript-service.test.ts` — add idempotency tests; invert the two "ignores compact_boundary" tests.
- `packages/sidekick-core/src/__tests__/transcript-metrics-engine.test.ts` — engine routes `compact_boundary` to the callback.
- `packages/sidekick-daemon/src/daemon.ts` — extract `buildCompactionSnapshot`; recompute in `handlePostCompact`.
- `packages/sidekick-daemon/src/__tests__/daemon-session-flow.test.ts` — PostCompact recompute-on-map-miss tests.

---

## Conventions for every task

- Scoped tests: `pnpm --filter @sidekick/core test -- <file>` / `pnpm --filter @sidekick/daemon test -- <file>`.
- Daemon/IPC-touching tests require `dangerouslyDisableSandbox: true`.
- Commit trailer: `Co-Authored-By: Claude Opus 4.8 (1M context) <noreply@anthropic.com>`.
- Assert on produced outputs (event stream, metric state, return values), never call counts.

---

### Task 1: Make `signalCompaction()` idempotent within the post-compact window

`signalCompaction` sets `isPostCompactIndeterminate = true`, which stays true until the next usage block clears it (`transcript-metrics-engine.ts:134`). A repeat call inside that window is the same compaction and must be a no-op, so the hook and the transcript fallback never double-emit `Compact`.

**Files:**
- Modify: `packages/sidekick-core/src/transcript-service.ts:449-455`
- Test: `packages/sidekick-core/src/__tests__/transcript-service.test.ts` (in `describe('signalCompaction')`, ~1509)

- [ ] **Step 1: Write the failing tests**

Add inside `describe('signalCompaction', ...)`:

```typescript
it('emits Compact only once for repeated signals in the same post-compact window', async () => {
  writeFileSync(transcriptPath, '')
  await service.prepare('test-session', transcriptPath)
  await service.start()
  handlers.emittedEvents.length = 0

  await service.signalCompaction()
  await service.signalCompaction() // duplicate within the same window

  const compactEvents = handlers.emittedEvents.filter((e) => e.eventType === 'Compact')
  expect(compactEvents).toHaveLength(1)
  expect(service.getMetrics().isPostCompactIndeterminate).toBe(true)
  expect(service.getMetrics().currentContextTokens).toBeNull()
})

it('emits Compact again for a new compaction after a usage block clears the window', async () => {
  writeFileSync(transcriptPath, '')
  await service.prepare('test-session', transcriptPath)
  await service.start()
  handlers.emittedEvents.length = 0

  await service.signalCompaction()

  // A post-compact usage block clears isPostCompactIndeterminate.
  writeFileSync(
    transcriptPath,
    JSON.stringify({
      type: 'assistant',
      message: { role: 'assistant', content: 'After', usage: { input_tokens: 120, output_tokens: 10 } },
    })
  )
  await getTestHelpers(service).processTranscriptFile()
  expect(service.getMetrics().isPostCompactIndeterminate).toBe(false)

  await service.signalCompaction() // genuinely new compaction

  const compactEvents = handlers.emittedEvents.filter((e) => e.eventType === 'Compact')
  expect(compactEvents).toHaveLength(2)
})
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `pnpm --filter @sidekick/core test -- transcript-service`
Expected: FAIL — the first test sees 2 `Compact` events (no guard yet).

- [ ] **Step 3: Add the guard**

In `transcript-service.ts`, change `signalCompaction`:

```typescript
  async signalCompaction(): Promise<void> {
    // Idempotency: isPostCompactIndeterminate stays true from the first signal until
    // the next usage block clears it. A second signal inside that window is the same
    // compaction (the PostCompact hook and the transcript compact_boundary both point
    // at it), so collapse it to a no-op — no duplicate Compact, no re-nulled tokens.
    if (this.metrics.isPostCompactIndeterminate) return
    this.metrics.currentContextTokens = null
    this.metrics.isPostCompactIndeterminate = true
    await this.emitEvent('Compact', {}, this.metrics.lastProcessedLine)
    this.notifyMetricsChange()
    this.schedulePersistence()
  }
```

- [ ] **Step 4: Run tests to verify they pass**

Run: `pnpm --filter @sidekick/core test -- transcript-service`
Expected: PASS (both new tests, plus the existing `signalCompaction` tests at 1510/1531).

- [ ] **Step 5: Commit**

```bash
git add packages/sidekick-core/src/transcript-service.ts packages/sidekick-core/src/__tests__/transcript-service.test.ts
git commit -m "fix(core): make signalCompaction idempotent within the post-compact window"
```

---

### Task 2: Engine routes `compact_boundary` to an injected `signalCompaction` callback

The engine already switches on `entry.type`. Restore `compact_boundary` detection in `case 'system'`, delegating the action to an injected callback so the single guarded `signalCompaction` stays the only signal site.

**Files:**
- Modify: `packages/sidekick-core/src/transcript-metrics-engine.ts:44-102`
- Test: `packages/sidekick-core/src/__tests__/transcript-metrics-engine.test.ts`

- [ ] **Step 1: Write the failing tests**

Add a recorder helper near `createEmitSpy` and two tests:

```typescript
function createSignalSpy(): { signalCompaction: () => Promise<void>; calls: number } {
  const state = { calls: 0 }
  const signalCompaction = vi.fn(() => {
    state.calls++
    return Promise.resolve()
  }) as unknown as () => Promise<void>
  return { signalCompaction, get calls() { return state.calls } }
}

describe('processEntry compact_boundary', () => {
  it('invokes signalCompaction on a compact_boundary system entry', async () => {
    const metrics = createDefaultMetrics()
    const { emitEvent } = createEmitSpy()
    const { signalCompaction, ...spy } = createSignalSpy()
    const entry = { type: 'system', subtype: 'compact_boundary' } as unknown as TranscriptEntry

    await processEntry(entry, 5, metrics, new Map(), emitEvent, signalCompaction)

    expect(spy.calls).toBe(1)
  })

  it('does not invoke signalCompaction on a non-boundary system entry', async () => {
    const metrics = createDefaultMetrics()
    const { emitEvent } = createEmitSpy()
    const { signalCompaction, ...spy } = createSignalSpy()
    const entry = { type: 'system', subtype: 'other' } as unknown as TranscriptEntry

    await processEntry(entry, 5, metrics, new Map(), emitEvent, signalCompaction)

    expect(spy.calls).toBe(0)
  })
})
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `pnpm --filter @sidekick/core test -- transcript-metrics-engine`
Expected: FAIL — `processEntry` ignores the 6th argument; `calls` is 0 in the first test.

- [ ] **Step 3: Add the callback param and detection**

In `transcript-metrics-engine.ts`, extend the signature and the `case 'system'` arm:

```typescript
export async function processEntry(
  entry: TranscriptEntry,
  lineNumber: number,
  metrics: TranscriptMetrics,
  toolUseIdToName: Map<string, string>,
  emitEvent: TranscriptEventEmitter,
  signalCompaction?: () => Promise<void>
): Promise<void> {
```

```typescript
    case 'system': {
      // compact_boundary marks a compaction in the transcript. Delegate to the
      // service's signalCompaction (idempotent vs. the PostCompact hook).
      const subtype = (entry as { subtype?: string }).subtype
      if (subtype === 'compact_boundary') {
        await signalCompaction?.()
      }
      break
    }
```

- [ ] **Step 4: Run tests to verify they pass**

Run: `pnpm --filter @sidekick/core test -- transcript-metrics-engine`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/sidekick-core/src/transcript-metrics-engine.ts packages/sidekick-core/src/__tests__/transcript-metrics-engine.test.ts
git commit -m "feat(core): detect compact_boundary in metrics engine, delegate to signalCompaction"
```

---

### Task 3: Wire the callback at the processing site and invert the stale service tests

The engine now accepts the callback but nothing passes it, so `compact_boundary` is still a no-op end-to-end. Wire `() => this.signalCompaction()` at the call site and flip the two tests that asserted the old "ignored" behavior.

**Files:**
- Modify: `packages/sidekick-core/src/transcript-service.ts:546-549`
- Test: `packages/sidekick-core/src/__tests__/transcript-service.test.ts:1408-1460` (the `compaction detection` block)

- [ ] **Step 1: Invert the failing tests**

Replace the two tests at 1409 and 1444 with their hardened counterparts (keep the third test at 1462 unchanged):

```typescript
    it('signals compaction on a compact_boundary transcript entry', async () => {
      const initial = [
        JSON.stringify({ type: 'user', message: { role: 'user', content: 'One' } }),
        JSON.stringify({
          type: 'assistant',
          message: { role: 'assistant', content: 'Response', usage: { input_tokens: 100, output_tokens: 50 } },
        }),
      ].join('\n')
      writeFileSync(transcriptPath, initial)

      await service.prepare('test-session', transcriptPath)
      await service.start()
      expect(service.getMetrics().isPostCompactIndeterminate).toBe(false)

      const withCompact = [
        initial,
        JSON.stringify({ type: 'system', subtype: 'compact_boundary', compactMetadata: { trigger: 'auto' } }),
      ].join('\n')
      writeFileSync(transcriptPath, withCompact)
      await getTestHelpers(service).processTranscriptFile()

      const metrics = service.getMetrics()
      expect(metrics.currentContextTokens).toBeNull()
      expect(metrics.isPostCompactIndeterminate).toBe(true)
    })

    it('emits exactly one Compact event for a compact_boundary transcript entry', async () => {
      const initial = [JSON.stringify({ type: 'user', message: { role: 'user', content: 'Test' } })].join('\n')
      writeFileSync(transcriptPath, initial)

      await service.prepare('test-session', transcriptPath)
      await service.start()
      handlers.emittedEvents.length = 0

      const withCompact = [initial, JSON.stringify({ type: 'system', subtype: 'compact_boundary' })].join('\n')
      writeFileSync(transcriptPath, withCompact)
      await getTestHelpers(service).processTranscriptFile()

      const compactEvents = handlers.emittedEvents.filter((e) => e.eventType === 'Compact')
      expect(compactEvents).toHaveLength(1)
    })
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `pnpm --filter @sidekick/core test -- transcript-service`
Expected: FAIL — `compact_boundary` is not wired through yet, so the flag stays false and no `Compact` is emitted.

- [ ] **Step 3: Wire the callback**

In `transcript-service.ts`, pass `signalCompaction` as the 6th argument:

```typescript
      async (entry, lineNumber) => {
        await processMetricsEntry(
          entry,
          lineNumber,
          this.metrics,
          this.toolUseIdToName,
          (eventType, e, ln) => this.emitEvent(eventType, e, ln),
          () => this.signalCompaction()
        )
      },
```

- [ ] **Step 4: Run tests to verify they pass**

Run: `pnpm --filter @sidekick/core test -- transcript-service`
Expected: PASS (both inverted tests; the third "clears indeterminate state…" test still passes).

- [ ] **Step 5: Add the two-compaction integration test**

Append to the `compaction detection` block:

```typescript
    it('emits two Compact events for two compactions separated by a usage block', async () => {
      const l1 = JSON.stringify({ type: 'user', message: { role: 'user', content: 'Hi' } })
      writeFileSync(transcriptPath, l1)
      await service.prepare('test-session', transcriptPath)
      await service.start()
      handlers.emittedEvents.length = 0

      const afterFirst = [l1, JSON.stringify({ type: 'system', subtype: 'compact_boundary' })].join('\n')
      writeFileSync(transcriptPath, afterFirst)
      await getTestHelpers(service).processTranscriptFile()

      const afterUsage = [
        afterFirst,
        JSON.stringify({
          type: 'assistant',
          message: { role: 'assistant', content: 'Resp', usage: { input_tokens: 80, output_tokens: 5 } },
        }),
      ].join('\n')
      writeFileSync(transcriptPath, afterUsage)
      await getTestHelpers(service).processTranscriptFile()

      const afterSecond = [afterUsage, JSON.stringify({ type: 'system', subtype: 'compact_boundary' })].join('\n')
      writeFileSync(transcriptPath, afterSecond)
      await getTestHelpers(service).processTranscriptFile()

      const compactEvents = handlers.emittedEvents.filter((e) => e.eventType === 'Compact')
      expect(compactEvents).toHaveLength(2)
    })
```

Run: `pnpm --filter @sidekick/core test -- transcript-service` → PASS.

- [ ] **Step 6: Commit**

```bash
git add packages/sidekick-core/src/transcript-service.ts packages/sidekick-core/src/__tests__/transcript-service.test.ts
git commit -m "feat(core): restore compact_boundary fallback as idempotent compaction signal"
```

---

### Task 4: Extract `buildCompactionSnapshot` in the daemon (refactor)

Pull the PreCompact snapshot-building block into one private method so PostCompact can reuse it. No behavior change — existing PreCompact/PostCompact tests guard it.

**Files:**
- Modify: `packages/sidekick-daemon/src/daemon.ts:889-960` (`handlePreCompact`)

- [ ] **Step 1: Extract the method**

Add a private method built from the current body of `handlePreCompact` (lines 894-947), and reduce `handlePreCompact` to call it:

```typescript
  /** Build the post-compaction re-injection snapshot from durable persona/user state. */
  private async buildCompactionSnapshot(sessionId: string, log: Logger = this.logger): Promise<string | undefined> {
    try {
      const minimalCtx: DaemonContext = {
        role: 'daemon',
        config: {
          core: {
            logging: {
              level: this.configService.core.logging.level,
              components: this.configService.core.logging.components,
            },
            development: { enabled: this.configService.core.development.enabled },
          },
          llm: {
            defaultProfile: this.configService.llm.defaultProfile,
            defaultFallbackProfileId: this.configService.llm.defaultFallbackProfileId,
            profiles: this.configService.llm.profiles,
            fallbackProfiles: this.configService.llm.fallbackProfiles,
          },
          getAll: () => this.configService.getAll(),
          getFeature: <T = Record<string, unknown>>(name: string) => this.configService.getFeature<T>(name),
        },
        logger: log,
        assets: this.assetResolver,
        paths: this.buildRuntimePaths(),
        stateService: this.stateService,
        handlers: this.handlerRegistry,
        staging: this.serviceFactory.getStagingService(sessionId),
        transcript: undefined as never,
        llm: undefined as never,
        profileFactory: undefined as never,
        orchestrator: this.orchestrator,
        personaClearCache: { consume: () => this.consumeCachedPersona() },
        sessionType: this.sessionTypes.get(sessionId) ?? 'interactive',
      }

      const [personaContext, userProfileContext] = await Promise.all([
        resolvePersonaContextForSnapshot(minimalCtx, sessionId),
        Promise.resolve(resolveUserProfileContextForSnapshot(minimalCtx)),
      ])

      const contextParts = [personaContext, userProfileContext].filter(
        (c): c is string => typeof c === 'string' && c.trim().length > 0
      )
      if (contextParts.length === 0) return undefined

      return ['Context was compacted. Re-establishing session context:', '', ...contextParts].join('\n')
    } catch (err) {
      log.warn('buildCompactionSnapshot: failed to capture snapshot', { sessionId, error: toErrorMessage(err) })
      return undefined
    }
  }

  private async handlePreCompact(event: HookEvent, options?: { logger?: Logger }): Promise<void> {
    const log = options?.logger ?? this.logger
    const sessionId = event.context?.sessionId
    if (!sessionId) return

    const snapshot = await this.buildCompactionSnapshot(sessionId, log)
    if (!snapshot) {
      log.debug('PreCompact: no context to snapshot', { sessionId })
      return
    }
    this.compactionSnapshots.set(sessionId, snapshot)
    log.info('PreCompact: compaction snapshot captured', { sessionId, snapshotLength: snapshot.length })
  }
```

- [ ] **Step 2: Run the existing daemon tests**

Run (sandbox disabled): `pnpm --filter @sidekick/daemon test -- daemon-session-flow`
Expected: PASS — the existing `PreCompact snapshot and PostCompact re-injection` suite still green (pure refactor).

- [ ] **Step 3: Commit**

```bash
git add packages/sidekick-daemon/src/daemon.ts
git commit -m "refactor(daemon): extract buildCompactionSnapshot from handlePreCompact"
```

---

### Task 5: PostCompact recomputes the snapshot on map-miss

When the in-memory snapshot is absent (daemon restart/crash/eviction between PreCompact and PostCompact), recompute it from durable state instead of returning empty.

**Files:**
- Modify: `packages/sidekick-daemon/src/daemon.ts:854-883` (`handlePostCompact`)
- Test: `packages/sidekick-daemon/src/__tests__/daemon-session-flow.test.ts` (in `describe('PreCompact snapshot and PostCompact re-injection')`, ~349)

- [ ] **Step 1: Write the failing tests**

Model the harness on the existing re-injection describe block (same daemon setup, persona/user state, and `handlePostCompact` type-cast accessor). Add:

```typescript
    it('recomputes the snapshot when the in-memory map is empty (no PreCompact)', async () => {
      // Daemon configured with a persona/user profile (reuse this block's setup).
      // Do NOT call handlePreCompact, so compactionSnapshots has no entry.
      const result = await daemonSup.handlePostCompact(makePostCompactEvent(sessionId))

      expect(result).toHaveProperty('additionalContext')
      expect((result as { additionalContext: string }).additionalContext).toContain(
        'Re-establishing session context'
      )
    })

    it('returns no additionalContext when no durable context resolves', async () => {
      // Daemon with no persona and no user profile → buildCompactionSnapshot yields undefined.
      const result = await daemonSupNoContext.handlePostCompact(makePostCompactEvent(sessionId))

      expect(result).toEqual({})
    })
```

> The first test needs the daemon's persona/user state populated so `buildCompactionSnapshot` returns content — copy the arrangement from the existing happy-path re-injection test. The second uses a daemon whose persona/user resolvers return empty.

- [ ] **Step 2: Run tests to verify they fail**

Run (sandbox disabled): `pnpm --filter @sidekick/daemon test -- daemon-session-flow`
Expected: FAIL — current `handlePostCompact` returns `{}` on map-miss.

- [ ] **Step 3: Implement the recompute**

In `handlePostCompact`, replace the snapshot block (the `const snapshot = this.compactionSnapshots.get(sessionId)` section) with:

```typescript
    // UC2: return compaction snapshot as additionalContext (consumed once).
    let snapshot = this.compactionSnapshots.get(sessionId)
    this.compactionSnapshots.delete(sessionId)
    if (!snapshot) {
      // In-memory snapshot lost (daemon restart/crash/eviction between PreCompact and
      // PostCompact). Recompute from durable persona/user state.
      snapshot = await this.buildCompactionSnapshot(sessionId, log)
    }
    if (snapshot) {
      log.info('PostCompact: re-injecting compaction snapshot', { sessionId, snapshotLength: snapshot.length })
      return { additionalContext: snapshot }
    }

    return {}
```

- [ ] **Step 4: Run tests to verify they pass**

Run (sandbox disabled): `pnpm --filter @sidekick/daemon test -- daemon-session-flow`
Expected: PASS — both new tests, plus the existing happy-path re-injection test (map hit still returns the stored snapshot and deletes it).

- [ ] **Step 5: Commit**

```bash
git add packages/sidekick-daemon/src/daemon.ts packages/sidekick-daemon/src/__tests__/daemon-session-flow.test.ts
git commit -m "fix(daemon): recompute PostCompact snapshot when in-memory copy is lost"
```

---

### Task 6: Full verification gate

- [ ] **Step 1: Build, typecheck, lint**

Run: `pnpm build && pnpm typecheck && pnpm lint`
Expected: clean. Fix any fallout (e.g. unused imports left by the daemon extraction).

- [ ] **Step 2: Scoped test pass**

Run: `pnpm --filter @sidekick/core test` and (sandbox disabled) `pnpm --filter @sidekick/daemon test`
Expected: PASS.

- [ ] **Step 3: Completion gate**

Run `quality-reviewer`, address findings, `simplify`, then `verify-checklist` per the project's completion gate before delivery.

---

## Self-Review

**Spec coverage:**
- F1 detection restored → Task 2 (engine) + Task 3 (wiring). ✓
- F1 hook/transcript dedup → Task 1 (idempotency guard). ✓
- F1 "exactly one Compact" + "two compactions → two Compacts" → Task 3 tests. ✓
- F2 extract builder → Task 4. ✓
- F2 recompute on map-miss → Task 5. ✓
- F2 graceful `{}` when no durable context → Task 5 second test. ✓
- Behavioral test plan (event stream, metric state, return values) → all test steps assert outputs, not call counts. ✓

**Spec divergence (intentional):** the spec's "late-hook / last-signaled-line position marker" is dropped. Transcript entries process in line order, so a `compact_boundary` line is always handled before any post-compaction usage block, and the PostCompact hook fires before the next turn — the `isPostCompactIndeterminate` window guard alone is correct, and a position marker would break the hook-first ordering (the two signals occur at different `lastProcessedLine` values). The spec body should be updated to match before merge.

**Placeholder scan:** none. The daemon Task 5 test references reusing the existing describe block's harness — that is a concrete pointer to real code, not a TBD.

**Type consistency:** `signalCompaction?: () => Promise<void>` (Task 2 param) matches `() => this.signalCompaction()` (Task 3 call site). `buildCompactionSnapshot(sessionId: string, log?: Logger): Promise<string | undefined>` is called identically in Tasks 4 and 5.
