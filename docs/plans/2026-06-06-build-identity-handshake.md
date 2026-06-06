# Build-identity Handshake Implementation Plan

> **For agentic workers:** Implement this plan task-by-task using the `test-driven-development` skill (red-green-refactor per task). For subagent dispatch, invoke one fresh subagent per task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make the CLI↔daemon handshake compare an identity that actually changes when the daemon's code changes — the real released version in production, a build fingerprint in development — so a stale daemon is restarted automatically.

**Architecture:** A single `computeBuildIdentity()` in `@sidekick/core` replaces the frozen `require('../../../package.json').version` on both handshake sides. In a published bundle it returns the esbuild-injected `__SIDEKICK_VERSION__`; unbundled (dev) it returns `'dev:' + <max-mtime fingerprint of packages/*/dist>`. The handshake's compare site is unchanged.

**Tech Stack:** TypeScript (CommonJS output), Node `fs`/`path`, Vitest 4.x, pnpm workspace monorepo.

**Spec:** `docs/superpowers/specs/2026-06-06-build-identity-handshake-design.md` (bead sidekick-9gjc).

---

## File Structure

| File | Responsibility |
|---|---|
| `packages/sidekick-core/src/build-identity.ts` (**create**) | `computeBuildIdentity`, `computeDevFingerprint`, `discoverDistDirs`, `fingerprintDistDirs` |
| `packages/sidekick-core/src/__tests__/build-identity.test.ts` (**create**) | Behavior tests for the above |
| `packages/sidekick-core/src/index.ts` (**modify**) | Re-export `computeBuildIdentity` from the public barrel |
| `packages/sidekick-core/src/daemon-client.ts:53-55` (**modify**) | `CLIENT_VERSION` derives from `computeBuildIdentity()` (fresh per CLI process) |
| `packages/sidekick-daemon/src/daemon-helpers.ts:1-4` (**modify**) | `VERSION` derives from `computeBuildIdentity()` (frozen at daemon startup) |
| `docs/design/DAEMON.md:47-48` (**modify**) | Describe the handshake field as build identity, not "cli-version" |

All relative imports inside the packages use explicit `.js` extensions (existing convention, e.g. `daemon-client.ts` imports `'./ipc/client.js'`).

---

## Task 0: Worktree setup

A fresh worktree has no `node_modules`. Install and build once so Vitest and the workspace symlinks exist.

- [ ] **Step 1: Install dependencies**

Run: `pnpm install`
Expected: completes; `node_modules` populated.

- [ ] **Step 2: Build all packages**

Run: `pnpm build`
Expected: all packages compile to `dist/`. (Needed for the Task 6 end-to-end check and for workspace resolution.)

---

## Task 1: `fingerprintDistDirs` — max-mtime fingerprint

**Files:**
- Create: `packages/sidekick-core/src/build-identity.ts`
- Create: `packages/sidekick-core/src/__tests__/build-identity.test.ts`

- [ ] **Step 1: Write the first failing test**

Create `packages/sidekick-core/src/__tests__/build-identity.test.ts`:

```typescript
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, mkdirSync, writeFileSync, utimesSync, rmSync } from 'fs'
import os from 'os'
import path from 'path'
import { fingerprintDistDirs } from '../build-identity.js'

let tmp: string
beforeEach(() => {
  tmp = mkdtempSync(path.join(os.tmpdir(), 'build-identity-'))
})
afterEach(() => {
  rmSync(tmp, { recursive: true, force: true })
})

/** Create a file with a deterministic mtime (seconds since epoch). */
function writeFileAt(dir: string, name: string, mtimeSec: number): string {
  mkdirSync(dir, { recursive: true })
  const file = path.join(dir, name)
  writeFileSync(file, '// generated\n')
  utimesSync(file, mtimeSec, mtimeSec)
  return file
}

describe('fingerprintDistDirs', () => {
  it('returns the nodist sentinel when no files exist', () => {
    expect(fingerprintDistDirs([path.join(tmp, 'missing')])).toBe('nodist')
  })
})
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `pnpm --filter @sidekick/core test -- build-identity`
Expected: FAIL — cannot resolve `'../build-identity.js'` (module does not exist yet).

- [ ] **Step 3: Create the implementation**

Create `packages/sidekick-core/src/build-identity.ts`:

```typescript
import { readdirSync, statSync, type Dirent } from 'fs'
import path from 'path'

