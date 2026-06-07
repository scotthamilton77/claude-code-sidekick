# Sidekick State/Config Split Implementation Plan

> **For agentic workers:** Implement this plan task-by-task using the `test-driven-development` skill (red-green-refactor per task). For subagent dispatch, invoke one fresh subagent per task. Steps use checkbox (`- [ ]`) syntax for tracking. This is a fresh worktree — run `pnpm install && pnpm build` once before Task 1, or ~14 test files fail.

**Goal:** Move per-project runtime state from `<projectRoot>/.sidekick/` to `~/.sidekick/projects/<encoded-id>/`, leaving `<projectRoot>/.sidekick/` as committable config only.

**Architecture:** Introduce one path helper (`projectStateDir`) and redirect state at a single chokepoint — `PathResolver`'s constructor — so all 9 project-scope `StateService` sites follow automatically. Repoint the 3 direct state-path producers that bypass `PathResolver` (`transport.ts` pid/token/lock, `runtime.ts` sessions, `daemon.ts` session logs) and `setup-status-service.ts`. Decouple the daemon's `RuntimePaths.projectConfigDir` (which must stay config-scope) from `stateService.rootDir()` (now state-scope). Trim the gitignore managed section and add a `sidekick doctor` legacy-state cleanup gated on no live legacy daemon.

**Tech Stack:** TypeScript (ESM, `.js` import specifiers), pnpm workspaces, vitest 4.x. Path helpers in `@sidekick/core`.

---

## Spec

See `docs/superpowers/specs/2026-06-06-sidekick-state-config-split-design.md`.

## File Structure

**Create:**
- `packages/sidekick-core/src/sidekick-paths.ts` — `userSidekickRoot()`, `projectStateDir(projectRoot)`. Single source of truth for the user-scoped state root.
- `packages/sidekick-core/src/__tests__/sidekick-paths.test.ts` — unit tests for the helper.
- `packages/sidekick-cli/src/commands/setup/legacy-state-cleanup.ts` — detect leftover legacy state, live-daemon safety gate, removal, gitignore trim.
- `packages/sidekick-cli/src/commands/setup/__tests__/legacy-state-cleanup.test.ts` — tests for the cleanup + gate.

**Modify:**
- `packages/sidekick-core/src/state/path-resolver.ts` — redirect project-scope base to `projectStateDir`.
- `packages/sidekick-core/src/ipc/transport.ts` — `getTokenPath`/`getPidPath`/`getLockPath` → `projectStateDir`.
- `packages/sidekick-core/src/setup-status-service.ts` — `projectStatusPath` → `projectStateDir`.
- `packages/sidekick-core/src/gitignore.ts` — trim `GITIGNORE_ENTRIES` to config-only.
- `packages/sidekick-core/src/index.ts` — export `sidekick-paths`.
- `packages/types/src/paths.ts` — add `projectStateDir?` to `RuntimePaths`.
- `packages/sidekick-cli/src/context.ts` — populate `projectStateDir`.
- `packages/sidekick-cli/src/runtime.ts` — redirect the direct `sessions` join; no-project → user scope.
- `packages/sidekick-daemon/src/daemon.ts` — redirect `sessionLogWriter` sessions join; decouple `projectConfigDir` in the 5 `RuntimePaths` builds.
- `packages/sidekick-cli/src/commands/setup/doctor.ts` — register `legacy-state-cleanup` check (detect + fix).
- `packages/sidekick-core/src/daemon-health.ts` — redirect health file (Task 4b).
- `packages/sidekick-core/src/state/state-journal.ts` — redirect `state-history.jsonl` (Task 4).
- `packages/sidekick-core/src/project-registry.ts` — unify encoder + harden `prune()` (Task 4d).
- `packages/sidekick-cli/src/commands/uninstall.ts` — redirect transient-data + daemon/setup-status detection (Task 3b).
- `packages/sidekick-cli/src/commands/dev-mode.ts` — redirect clean targets (Task 10).
- `packages/sidekick-ui/server/{utils,sessions-api,state-snapshots-api,transcript-api,timeline-api}.ts` — redirect UI state reads (Task 4c).
- `packages/testing-fixtures/src/mocks/MockStateService.ts` — match real path scheme (Task 10).
- Docs: `docs/design/CONFIG-SYSTEM.md`, `docs/design/DAEMON.md` — document the split.
- Affected tests across the packages above.

## Conventions for every task

- Run package tests scoped: `pnpm --filter <pkg> test -- <file>`.
- IPC-touching tests (`transport`, `daemon-client`, anything opening sockets) require `dangerouslyDisableSandbox: true`.
- Commit messages: `feat(scope): …` / `refactor(scope): …` / `test(scope): …`, plus the `Co-Authored-By: Claude Opus 4.8 (1M context) <noreply@anthropic.com>` trailer.

---

### Task 1: `projectStateDir` path helper

**Files:**
- Create: `packages/sidekick-core/src/sidekick-paths.ts`
- Create: `packages/sidekick-core/src/__tests__/sidekick-paths.test.ts`
- Modify: `packages/sidekick-core/src/index.ts`

- [ ] **Step 1: Write the failing test**

```typescript
// packages/sidekick-core/src/__tests__/sidekick-paths.test.ts
import { describe, it, expect } from 'vitest'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { userSidekickRoot, projectStateDir } from '../sidekick-paths.js'

describe('sidekick-paths', () => {
  it('userSidekickRoot returns ~/.sidekick', () => {
    expect(userSidekickRoot()).toBe(join(homedir(), '.sidekick'))
  })

  it('projectStateDir encodes the project path under ~/.sidekick/projects', () => {
    const projectRoot = '/Users/scott/src/projects/claude-code-sidekick'
    expect(projectStateDir(projectRoot)).toBe(
      join(homedir(), '.sidekick', 'projects', '-Users-scott-src-projects-claude-code-sidekick')
    )
  })

  it('projectStateDir reuses encodeProjectPath (slash → dash)', () => {
    expect(projectStateDir('/a/b')).toBe(join(homedir(), '.sidekick', 'projects', '-a-b'))
  })
})
```

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm --filter @sidekick/core test -- sidekick-paths`
Expected: FAIL — `Cannot find module '../sidekick-paths.js'`.

- [ ] **Step 3: Write minimal implementation**

```typescript
// packages/sidekick-core/src/sidekick-paths.ts
/**
 * Sidekick user-scoped path helpers.
 *
 * Project *config* lives in <projectRoot>/.sidekick/ (committable).
 * Project *runtime state* lives under the user home, keyed by encoded project path.
 */
