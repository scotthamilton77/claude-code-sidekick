# PostCompact Hardening — Design

**Bead:** sidekick-jkie · **Date:** 2026-06-21

## Outcome

Compaction handling currently rests on a single point of failure (the PostCompact hook) and an in-memory snapshot that a daemon restart erases. This design restores a transcript-based fallback so context metrics survive a missing hook, and makes post-compaction context re-injection recompute itself when its in-memory snapshot is gone. Both failures today degrade silently; both fixes live in the same compaction path.

## Problem

PR #194 (`compact_boundary` removal) traded defense-in-depth for a single explicit signal. Two gaps resulted, both surfaced by a Codex adversarial review (2026-06-06):

### F1 — the transcript fallback was deleted

`transcript-metrics-engine.ts:96` — the `case 'system'` arm no longer inspects `compact_boundary`; the comment says *"PostCompact hook provides an explicit signal."* The PostCompact hook is now the **only** trigger for `signalCompaction()` (`transcript-service.ts:449`), which nulls `currentContextTokens`, sets `isPostCompactIndeterminate = true`, and emits a `Compact` event.

If the hook is absent, disabled, fails over IPC, or the installed hook set is version-skewed, the transcript still contains the `compact_boundary` line but Sidekick never reacts: the statusline's context-token count stays stale across the compaction, and `Compact`-driven handlers never run.

### F2 — the re-injection snapshot is volatile

`daemon.ts:126` — `compactionSnapshots` is an in-memory `Map`. PreCompact builds a snapshot from durable state (persona config + `user.yaml`, via `resolvePersonaContextForSnapshot` / `resolveUserProfileContextForSnapshot`) and stores it (`daemon.ts:949`). PostCompact reads it, deletes it, and returns it as `additionalContext` (`daemon.ts:872`).

A daemon restart, crash, or session eviction in the window between PreCompact and PostCompact loses the entry. PostCompact then returns `{}`, and the persona voice + user profile are not re-established at exactly the recovery-sensitive boundary.

## Goals

- A missing/failed PostCompact hook no longer leaves context metrics stale: the transcript `compact_boundary` line re-establishes the signal.
- The hook and the transcript fallback never double-signal a single compaction.
- Post-compaction re-injection survives loss of the in-memory snapshot.
- No regression to the PostCompact hook as the primary, fast path.

## Non-goals

- No change to the IPC socket, token, or daemon lifecycle paths.
- No change to PreCompact's durable-state sourcing of the snapshot.
- No persistence layer for snapshots — the snapshot recomputes from durable state instead (Part B). The bead proposed a disk snapshot with a TTL; recompute is chosen for the reasons in Part B.

## Design

### Part A — idempotent `compact_boundary` fallback (F1)

**Restore detection.** In `processEntry`, the `case 'system'` arm detects a `compact_boundary` entry and routes to `signalCompaction()` for the session. `processEntry` holds no service reference, so the boundary signal reaches `TranscriptService` through the same injected emit/callback channel the engine already uses for events; the exact seam is fixed in the implementation plan.

**Deduplicate via the existing post-compact window.** `signalCompaction()` sets `isPostCompactIndeterminate = true`, and that flag stays true until the next assistant usage block clears it (`transcript-metrics-engine.ts:134`). Real sessions always produce at least one assistant turn between two compactions, so **"flag already true" is a reliable proxy for "this compaction was already signaled."** `signalCompaction()` gains an idempotency guard: if the session is already in the post-compact window, it returns without re-emitting `Compact` or re-nulling tokens. Whichever signal arrives first wins; the second is a no-op. The two arrival orders both collapse to one signal:

- Hook first → flag set → transcript boundary processed later → guard short-circuits.
- Transcript first → flag set → hook fires later → guard short-circuits.

**Why the window flag suffices.** Transcript entries process in line order, so a `compact_boundary` line is always handled before any post-compaction usage block, and the PostCompact hook fires before the next turn produces a usage block. Both signals for one compaction therefore land while the window is still open, and the flag guard collapses them. A position marker (e.g. skipping when `lastProcessedLine` has not advanced) is unnecessary and would be incorrect: the hook and the transcript boundary are signaled at different `lastProcessedLine` values, so a position guard would let the second through.

### Part B — recompute snapshot on map-miss (F2)

**Extract the builder.** The snapshot-building block (`daemon.ts:894-947`) becomes a private method `buildCompactionSnapshot(sessionId): Promise<string | undefined>`.

**Two callers.**
- PreCompact calls it and stores the result in `compactionSnapshots` — the unchanged fast path.
- PostCompact, on a map-miss, calls it to **recompute** the snapshot, then returns it as `additionalContext` (or `{}` if it yields nothing). The in-memory entry is deleted only after the response is built.

**Why recompute, not persist.** The snapshot's inputs are durable (persona config, `user.yaml`), so recomputation is deterministic and needs no disk I/O, TTL, or stale-file cleanup. It reuses the existing resolvers verbatim.

**Restart caveat.** After a restart the in-memory `sessionTypes` map is cold (`sessionType` defaults to `'interactive'`) and the persona cache is empty. `resolvePersonaContextForSnapshot` reads durable `session-persona.json`, so persona re-injection still works. If persona cannot be resolved, recompute returns `undefined` and PostCompact returns `{}` — identical to today's miss. The fix never produces a worse outcome than the status quo.

## Test plan

Behavioral assertions only — verify produced outputs (the emitted event stream captured through a fake collector, observable metric state, and `HookResponse` return values), never internal call counts.

**Part A (engine + `signalCompaction`):**
- A `compact_boundary` system entry drives the metrics into the post-compact state: `currentContextTokens === null` and `isPostCompactIndeterminate === true`.
- When a transcript boundary and a PostCompact signal fall in the same post-compact window, the produced event stream carries a single `Compact` for that window.
- A second compaction after an intervening assistant usage block produces a second `Compact` in the stream — two real compactions still signal twice.

**Part B (daemon handlers):**
- PostCompact with the snapshot present in the map returns it as `additionalContext` (fast path).
- PostCompact with an empty map returns re-injection content recomputed from durable state; the recomputed content equals what PreCompact would have stored for the same durable inputs.
- PostCompact returns `{}` when persona and user-profile context cannot be resolved.

## Verification

`pnpm build && pnpm typecheck && pnpm lint`, plus the affected suites: `@sidekick/core` (`transcript-metrics-engine`, `transcript-service`) and `@sidekick/daemon` (compaction handlers, IPC tests with `dangerouslyDisableSandbox: true`).