/**
 * Version string injected at build time by esbuild's `--define`
 * (packages/sidekick-dist/scripts/bundle.mjs). Undefined when running unbundled
 * (development and tests) — which is exactly how we distinguish prod from dev.
 */
declare const __SIDEKICK_VERSION__: string | undefined

const DEV_PREFIX = 'dev:'
const NO_DIST_SENTINEL = 'nodist'

/**
 * Max mtime (ms) across every file under the given dist directories, as a
 * compact base-36 string. Returns the `'nodist'` sentinel when no files are
 * found, and NEVER throws: a thrown fingerprint would make checkVersion() treat
 * every hook as a mismatch and restart-loop the daemon.
 */
export function fingerprintDistDirs(distDirs: string[]): string {
  let maxMtimeMs = 0
  for (const dir of distDirs) {
    maxMtimeMs = Math.max(maxMtimeMs, maxMtimeInDir(dir))
  }
  return maxMtimeMs === 0 ? NO_DIST_SENTINEL : Math.floor(maxMtimeMs).toString(36)
}

function maxMtimeInDir(dir: string): number {
  let max = 0
  let entries: Dirent[]
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch {
    return 0 // missing/unreadable dir
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name)
    try {
      if (entry.isDirectory()) {
        max = Math.max(max, maxMtimeInDir(full))
      } else if (entry.isFile()) {
        max = Math.max(max, statSync(full).mtimeMs)
      }
    } catch {
      // unreadable entry — ignore
    }
  }
  return max
}
```

- [ ] **Step 4: Run the test to verify it passes**

Run: `pnpm --filter @sidekick/core test -- build-identity`
Expected: PASS (1 test).

- [ ] **Step 5: Add the remaining behavior tests**

Append to the `describe('fingerprintDistDirs', ...)` block:

```typescript
  it('returns a non-sentinel fingerprint when dist files exist', () => {
    const dist = path.join(tmp, 'pkg', 'dist')
    writeFileAt(dist, 'index.js', 1_000_000)
    expect(fingerprintDistDirs([dist])).not.toBe('nodist')
  })

  it('changes when a file mtime advances (rebuild detected)', () => {
    const dist = path.join(tmp, 'pkg', 'dist')
    const file = writeFileAt(dist, 'index.js', 1_000_000)
    const before = fingerprintDistDirs([dist])
    utimesSync(file, 2_000_000, 2_000_000)
    expect(fingerprintDistDirs([dist])).not.toBe(before)
  })

  it('is stable across repeated reads of unchanged files (no restart thrash)', () => {
    const dist = path.join(tmp, 'pkg', 'dist')
    writeFileAt(dist, 'index.js', 1_000_000)
    expect(fingerprintDistDirs([dist])).toBe(fingerprintDistDirs([dist]))
  })

  it('reflects a change in any one of several dist directories', () => {
    const distA = path.join(tmp, 'a', 'dist')
    const distB = path.join(tmp, 'b', 'dist')
    writeFileAt(distA, 'index.js', 1_000_000)
    const fileB = writeFileAt(distB, 'index.js', 1_000_000)
    const before = fingerprintDistDirs([distA, distB])
    utimesSync(fileB, 3_000_000, 3_000_000)
    expect(fingerprintDistDirs([distA, distB])).not.toBe(before)
  })

  it('never throws on an unreadable directory', () => {
    expect(() => fingerprintDistDirs([path.join(tmp, 'nope')])).not.toThrow()
  })

  it('detects a change in a nested subdirectory', () => {
    const dist = path.join(tmp, 'pkg', 'dist')
    const nested = writeFileAt(path.join(dist, 'sub'), 'helper.js', 1_000_000)
    const before = fingerprintDistDirs([dist])
    utimesSync(nested, 4_000_000, 4_000_000)
    expect(fingerprintDistDirs([dist])).not.toBe(before)
  })