import { homedir } from 'node:os'
import { join } from 'node:path'
import { encodeProjectPath } from './claude-paths.js'

/** User-scoped Sidekick root: ~/.sidekick */
export function userSidekickRoot(): string {
  return join(homedir(), '.sidekick')
}

/**
 * Per-project runtime-state root: ~/.sidekick/projects/<encoded-project-path>
 * Reuses the same path encoder Claude Code uses for ~/.claude/projects/.
 */
export function projectStateDir(projectRoot: string): string {
  return join(userSidekickRoot(), 'projects', encodeProjectPath(projectRoot))
}
```

- [ ] **Step 4: Export from the package index**

In `packages/sidekick-core/src/index.ts`, add (next to the other path/util exports):

```typescript
export * from './sidekick-paths.js'
```

- [ ] **Step 5: Run test to verify it passes**

Run: `pnpm --filter @sidekick/core test -- sidekick-paths`
Expected: PASS (3 tests).

- [ ] **Step 6: Commit**

```bash
git add packages/sidekick-core/src/sidekick-paths.ts packages/sidekick-core/src/__tests__/sidekick-paths.test.ts packages/sidekick-core/src/index.ts
git commit -m "feat(core): add projectStateDir/userSidekickRoot path helpers"
```

---

### Task 2: Redirect `PathResolver` project-scope base (the chokepoint)

This is the tracer bullet: it redirects all 9 project-scope `StateService` sites at once. User scope (`stateDir: ''`) is untouched.

**Files:**
- Modify: `packages/sidekick-core/src/state/path-resolver.ts:18-20`
- Test: `packages/sidekick-core/src/__tests__/sidekick-paths.test.ts` (extend) or a new `path-resolver.test.ts`

- [ ] **Step 1: Write the failing test**

Append to `packages/sidekick-core/src/__tests__/sidekick-paths.test.ts`:

```typescript
import { PathResolver } from '../state/path-resolver.js'

describe('PathResolver state redirect', () => {
  const projectRoot = '/Users/scott/proj'
  const stateRoot = projectStateDir(projectRoot)

  it('project scope (default stateDir) redirects to ~/.sidekick/projects/<id>', () => {
    const r = new PathResolver(projectRoot)
    expect(r.rootDir()).toBe(stateRoot)
    expect(r.sessionsDir()).toBe(join(stateRoot, 'sessions'))
    expect(r.globalStateDir()).toBe(join(stateRoot, 'state'))
    expect(r.logsDir()).toBe(join(stateRoot, 'logs'))
  })

  it("user scope (stateDir '') keeps the absolute base unchanged", () => {
    const userRoot = userSidekickRoot()
    const r = new PathResolver(userRoot, '')
    expect(r.rootDir()).toBe(userRoot)
    expect(r.sessionsDir()).toBe(join(userRoot, 'sessions'))
  })
})
```

> Note: `PathResolver` is not exported from the package index (internal). Import it by relative path as shown.

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm --filter @sidekick/core test -- sidekick-paths`
Expected: FAIL — `rootDir()` returns `/Users/scott/proj/.sidekick`, not the redirected root.

- [ ] **Step 3: Implement the redirect**

In `packages/sidekick-core/src/state/path-resolver.ts`, add the import and change the constructor:

```typescript
import { join } from 'node:path'
import { projectStateDir } from '../sidekick-paths.js'
```

```typescript
  constructor(projectRoot: string, stateDir = '.sidekick') {
    // stateDir '' is the user-scope sentinel: projectRoot is already an absolute
    // state root (e.g. ~/.sidekick), so use it as-is. Otherwise (project scope)
    // runtime state lives under the user home, keyed by encoded project path.
    this.stateBase = stateDir === '' ? projectRoot : projectStateDir(projectRoot)
  }
```

- [ ] **Step 4: Run test to verify it passes**

Run: `pnpm --filter @sidekick/core test -- sidekick-paths`
Expected: PASS.

- [ ] **Step 5: Fix fallout in existing core tests**

Find tests that hardcoded the old location:

Run: `grep -rn "\.sidekick/sessions\|\.sidekick/state\|\.sidekick/logs\|'\.sidekick'" packages/sidekick-core/src/__tests__ packages/sidekick-core/src/state`
For each assertion that expected `<projectRoot>/.sidekick/...` for **project-scope** state, update it to `projectStateDir(projectRoot)/...`. Leave **user-scope** (`stateDir: ''`) assertions alone.

Run: `pnpm --filter @sidekick/core test -- state-service path-resolver`
Expected: PASS after updates.

- [ ] **Step 6: Commit**

```bash
git add packages/sidekick-core/src/state/path-resolver.ts packages/sidekick-core/src/__tests__/sidekick-paths.test.ts packages/sidekick-core/src/**/__tests__
git commit -m "refactor(core): redirect project-scope state to ~/.sidekick/projects/<id>"
```

---

### Task 3: Redirect daemon pid/token/lock in `transport.ts`

The Unix socket (`getSocketPath`) and the user registry (`getUserPidPath`, `getUserDaemonsDir`) do **not** change.

**Files:**
- Modify: `packages/sidekick-core/src/ipc/transport.ts:72-86`
- Test: `packages/sidekick-core/src/ipc/__tests__/transport.test.ts` (create if absent)

- [ ] **Step 1: Write the failing test** (`dangerouslyDisableSandbox: true` to run)

```typescript
// packages/sidekick-core/src/ipc/__tests__/transport.test.ts
import { describe, it, expect } from 'vitest'
import { join } from 'node:path'
import os from 'node:os'
import { getTokenPath, getPidPath, getLockPath, getSocketPath } from '../transport.js'
import { projectStateDir } from '../../sidekick-paths.js'

describe('transport paths after state split', () => {
  const projectDir = '/Users/scott/proj'
  const stateRoot = projectStateDir(projectDir)

  it('token/pid/lock live in the project state dir', () => {
    expect(getTokenPath(projectDir)).toBe(join(stateRoot, 'sidekickd.token'))
    expect(getPidPath(projectDir)).toBe(join(stateRoot, 'sidekickd.pid'))
    expect(getLockPath(projectDir)).toBe(join(stateRoot, 'sidekickd.lock'))
  })

  it('socket path is unchanged (still hashed, under tmp/xdg, never .sidekick)', () => {
    const sock = getSocketPath(projectDir)
    expect(sock).not.toContain('.sidekick')
    if (os.platform() !== 'win32') expect(sock.startsWith(os.tmpdir()) || sock.includes('sidekick-')).toBe(true)
  })
})
```

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm --filter @sidekick/core test -- transport` (sandbox disabled)
Expected: FAIL — token/pid/lock still resolve under `<projectDir>/.sidekick`.

- [ ] **Step 3: Implement**

In `packages/sidekick-core/src/ipc/transport.ts`, add the import and repoint the three functions:

```typescript
import { projectStateDir } from '../sidekick-paths.js'
```

```typescript
export function getTokenPath(projectDir: string): string {
  return path.join(projectStateDir(projectDir), 'sidekickd.token')
}