```

- [ ] **Step 6: Run and verify all pass**

Run: `pnpm --filter @sidekick/core test -- build-identity`
Expected: PASS (7 tests).

- [ ] **Step 7: Commit**

```bash
git add packages/sidekick-core/src/build-identity.ts packages/sidekick-core/src/__tests__/build-identity.test.ts
git commit -m "feat(core): add dist mtime fingerprint for build identity"
```

---

## Task 2: `discoverDistDirs` — list `packages/*/dist`

**Files:**
- Modify: `packages/sidekick-core/src/build-identity.ts`
- Test: `packages/sidekick-core/src/__tests__/build-identity.test.ts`

- [ ] **Step 1: Write the failing tests**

Add to the imports at the top of the test file:

```typescript
import { discoverDistDirs } from '../build-identity.js'
```

(Combine into the existing `from '../build-identity.js'` import if you prefer.)

Add a new describe block:

```typescript
describe('discoverDistDirs', () => {
  it('returns each packages/*/dist that exists and skips packages without dist', () => {
    mkdirSync(path.join(tmp, 'packages', 'core', 'dist'), { recursive: true })
    mkdirSync(path.join(tmp, 'packages', 'no-build'), { recursive: true })
    const dirs = discoverDistDirs(tmp)
    expect(dirs).toContain(path.join(tmp, 'packages', 'core', 'dist'))
    expect(dirs).not.toContain(path.join(tmp, 'packages', 'no-build', 'dist'))
  })

  it('returns an empty array when there is no packages directory', () => {
    expect(discoverDistDirs(path.join(tmp, 'does-not-exist'))).toEqual([])
  })
})
```

- [ ] **Step 2: Run to verify failure**

Run: `pnpm --filter @sidekick/core test -- build-identity`
Expected: FAIL — `discoverDistDirs` is not exported.

- [ ] **Step 3: Implement `discoverDistDirs`**

Add to `build-identity.ts` (above `fingerprintDistDirs`):

```typescript
/** List existing `<repoRoot>/packages/*/dist` directories. Never throws. */
export function discoverDistDirs(repoRoot: string): string[] {
  const packagesDir = path.join(repoRoot, 'packages')
  let entries: string[]
  try {
    entries = readdirSync(packagesDir)
  } catch {
    return []
  }
  const dirs: string[] = []
  for (const entry of entries) {
    const distDir = path.join(packagesDir, entry, 'dist')
    try {
      if (statSync(distDir).isDirectory()) dirs.push(distDir)
    } catch {
      // package has no dist — skip
    }
  }
  return dirs
}
```

- [ ] **Step 4: Run to verify pass**

Run: `pnpm --filter @sidekick/core test -- build-identity`
Expected: PASS (9 tests).

- [ ] **Step 5: Commit**

```bash
git add packages/sidekick-core/src/build-identity.ts packages/sidekick-core/src/__tests__/build-identity.test.ts
git commit -m "feat(core): discover workspace dist dirs for fingerprint"
```

---

## Task 3: `computeBuildIdentity` + `computeDevFingerprint`

**Files:**
- Modify: `packages/sidekick-core/src/build-identity.ts`
- Test: `packages/sidekick-core/src/__tests__/build-identity.test.ts`

- [ ] **Step 1: Write the failing tests**

Add `computeBuildIdentity` to the test import, then add:

```typescript
describe('computeBuildIdentity', () => {
  it('returns the injected version verbatim (prod path, no dev prefix)', () => {
    expect(computeBuildIdentity('0.1.25', () => 'IGNORED')).toBe('0.1.25')
  })

  it('falls back to dev: + fingerprint when no version is injected', () => {
    expect(computeBuildIdentity(undefined, () => 'abc123')).toBe('dev:abc123')
  })
})
```

- [ ] **Step 2: Run to verify failure**

Run: `pnpm --filter @sidekick/core test -- build-identity`
Expected: FAIL — `computeBuildIdentity` is not exported.

- [ ] **Step 3: Implement the identity functions**

Add to `build-identity.ts` (after the `__SIDEKICK_VERSION__`/constants block):