export function getPidPath(projectDir: string): string {
  return path.join(projectStateDir(projectDir), 'sidekickd.pid')
}

export function getLockPath(projectDir: string): string {
  return path.join(projectStateDir(projectDir), 'sidekickd.lock')
}
```

Also update the stale doc-comment above `getTokenPath` (drop the `.sidekick/sidekick*.token` gitignore reference; the token now lives under the user-scoped state dir and is never in the project tree).

- [ ] **Step 4: Run test to verify it passes**

Run: `pnpm --filter @sidekick/core test -- transport daemon-client` (sandbox disabled)
Expected: PASS. Fix any daemon-client test that hardcoded the old pid/token location.

- [ ] **Step 5: Commit**

```bash
git add packages/sidekick-core/src/ipc/transport.ts packages/sidekick-core/src/ipc/__tests__/transport.test.ts
git commit -m "refactor(core): move daemon pid/token/lock to project state dir"
```

---

### Task 3b: Fix `uninstall.ts` hardcoded state/daemon paths

`uninstall.ts` removes project transient data and detects daemon/config from `<projectDir>/.sidekick/...`. After the move it would miss all of it. Redirect every project STATE path; user-scope paths and config paths (`.env`, gitignore) stay.

**Files:**
- Modify: `packages/sidekick-cli/src/commands/uninstall.ts`
- Test: `packages/sidekick-cli/src/commands/__tests__/uninstall.test.ts`

- [ ] **Step 1: RED** — update uninstall tests to expect the redirected locations (import `projectStateDir`, `getPidPath`/`getTokenPath`/`getLockPath` from `@sidekick/core`).
- [ ] **Step 2: Implement** — in Step-6 "Remove transient data":
  - `:195-197` logs/sessions/state → `join(projectStateDir(projectDir), 'logs'|'sessions'|'state')`
  - `:199-207` pid/token/lock → `getPidPath(projectDir)` / `getTokenPath(projectDir)` / `getLockPath(projectDir)`
  - add removal of `join(projectStateDir(projectDir), PROJECT_STATUS_FILENAME)` (setup-status moved in Task 6; `removeFile` no-ops if absent)
  - `:365` daemon detection → `getPidPath(projectDir)`
  - `:158,163,271` project setup-status detection → `join(projectStateDir(projectDir), PROJECT_STATUS_FILENAME)`
  Leave `userHome/.sidekick/...` (`:175,178,210,211`) and config/.env/gitignore paths unchanged. Preserve per-artifact reporting labels (tests assert them).
- [ ] **Step 3: GREEN** — `pnpm --filter @sidekick/cli test -- uninstall`; fix assertions, do not weaken.
- [ ] **Step 4: Commit** — `refactor(cli): redirect uninstall to project state dir for transient data`

---

### Task 4: Redirect the direct-join bypass sites (core + cli + daemon)

Multiple sites build state paths via literal `join(projectRoot, '.sidekick', ...)`, bypassing `PathResolver`. The sweep (Task 2 review) found **more than the original two**. Redirect all of them, and make the CLI no-project case user-scoped.

**Files:**
- Modify: `packages/sidekick-cli/src/runtime.ts:95` (CLI **log** path), `:211` (sessions), `:234-237` (no-project StateService)
- Modify: `packages/sidekick-daemon/src/daemon.ts:164` (daemon **log dir**), `:188` (sessions)
- Modify: `packages/sidekick-core/src/state/state-journal.ts:100` (`state-history.jsonl`)

Each: `join(projectRoot, '.sidekick', X)` → `join(projectStateDir(projectRoot), X)`. The user-scope fallbacks (`join(homedir(), '.sidekick', ...)`) STAY. Import `projectStateDir`/`userSidekickRoot` from `@sidekick/core` (cli/daemon) or `../sidekick-paths.js` (core). Add/adjust focused tests asserting each redirected path (e.g. `getLogFilePath`, `state-journal` path, session-log-writer sessionsDir). Run `pnpm --filter @sidekick/cli test -- runtime`, `pnpm --filter @sidekick/daemon test -- daemon-session-flow` (sandbox disabled), `pnpm --filter @sidekick/core test -- state-journal`. Commit: `refactor(cli,daemon,core): redirect direct .sidekick state joins to project state dir`.

The detailed session/no-project steps below remain; apply the same redirect to the log paths and state-journal.

- [ ] **Step 1: Write the failing test (daemon session-log path)**

Add to `packages/sidekick-daemon/src/__tests__/daemon-session-flow.test.ts` (or a focused new test) an assertion that the session log writer targets the redirected sessions dir. If the writer's `sessionsDir` is not observable, assert via `stateService.sessionsDir()` equality instead:

```typescript
import { projectStateDir } from '@sidekick/core'
// ...
it('daemon session logs use the redirected state dir', () => {
  expect(daemon['sessionLogWriter']['sessionsDir'] ?? daemon['stateService'].sessionsDir())
    .toBe(`${projectStateDir(projectDir)}/sessions`)
})
```

- [ ] **Step 2: Run to verify it fails**

Run: `pnpm --filter @sidekick/daemon test -- daemon-session-flow` (sandbox disabled)
Expected: FAIL — points at `<projectDir>/.sidekick/sessions`.

- [ ] **Step 3: Implement — daemon.ts:187-194**

```typescript
import { projectStateDir } from '@sidekick/core'
```

```typescript
    // Initialize per-session log writer for session-scoped log files
    const sessionsDir = path.join(projectStateDir(projectDir), 'sessions')
    this.sessionLogWriter = new SessionLogWriter({
      sessionsDir,
      maxHandles: 10,
      idleTimeoutMs: 30 * 60 * 1000,
    })