```typescript
/**
 * The identity both sides of the handshake compare. In a published bundle this
 * is the real released version; in development it is a fingerprint of the
 * on-disk build output, so a rebuild is detected even though the version string
 * never changes.
 *
 * Parameters are injectable for testing; defaults read the injected constant and
 * the real fingerprint.
 */
export function computeBuildIdentity(
  injectedVersion: string | undefined = typeof __SIDEKICK_VERSION__ !== 'undefined'
    ? __SIDEKICK_VERSION__
    : undefined,
  devFingerprint: () => string = computeDevFingerprint
): string {
  return injectedVersion !== undefined ? injectedVersion : DEV_PREFIX + devFingerprint()
}

/**
 * Fingerprint the development build output. Anchors the repo root at the same
 * `../../..`-from-dist location the existing handshake code uses, then walks
 * every package's `dist` under `packages`. Only reached when unbundled
 * (no injected version). NOTE: avoid writing the glob with a slash-star-slash
 * sequence in this block comment — it would close the comment early.
 */
export function computeDevFingerprint(): string {
  const repoRoot = path.resolve(__dirname, '../../..')
  return fingerprintDistDirs(discoverDistDirs(repoRoot))
}
```

- [ ] **Step 4: Run to verify pass**

Run: `pnpm --filter @sidekick/core test -- build-identity`
Expected: PASS (11 tests).

> Note: `computeDevFingerprint()` itself is thin wiring over the two unit-tested
> functions plus a one-line `__dirname` anchor; it is exercised end-to-end in
> Task 6 rather than unit-tested against live `dist` state (which would be
> brittle).

- [ ] **Step 5: Commit**

```bash
git add packages/sidekick-core/src/build-identity.ts packages/sidekick-core/src/__tests__/build-identity.test.ts
git commit -m "feat(core): add layered computeBuildIdentity (version or dev fingerprint)"
```

---

## Task 4: Wire the identity into the handshake

**Files:**
- Modify: `packages/sidekick-core/src/index.ts`
- Modify: `packages/sidekick-core/src/daemon-client.ts:53-55`
- Modify: `packages/sidekick-daemon/src/daemon-helpers.ts:1-4`

- [ ] **Step 1: Export from the core barrel**

Add to `packages/sidekick-core/src/index.ts` (with the other re-exports):

```typescript
export { computeBuildIdentity } from './build-identity.js'
```

- [ ] **Step 2: Use it in the CLI side (`daemon-client.ts`)**

Add the import near the other local imports at the top of `daemon-client.ts`:

```typescript
import { computeBuildIdentity } from './build-identity.js'
```

Replace lines 53-55:

```typescript
// Read version from root package.json (single source of truth for monorepo)
// eslint-disable-next-line @typescript-eslint/no-require-imports, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access
const CLIENT_VERSION: string = require('../../../package.json').version
```

with:

```typescript
// Build identity compared in the daemon handshake: the published version in a
// bundle, or a dev build fingerprint when unbundled. Computed fresh per CLI
// invocation (each hook is a new process) so it reflects the current on-disk code.
const CLIENT_VERSION: string = computeBuildIdentity()
```

- [ ] **Step 3: Use it in the daemon side (`daemon-helpers.ts`)**

Replace lines 1-4:

```typescript
import { reconstructTranscriptPath, type ConfigService, type SidekickConfig, type Logger } from '@sidekick/core'

// eslint-disable-next-line @typescript-eslint/no-require-imports, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access
export const VERSION: string = require('../../../package.json').version
```

with:

```typescript
import { computeBuildIdentity, reconstructTranscriptPath, type ConfigService, type SidekickConfig, type Logger } from '@sidekick/core'

// Frozen at daemon startup and reported in the handshake. See build-identity.ts.
export const VERSION: string = computeBuildIdentity()
```

- [ ] **Step 4: Build, typecheck, lint**

Run: `pnpm build && pnpm typecheck && pnpm lint`
Expected: all succeed. (Confirms the barrel export resolves, the `require` removal leaves no dangling lint-disable, and `daemon-helpers` resolves `computeBuildIdentity` from `@sidekick/core`.)

- [ ] **Step 5: Run the existing daemon-client tests (compare logic unchanged)**

Run (Unix sockets need the sandbox disabled): `INTEGRATION_TESTS=1 pnpm --filter @sidekick/core test -- daemon-client`
Expected: PASS — the `checkVersion()` compare site is unchanged; only the value it compares now comes from `computeBuildIdentity()`.

> No new unit test in this task: the handshake compare logic is unchanged, so a
> test here would only pin wiring already covered by typecheck + the existing
> daemon-client suite + the Task 6 end-to-end check.

- [ ] **Step 6: Commit**