```

- [ ] **Step 4: Implement — runtime.ts:210-212 and 234-237**

```typescript
import { projectStateDir, userSidekickRoot } from '@sidekick/core'
```

Sessions direct join (210-212):

```typescript
  const sessionsDir = projectRoot
    ? join(projectStateDir(projectRoot), 'sessions')
    : join(userSidekickRoot(), 'sessions')
```

No-project StateService (234-237) — use user scope so no-project state lands at `~/.sidekick`, matching spec §4:

```typescript
  // Create StateService for CLI state operations.
  // With a project: state is redirected to ~/.sidekick/projects/<id> via PathResolver.
  // Without a project: user scope (base ~/.sidekick, stateDir '').
  const stateService = projectRoot
    ? new StateService(projectRoot, { logger })
    : new StateService(userSidekickRoot(), { stateDir: '', logger })
```

(Removes the `~/.claude` fallback base; the `homedir`/`join` imports remain used by other code — verify with the typecheck in Step 6.)

- [ ] **Step 5: Run tests**

Run: `pnpm --filter @sidekick/daemon test -- daemon-session-flow` and `pnpm --filter @sidekick/cli test -- runtime` (sandbox disabled)
Expected: PASS.

- [ ] **Step 6: Commit**

```bash
git add packages/sidekick-cli/src/runtime.ts packages/sidekick-daemon/src/daemon.ts packages/sidekick-daemon/src/__tests__/daemon-session-flow.test.ts
git commit -m "refactor(cli,daemon): redirect direct sessions joins to project state dir"
```

---

### Task 4b: Redirect `daemon-health.ts` direct state join

`daemon-health.ts` builds `join(projectDir, '.sidekick', 'state', 'daemon-health.json')` directly (a third bypass of `PathResolver`, not in the original dossier). `daemon-health.json` is runtime state and must move with `state/`; otherwise `.sidekick/` is not config-only and the file becomes un-ignored after Task 7's gitignore trim. Both reader (`readDaemonHealth`, used by `statusline-service.ts:434`) and writer (`updateDaemonHealth`) route through `healthFilePath`, so one change moves both.

**Files:**
- Modify: `packages/sidekick-core/src/daemon-health.ts:21-24`
- Test: `packages/sidekick-core/src/__tests__/daemon-health.test.ts`

- [ ] **Step 1: Update the failing test**

In `daemon-health.test.ts`, change the expected health-file location from `<projectDir>/.sidekick/state/daemon-health.json` to the redirected path:

```typescript
import { projectStateDir } from '../sidekick-paths.js'
// expected path:
join(projectStateDir(projectDir), 'state', 'daemon-health.json')
```

- [ ] **Step 2: Run to verify it fails**

Run: `pnpm --filter @sidekick/core test -- daemon-health`
Expected: FAIL — still resolves under `<projectDir>/.sidekick/state`.

- [ ] **Step 3: Implement**

In `daemon-health.ts` add `import { projectStateDir } from './sidekick-paths.js'` (match the file's existing import-extension style) and change only `healthFilePath`:

```typescript
/** Path to the daemon health state file (project runtime state, user-scoped). */
function healthFilePath(projectDir: string): string {
  return join(projectStateDir(projectDir), 'state', 'daemon-health.json')
}
```

- [ ] **Step 4: Run to verify it passes**

Run: `pnpm --filter @sidekick/core test -- daemon-health statusline` (and the feature-statusline suite if it asserts health paths)
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/sidekick-core/src/daemon-health.ts packages/sidekick-core/src/__tests__/daemon-health.test.ts
git commit -m "refactor(core): move daemon-health.json to project state dir"
```

---

### Task 4c: Redirect the UI server state reads

The monitoring UI server reads project state from `<projectDir>/.sidekick/{sessions,logs,state}`. After the move it reads an empty location and the UI goes blind. The UI already resolves the real project path (via the registry `entry.path`), so redirect each read to `projectStateDir(projectDir)`.

**Files:**
- Modify: `packages/sidekick-ui/server/utils.ts:53`, `sessions-api.ts:168`, `state-snapshots-api.ts:52,148`, `transcript-api.ts:501`, `timeline-api.ts:258-259`
- Test: the server's existing API tests / handlers tests

- [ ] **Step 1: RED** — update/add tests asserting the server resolves `projectStateDir(projectDir)/...` for sessions/logs/state.
- [ ] **Step 2: Implement** — `join(projectDir, '.sidekick', X)` → `join(projectStateDir(projectDir), X)` at each site; import `projectStateDir` from `@sidekick/core` (confirm sidekick-ui depends on @sidekick/core; it consumes the registry from there already). The aggregate-logs vs per-session-logs split in `timeline-api.ts` is preserved, just rebased onto `projectStateDir`.
- [ ] **Step 3: GREEN** — `pnpm --filter @sidekick/ui test` (and `pnpm --filter @sidekick/ui build`).
- [ ] **Step 4: Commit** — `refactor(ui): read project state from project state dir`

---

### Task 4d: Unify the path encoder + harden registry `prune()`

State now shares the registry's per-project dir. (a) Collapse the two identical encoders to one. (b) Harden `prune()` so it never deletes a directory that holds state but lacks a valid `registry.json`.

**Files:**
- Modify: `packages/sidekick-core/src/project-registry.ts` (encoder + `prune()`)
- Modify: `packages/sidekick-core/src/sidekick-paths.ts` (ensure one shared encoder)
- Test: `packages/sidekick-core/src/__tests__/project-registry.test.ts`

- [ ] **Step 1: Unify the encoder** — `encodeProjectDir` and `encodeProjectPath` are byte-identical. Keep ONE canonical (`encodeProjectPath` in `claude-paths.ts`); make `project-registry.ts` import it (alias `export const encodeProjectDir = encodeProjectPath` if other modules import that name — grep first: `grep -rn "encodeProjectDir" packages --include="*.ts" | grep -v /dist/`). Confirm `projectStateDir(path)` equals `join(registryRoot, encodeProjectDir(path))` when `registryRoot = userSidekickRoot()/projects`.
- [ ] **Step 2: RED — harden prune** — add a test: a dir containing `sessions/` (state) with a MISSING or CORRUPT `registry.json` is NOT removed by `prune()`. Keep existing tests for valid-entry path-missing / age-exceeded removal (those still delete).
- [ ] **Step 3: GREEN** — in `prune()`, change the unreadable-`registry.json` branch from `await fs.rm(entryDir, …)` to skip (leave the dir; it may hold live state). Path-missing and age-exceeded removal (with a valid parsed entry) are retained.
- [ ] **Step 4: Run** — `pnpm --filter @sidekick/core test -- project-registry`; PASS.
- [ ] **Step 5: Commit** — `refactor(core): unify project-path encoder; harden registry prune against state loss`