```bash
git add packages/sidekick-core/src/index.ts packages/sidekick-core/src/daemon-client.ts packages/sidekick-daemon/src/daemon-helpers.ts
git commit -m "fix(daemon): compare build identity in handshake, not frozen root version"
```

---

## Task 5: Update DAEMON.md

**Files:**
- Modify: `docs/design/DAEMON.md:47-48`

- [ ] **Step 1: Update the handshake description**

Replace lines 47-48:

```markdown
    - **Handshake**: Send `{ jsonrpc: "2.0", method: "handshake", params: { version: "<cli-version>", token: "<read-from-file>" } }`.
    - **Version Mismatch**: If daemon version differs from CLI, send `shutdown` command, wait, then proceed to spawn.
```

with:

```markdown
    - **Handshake**: Send `{ jsonrpc: "2.0", method: "handshake", params: { version: "<build-identity>", token: "<read-from-file>" } }`. The `version` field carries the **build identity**: the published release version in a bundle, or a fingerprint of the on-disk build output in development (see `build-identity.ts`).
    - **Identity Mismatch**: If the daemon's build identity differs from the CLI's, send `shutdown`, wait, then spawn. This fires when local code is rebuilt (development) or the released version changes (production).
```

- [ ] **Step 2: Commit**

```bash
git add docs/design/DAEMON.md
git commit -m "docs(daemon): describe handshake field as build identity"
```

---

## Task 6: End-to-end dev-mode verification (acceptance)

Proves the acceptance criterion: rebuild local code → daemon auto-restarts → fresh code, no manual restart. Run unsandboxed (the CLI must talk to the daemon over a Unix socket).

- [ ] **Step 1: Enable dev-mode and start clean**

Run: `pnpm sidekick dev-mode enable` then `pnpm sidekick daemon start`
Expected: daemon starts. Capture its identity from the log — `pnpm sidekick daemon status --format=json` (or the `.sidekick/*.log` handshake line).

- [ ] **Step 2: Record the running daemon's build identity**

Run: `cat .sidekick/sidekickd.pid` (note the PID), and note the current identity string (a `dev:<base36>` value).

- [ ] **Step 3: Make a trivial source change and rebuild**

Touch a daemon-loaded source file (e.g. add a blank line to `packages/sidekick-core/src/daemon-helpers.ts`) and run `pnpm build`.
Expected: `packages/*/dist` mtimes advance → the dev fingerprint changes.

- [ ] **Step 4: Trigger a hook-path daemon check and confirm auto-restart**

Run any CLI command that calls `DaemonClient.start()` — e.g. `pnpm sidekick daemon start` again (it routes through the version check), or fire a hook.
Expected: the log shows `Version mismatch, restarting daemon`; `cat .sidekick/sidekickd.pid` shows a **new** PID; no manual `daemon stop` was needed.

- [ ] **Step 5: Confirm no restart loop on an idle re-check**

Run the same command again without rebuilding.
Expected: `Daemon already running with matching version` — the PID is unchanged. (Fingerprint is stable when dist is unchanged.)

- [ ] **Step 6: Revert the throwaway source edit**

```bash
git checkout -- packages/sidekick-core/src/daemon-helpers.ts
```

Record the observed before/after PIDs and identities as evidence in the PR description.

---

## Self-Review

- **Spec coverage:** prod fix → Task 4 (`__SIDEKICK_VERSION__` via `computeBuildIdentity`); dev fingerprint → Tasks 1-3; self-discovering `packages/*/dist` → Task 2; never-throws/`'nodist'` sentinel → Task 1; no auto-bump → no version files touched; DAEMON.md update → Task 5; e2e + no-loop acceptance → Task 6. No gaps.
- **No placeholders:** every code step shows complete code; every run step has an exact command and expected result.
- **Type consistency:** `computeBuildIdentity`, `computeDevFingerprint`, `discoverDistDirs`, `fingerprintDistDirs` names and signatures match across all tasks; `DEV_PREFIX='dev:'` and `NO_DIST_SENTINEL='nodist'` used consistently; `.js` import extensions throughout.

## After implementation (orchestration, not plan tasks)

Run the completion gate (`quality-reviewer` → address → `simplify` → address → `verify-checklist`), then delivery (`finishing-a-development-branch` → PR → `wait-for-pr-comments`). Close bead sidekick-9gjc and `bd dolt push` + `git push`.