---

### Task 4e: Repair cross-package chokepoint test fallout

Task 2's `PathResolver` redirect changed where every `StateService` consumer reads/writes state, but only `@sidekick/core` test fixtures were updated. Other packages' fixtures still write to `<tmpDir>/.sidekick/{sessions,state,logs}` while production reads `projectStateDir(tmpDir)`. Failing: `@sidekick/daemon` (context-metrics-service, daemon-heartbeat, daemon-heartbeat-flow, reminder-consumed), `@sidekick/feature-statusline` (statusline.test.ts), `@sidekick/cli` (sessions.test.ts) — ~61 tests.

**Fix pattern** (per the ipc-service/daemon-client precedent from Task 3): in each failing test, mock `os.homedir()` to a temp dir in `beforeEach`, and compute fixture paths via `projectStateDir(projectDir)` (so they resolve under the mocked temp home) instead of `join(projectDir, '.sidekick', ...)`. Also update `testing-fixtures/src/mocks/MockStateService.ts` to derive from `projectStateDir(projectRoot)` (this subsumes Task 10 Step 1b).

**CRITICAL:** distinguish fixture fallout from a real production bug. If a test fails because PRODUCTION code still reads `<projectDir>/.sidekick/<state>` (a direct join not yet redirected), fix the SOURCE (redirect via `projectStateDir`), do NOT change the fixture to match the old path. Only adjust fixtures when production already reads the redirected location.

- [ ] **Step 1** — update `MockStateService` to `projectStateDir` scheme; run `pnpm --filter @sidekick/testing-fixtures test`.
- [ ] **Step 2** — repair daemon fixtures (4 files), `pnpm --filter @sidekick/daemon test` green (sandbox disabled).
- [ ] **Step 3** — repair `feature-statusline` statusline.test.ts, `pnpm --filter @sidekick/feature-statusline test` green.
- [ ] **Step 4** — repair `cli` sessions.test.ts, `pnpm --filter @sidekick/cli test` green.
- [ ] **Step 5** — `pnpm -r test` (sandbox disabled) fully green; commit `test: repair cross-package fixtures for project state-dir redirect`.

---

### Task 5: Decouple `RuntimePaths.projectConfigDir` from the state root

`projectConfigDir` must stay config-scope (`<projectRoot>/.sidekick`). Add an explicit `projectStateDir` field for consumers that need state.

**Files:**
- Modify: `packages/types/src/paths.ts:12-19`
- Modify: `packages/sidekick-cli/src/context.ts:41-45`
- Modify: `packages/sidekick-daemon/src/daemon.ts` (RuntimePaths builds at :829, :1133, :1216, :1348, :1513)

- [ ] **Step 1: Extend the type**

`packages/types/src/paths.ts`:

```typescript
export interface RuntimePaths {
  /** Project root directory (if in project context) */
  projectDir?: string
  /** User config directory (~/.sidekick) */
  userConfigDir: string
  /** Project config directory (<projectRoot>/.sidekick) — committable config */
  projectConfigDir?: string
  /** Project runtime-state directory (~/.sidekick/projects/<id>) */
  projectStateDir?: string
}
```

- [ ] **Step 2: Verify no consumer relied on `projectConfigDir` meaning the state dir**

Run: `grep -rn "\.projectConfigDir\|paths\.projectConfigDir" packages --include="*.ts" | grep -v "/dist/"`
For each read site, confirm it wants config (yaml/assets), not state. If any wants state, switch it to `paths.projectStateDir`. Record findings in the commit body.

- [ ] **Step 3: Update CLI context.ts:41-45**

```typescript
  const paths: RuntimePaths = {
    projectDir: projectRoot,
    userConfigDir: join(homedir(), '.sidekick'),
    projectConfigDir: join(projectRoot, '.sidekick'),
    projectStateDir: projectStateDir(projectRoot),
  }
```

Add `import { projectStateDir } from '@sidekick/core'` (the `join`/`homedir` imports already exist).

- [ ] **Step 4: Update the 5 daemon RuntimePaths builds**

At each site (:829, :1133, :1216, :1348, :1513), change `projectConfigDir` from `this.stateService.rootDir()` to the config literal, and add `projectStateDir`:

```typescript
    const paths: RuntimePaths = {
      // ...existing projectDir/userConfigDir lines...
      userConfigDir: this.userStateService.rootDir(),
      projectConfigDir: path.join(this.projectDir, '.sidekick'),
      projectStateDir: this.stateService.rootDir(),
    }
```

> `this.projectDir` is the daemon's stored project root. Confirm the field name with `grep -n "this.projectDir\|private.*projectDir" packages/sidekick-daemon/src/daemon.ts` and use the actual identifier.

- [ ] **Step 5: Run tests + typecheck**

Run: `pnpm --filter @sidekick/types build && pnpm --filter @sidekick/daemon test && pnpm --filter @sidekick/cli test` (sandbox disabled for daemon)
Expected: PASS.

- [ ] **Step 6: Commit**

```bash
git add packages/types/src/paths.ts packages/sidekick-cli/src/context.ts packages/sidekick-daemon/src/daemon.ts
git commit -m "refactor: decouple RuntimePaths.projectConfigDir from state root; add projectStateDir"
```

---

### Task 6: Move project `setup-status.json` to the state dir

**Files:**
- Modify: `packages/sidekick-core/src/setup-status-service.ts:81-89`
- Test: `packages/sidekick-core/src/__tests__/setup-status-service.test.ts`

- [ ] **Step 1: Write the failing test**

```typescript
import { projectStateDir } from '../sidekick-paths.js'
// ...
it('project status file lives in the project state dir, not .sidekick', () => {
  const svc = new SetupStatusService('/Users/scott/proj', { homeDir: os.homedir() })
  // projectStatusPath is private; assert via a public read/write target or expose a getter for the test.
  expect(svc['projectStatusPath']).toBe(join(projectStateDir('/Users/scott/proj'), 'setup-status.json'))
})
```

- [ ] **Step 2: Run to verify it fails**

Run: `pnpm --filter @sidekick/core test -- setup-status-service`
Expected: FAIL — still `<projectDir>/.sidekick/setup-status.json`.

- [ ] **Step 3: Implement**

In `setup-status-service.ts` add `import { projectStateDir } from './sidekick-paths.js'` and change only the project getter (the user getter stays):

```typescript
  private get projectStatusPath(): string {
    return path.join(projectStateDir(this.projectDir), PROJECT_STATUS_FILENAME)
  }
```

- [ ] **Step 4: Run to verify it passes**

Run: `pnpm --filter @sidekick/core test -- setup-status-service`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/sidekick-core/src/setup-status-service.ts packages/sidekick-core/src/__tests__/setup-status-service.test.ts
git commit -m "refactor(core): move project setup-status.json to project state dir"
```

---

### Task 7: Trim the gitignore managed section

After the move, `logs/`, `sessions/`, `state/`, `setup-status.json`, `sidekick*.pid`, `sidekick*.token` no longer exist under `<projectRoot>/.sidekick/`. Keep only secrets/overrides.

**Files:**
- Modify: `packages/sidekick-core/src/gitignore.ts:20-31`
- Test: gitignore test file (find with `grep -rln "GITIGNORE_ENTRIES\|installGitignoreSection" packages/sidekick-core/src/__tests__`)

- [ ] **Step 1: Update the failing test**

Change the expected entries assertion to the trimmed set:

```typescript
expect(GITIGNORE_ENTRIES).toEqual(['.env', '.env.local', '*.local.yaml'])
```

- [ ] **Step 2: Run to verify it fails**

Run: `pnpm --filter @sidekick/core test -- gitignore`
Expected: FAIL — list still contains the moved-out entries.

- [ ] **Step 3: Implement**

```typescript
// Entries written to .sidekick/.gitignore (relative paths — apply within .sidekick/)
// Runtime state (logs/, sessions/, state/, setup-status.json, pid/token) now lives
// under ~/.sidekick/projects/<id>/, so only secrets/local overrides remain ignored.
export const GITIGNORE_ENTRIES = [
  '.env',
  '.env.local',
  '*.local.yaml',
]
```

- [ ] **Step 4: Run to verify it passes**

Run: `pnpm --filter @sidekick/core test -- gitignore`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/sidekick-core/src/gitignore.ts packages/sidekick-core/src/__tests__
git commit -m "refactor(core): trim .sidekick gitignore to config-only after state move"
```

---

### Task 8: Doctor legacy-state cleanup module (with live-daemon safety gate)

Pure logic module, fully unit-testable. Wired into `doctor.ts` in Task 9.

**Files:**
- Create: `packages/sidekick-cli/src/commands/setup/legacy-state-cleanup.ts`
- Create: `packages/sidekick-cli/src/commands/setup/__tests__/legacy-state-cleanup.test.ts`

- [ ] **Step 1: Write failing tests**

```typescript
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mkdtemp, mkdir, writeFile, rm, readdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { detectLegacyState, cleanLegacyState, isLegacyDaemonAlive } from '../legacy-state-cleanup.js'

async function seedLegacy(root: string) {
  const sk = join(root, '.sidekick')
  await mkdir(join(sk, 'sessions'), { recursive: true })
  await mkdir(join(sk, 'state'), { recursive: true })
  await mkdir(join(sk, 'logs'), { recursive: true })
  await writeFile(join(sk, 'core.yaml'), 'logging: {}\n') // config — must NOT be removed
  await writeFile(join(sk, 'setup-status.json'), '{}')
  return sk
}

describe('legacy-state-cleanup', () => {
  let root: string
  beforeEach(async () => { root = await mkdtemp(join(tmpdir(), 'sk-legacy-')) })
  afterEach(async () => { await rm(root, { recursive: true, force: true }) })

  it('detects leftover legacy state entries (not config)', async () => {
    await seedLegacy(root)
    const found = await detectLegacyState(root)
    expect(found.sort()).toEqual(['logs', 'sessions', 'setup-status.json', 'state'].sort())
  })

  it('cleanLegacyState removes state, preserves config (gate passes: no pid)', async () => {
    const sk = await seedLegacy(root)
    const res = await cleanLegacyState(root)
    expect(res.refused).toBe(false)
    const left = await readdir(sk)
    expect(left).toContain('core.yaml')
    expect(left).not.toContain('sessions')
    expect(left).not.toContain('setup-status.json')
  })

  it('REFUSES removal when a legacy daemon is alive', async () => {
    const sk = await seedLegacy(root)
    await writeFile(join(sk, 'sidekickd.pid'), String(process.pid)) // this process IS alive
    const res = await cleanLegacyState(root)
    expect(res.refused).toBe(true)
    expect(res.reason).toMatch(/daemon/i)
    expect(await readdir(sk)).toContain('sessions') // nothing deleted
  })

  it('proceeds when legacy pid is stale (dead process)', async () => {
    const sk = await seedLegacy(root)
    await writeFile(join(sk, 'sidekickd.pid'), '999999') // not a live pid
    const res = await cleanLegacyState(root)
    expect(res.refused).toBe(false)
    expect(await readdir(sk)).not.toContain('sessions')
  })

  it('is idempotent — second run finds nothing and removes nothing', async () => {
    await seedLegacy(root)
    await cleanLegacyState(root)
    const res2 = await cleanLegacyState(root)
    expect(res2.removed).toEqual([])
    expect(res2.refused).toBe(false)
  })
})
```

- [ ] **Step 2: Run to verify it fails**

Run: `pnpm --filter @sidekick/cli test -- legacy-state-cleanup`
Expected: FAIL — module missing.

- [ ] **Step 3: Implement**

```typescript
// packages/sidekick-cli/src/commands/setup/legacy-state-cleanup.ts
/**
 * Detect and remove pre-split runtime state left under <projectRoot>/.sidekick/.
 * Runtime state now lives in ~/.sidekick/projects/<id>/; only config remains here.
 *
 * Safety gate: never delete while a pre-upgrade daemon may still be using the
 * legacy pid/lock/token under <projectRoot>/.sidekick/.
 */
import { join } from 'node:path'
import { readFile, rm, stat } from 'node:fs/promises'

/** State entries that the split moves out of <projectRoot>/.sidekick/. */
const LEGACY_STATE_ENTRIES = [
  'sessions',
  'state',
  'logs',
  'setup-status.json',
  'sidekickd.pid',
  'sidekickd.token',
  'sidekickd.lock',
] as const

async function exists(p: string): Promise<boolean> {
  try { await stat(p); return true } catch { return false }
}

/** Check whether the LEGACY (<projectRoot>/.sidekick) daemon pid is a live process. */
export async function isLegacyDaemonAlive(projectDir: string): Promise<boolean> {
  const legacyPid = join(projectDir, '.sidekick', 'sidekickd.pid')
  try {
    const pid = parseInt(await readFile(legacyPid, 'utf-8'), 10)
    if (!Number.isInteger(pid) || pid <= 0) return false
    process.kill(pid, 0) // throws if the process does not exist
    return true
  } catch {
    return false
  }
}

/** Return the legacy state entries present under <projectRoot>/.sidekick/. */
export async function detectLegacyState(projectDir: string): Promise<string[]> {
  const sk = join(projectDir, '.sidekick')
  const present: string[] = []
  for (const entry of LEGACY_STATE_ENTRIES) {
    if (await exists(join(sk, entry))) present.push(entry)
  }
  return present
}

export interface CleanLegacyStateResult {
  removed: string[]
  refused: boolean
  reason?: string
}

/**
 * Remove legacy state entries. Refuses (removes nothing) if a legacy daemon is alive.
 * Idempotent: returns removed: [] when nothing is present.
 */
export async function cleanLegacyState(projectDir: string): Promise<CleanLegacyStateResult> {
  const present = await detectLegacyState(projectDir)
  if (present.length === 0) return { removed: [], refused: false }

  if (await isLegacyDaemonAlive(projectDir)) {
    return {
      removed: [],
      refused: true,
      reason:
        'A pre-upgrade Sidekick daemon is still running against the old paths. ' +
        "Stop it first ('sidekick daemon stop' or 'sidekick daemon kill'), then re-run.",
    }
  }

  const sk = join(projectDir, '.sidekick')
  const removed: string[] = []
  for (const entry of present) {
    await rm(join(sk, entry), { recursive: true, force: true })
    removed.push(entry)
  }
  return { removed, refused: false }
}
```

- [ ] **Step 4: Run to verify it passes**

Run: `pnpm --filter @sidekick/cli test -- legacy-state-cleanup`
Expected: PASS (6 tests).

- [ ] **Step 5: Commit**

```bash
git add packages/sidekick-cli/src/commands/setup/legacy-state-cleanup.ts packages/sidekick-cli/src/commands/setup/__tests__/legacy-state-cleanup.test.ts
git commit -m "feat(cli): legacy .sidekick state cleanup with live-daemon safety gate"
```

---

### Task 9: Wire cleanup into `sidekick doctor`

Mirror the existing check pattern (dossier §7): add the name, a `shouldRun` report block, and a `shouldFix` block; thread one result var through `runDoctorFixes`.

**Files:**
- Modify: `packages/sidekick-cli/src/commands/setup/doctor.ts` (`DOCTOR_CHECK_NAMES` :49, `runDoctor` report, fixes dispatch :560/:578, `runDoctorFixes` :188 + context object)
- Test: `packages/sidekick-cli/src/commands/setup/__tests__/doctor.test.ts` (find the real test path with `grep -rln "runDoctor" packages/sidekick-cli/src`)

- [ ] **Step 1: Write failing test**

Add a doctor test that seeds legacy state in a temp project, runs `runDoctor(projectDir, logger, stdout, { only: 'legacy-state', fix: true })`, and asserts the state dirs are gone but `core.yaml` remains, and that with a live pid it reports refusal.

- [ ] **Step 2: Run to verify it fails**

Run: `pnpm --filter @sidekick/cli test -- doctor` → FAIL (`legacy-state` not a valid `--only` value / no cleanup performed).

- [ ] **Step 3: Implement**

Add `'legacy-state'` to `DOCTOR_CHECK_NAMES`. In `runDoctor`, add a report block mirroring the zombies/gitignore pattern:

```typescript
  // Legacy state cleanup check
  let legacyState: string[] = []
  if (shouldRun('legacy-state')) {
    promises.push(
      detectLegacyState(projectDir)
        .then((found) => {
          legacyState = found
          const icon = found.length === 0 ? '✓' : '⚠'
          const label =
            found.length === 0
              ? 'none — .sidekick is config-only'
              : `${found.length} legacy state entr${found.length === 1 ? 'y' : 'ies'} in .sidekick (run sidekick doctor --fix --only=legacy-state)`
          stdout.write(`${icon} Legacy State: ${label}\n`)
        })
        .catch((err: unknown) => {
          stdout.write(`⚠ Legacy State: could not read — ${(err as Error).message}\n`)
        })
    )
  }
```

Thread `legacyState` into both `runDoctorFixes` call-sites (full + filtered) via the `context` object, extend the `context` type in `runDoctorFixes`, and add the fix block:

```typescript
  // Fix: Legacy state cleanup (gated on no live legacy daemon)
  if (shouldFix('legacy-state')) {
    const res = await cleanLegacyState(projectDir)
    if (res.refused) {
      stdout.write(`Fixing: Legacy State\n  ⚠ Skipped — ${res.reason}\n`)
      unfixable.push('legacy-state')
    } else if (res.removed.length > 0) {
      stdout.write(`Fixing: Legacy State\n  ✓ Removed ${res.removed.join(', ')}\n`)
      fixedCount++
    }
  }
```

Add the import: `import { detectLegacyState, cleanLegacyState } from './legacy-state-cleanup.js'`. Include `legacy-state` in the "healthy" determination so `--fix` triggers when entries are present (mirror how `gitignore`/`zombies` feed `isHealthy`).

- [ ] **Step 4: Run to verify it passes**

Run: `pnpm --filter @sidekick/cli test -- doctor` → PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/sidekick-cli/src/commands/setup/doctor.ts packages/sidekick-cli/src/commands/setup/__tests__
git commit -m "feat(cli): doctor --fix --only=legacy-state removes pre-split .sidekick state"
```

---

### Task 10: Sweep for remaining `.sidekick` state joins + dev-mode clean

Catch any state-path literal not covered above (e.g. dev-mode clean at `dev-mode.ts:187`).

**Files:**
- Inspect/Modify: `packages/sidekick-cli/src/commands/dev-mode.ts` and any grep hits.

- [ ] **Step 1: Grep for state-path literals**

Run:
```bash
grep -rn "'\.sidekick'\|\"\.sidekick\"\|\.sidekick/sessions\|\.sidekick/state\|\.sidekick/logs\|\.sidekick/sidekickd" packages --include="*.ts" | grep -v "/dist/" | grep -v "__tests__"
```
Expected remaining hits are CONFIG-scope only: `setup-status-service.ts` user getter, `gitignore.ts` (`.sidekick/.gitignore`), `context.ts` `projectConfigDir`, `assets.ts`/`persona-loader.ts`/`config*.ts` (assets/personas/yaml/.env), `transport.ts` `getUserDaemonsDir`. Any **state** hit (sessions/state/logs/sidekickd/daemon-health/state-history) must be redirected via `projectStateDir`.

Also check the config-value vector (not a `.sidekick` literal): `grep -rn "paths\.state\|core\.paths" packages --include="*.ts" | grep -v /dist/`. If any production code builds a state path from `config.core.paths.state` (default `.sidekick`) by joining it under `projectRoot`, it bypasses the chokepoint and must be redirected too. The test fixtures (`MockConfigService`, `config.factory`) that set `paths: { state: '.sidekick' }` are config defaults — leave them unless they feed a project-scope state join.

- [ ] **Step 1b: Update `MockStateService` fake to match the real path scheme**

`packages/testing-fixtures/src/mocks/MockStateService.ts` hardcodes `${projectRoot}/.sidekick/...` for `rootDir`/`sessionsDir`/`globalStatePath`/`sessionStatePath`/`sessionRootDir`/`logsDir`. After the redirect the real `StateService` returns `projectStateDir(projectRoot)/...` for project scope, so the fake is now unfaithful. Update the mock to derive its base from `projectStateDir(this.projectRoot)` (import from `@sidekick/core`), keeping the same sub-path structure (`sessions/`, `state/`, `logs/`). Run the suites that use the mock (`transcript-service`, `transcript-handler-integration`) and confirm still green.

- [ ] **Step 2: Inspect dev-mode clean**

Run: `grep -n "cleanStateFolder\|stateDir\|\.sidekick" packages/sidekick-cli/src/commands/dev-mode.ts`
Determine where `dev-mode clean`/`clean-all` derives its target dir. If it cleans `<projectRoot>/.sidekick/<state>`, redirect it to `projectStateDir(projectRoot)` (or have it call `StateService(...).rootDir()`). If it already routes through `StateService`, no change.

- [ ] **Step 3: Fix + test any hits**

For each redirect, add/adjust a focused test asserting the new target, then implement.

Run: `pnpm --filter @sidekick/cli test -- dev-mode`
Expected: PASS.

- [ ] **Step 4: Commit**

```bash
git add packages/sidekick-cli/src/commands/dev-mode.ts packages/sidekick-cli/src/commands/__tests__
git commit -m "refactor(cli): redirect dev-mode clean + residual state joins to project state dir"
```

---

### Task 11: Documentation

**Files:**
- Modify: `docs/design/CONFIG-SYSTEM.md`, `docs/design/DAEMON.md`

- [ ] **Step 1: Update docs**

In `CONFIG-SYSTEM.md`, document the two-location model: `<projectRoot>/.sidekick/` = committable config; `~/.sidekick/projects/<encoded-id>/` = runtime state (sessions, state, logs, daemon pid/token/lock, setup-status). In `DAEMON.md`, update the pid/token/lock location and note the socket stays in tmp. State the current decision only — no change-log narration in the doc body.

- [ ] **Step 2: Commit**

```bash
git add docs/design/CONFIG-SYSTEM.md docs/design/DAEMON.md
git commit -m "docs(design): document .sidekick config/state split"
```

---

### Task 12: Full verification gate

- [ ] **Step 1: Build, typecheck, lint**

Run: `pnpm build && pnpm typecheck && pnpm lint`
Expected: all clean. Fix any cross-package type fallout (RuntimePaths consumers, removed `~/.claude` fallback).

- [ ] **Step 2: Full test pass (sandbox disabled for IPC)**

Run: `pnpm --filter @sidekick/core test` and `pnpm --filter @sidekick/cli test` and `pnpm --filter @sidekick/daemon test` (IPC/daemon with `dangerouslyDisableSandbox: true`).
Expected: PASS.

- [ ] **Step 3: Manual smoke (optional, outside sandbox)**

`pnpm build && pnpm sidekick dev-mode enable`, run a session, confirm `~/.sidekick/projects/<encoded-id>/sessions/...` is created and `<projectRoot>/.sidekick/` holds only config. Then `pnpm sidekick doctor` shows "Legacy State: none" on a clean tree, and `--fix --only=legacy-state` refuses while the daemon is running.

- [ ] **Step 4: Completion gate** — run `quality-reviewer`, address findings, `simplify`, `verify-checklist` per the project's completion gate before delivery.

---

## Self-Review

**Spec coverage:**
- Two-location layout → Tasks 2,3,4,6 (state moves), config stays (untouched). ✓
- `projectStateDir` via `encodeProjectPath` reuse → Task 1. ✓
- Resolver split (config vs state) → Tasks 2 (PathResolver) + 5 (RuntimePaths). ✓
- Socket unchanged → Task 3 asserts it. ✓
- No-project/user scope → Task 4 Step 4. ✓
- setup-status moves → Task 6. ✓
- Lazy cutover → implicit (redirect = new location used immediately; no migration code). ✓
- Doctor cleanup + live-daemon gate → Tasks 8,9. ✓
- Gitignore trim → Task 7. ✓
- Testing strategy (gate cases live/stale/idempotent) → Task 8. ✓
- Docs → Task 11. ✓

**Placeholder scan:** Tasks 5 (daemon RuntimePaths field name), 9 (doctor test path), 10 (dev-mode target) carry explicit `grep` verification steps rather than guessed identifiers — intentional, because the exact site must be confirmed in-tree, and the command to confirm is given. No silent TBDs.

**Type consistency:** `projectStateDir(projectRoot: string): string`, `userSidekickRoot(): string`, `RuntimePaths.projectStateDir?`, `CleanLegacyStateResult { removed, refused, reason? }`, `detectLegacyState`/`cleanLegacyState`/`isLegacyDaemonAlive` names are used identically across Tasks 1, 5, 8, 9.
