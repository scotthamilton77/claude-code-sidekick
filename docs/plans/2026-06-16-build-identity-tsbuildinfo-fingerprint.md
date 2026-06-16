# Build Identity: tsbuildinfo Fingerprint Implementation Plan

> **For agentic workers:** Implement this plan task-by-task using the `test-driven-development` skill (red-green-refactor per task). For subagent dispatch, invoke one fresh subagent per task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Replace the recursive `packages/*/dist` filesystem walk in `computeDevFingerprint()` with an O(N) `tsconfig.tsbuildinfo` mtime check, and cache the result as a constructor field in `StatuslineService`.

**Architecture:** Two files change in `sidekick-core` (the algorithm) and two files change in `feature-statusline` (the field + its test mock). The algorithm change is fully isolated in `build-identity.ts`; the public API (`computeBuildIdentity`, `computeDevFingerprint`) is unchanged. `discoverDistDirs`, `fingerprintDistDirs`, and `maxMtimeInDir` are removed and replaced by `discoverTsBuildInfoFiles` and `fingerprintBuildInfoFiles`.

**Tech Stack:** TypeScript, Node.js `fs` (`readdirSync`, `statSync`), Vitest 4.

---

## File Map

| Action | Path |
|---|---|
| Modify | `packages/sidekick-core/src/build-identity.ts` |
| Modify | `packages/sidekick-core/src/__tests__/build-identity.test.ts` |
| Modify | `packages/feature-statusline/src/statusline-service.ts` |
| Modify | `packages/feature-statusline/src/__tests__/statusline.test.ts` |

---

### Task 1: Replace `build-identity.ts` tests (red step)

**Files:**
- Modify: `packages/sidekick-core/src/__tests__/build-identity.test.ts`

- [ ] **Step 1: Replace the test file with the new suites**

Replace the entire contents of `packages/sidekick-core/src/__tests__/build-identity.test.ts`:

```typescript
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, mkdirSync, writeFileSync, utimesSync, rmSync } from 'fs'
import os from 'os'
import path from 'path'
import {
  fingerprintBuildInfoFiles,
  discoverTsBuildInfoFiles,
  computeBuildIdentity,
  computeDevFingerprint,
} from '../build-identity.js'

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

describe('fingerprintBuildInfoFiles', () => {
  it('returns the nodist sentinel when given an empty list', () => {
    expect(fingerprintBuildInfoFiles([])).toBe('nodist')
  })

  it('returns the nodist sentinel when the file does not exist', () => {
    expect(
      fingerprintBuildInfoFiles([path.join(tmp, 'missing', 'tsconfig.tsbuildinfo')])
    ).toBe('nodist')
  })

  it('returns a non-sentinel fingerprint when a file exists', () => {
    const file = writeFileAt(tmp, 'tsconfig.tsbuildinfo', 1_000_000)
    expect(fingerprintBuildInfoFiles([file])).not.toBe('nodist')
  })

  it('changes when a file mtime advances (rebuild detected)', () => {
    const file = writeFileAt(tmp, 'tsconfig.tsbuildinfo', 1_000_000)
    const before = fingerprintBuildInfoFiles([file])
    utimesSync(file, 2_000_000, 2_000_000)
    expect(fingerprintBuildInfoFiles([file])).not.toBe(before)
  })

  it('is stable across repeated reads of unchanged files', () => {
    const file = writeFileAt(tmp, 'tsconfig.tsbuildinfo', 1_000_000)
    expect(fingerprintBuildInfoFiles([file])).toBe(fingerprintBuildInfoFiles([file]))
  })

  it('reflects the maximum mtime across multiple files', () => {
    const fileA = writeFileAt(path.join(tmp, 'a'), 'tsconfig.tsbuildinfo', 1_000_000)
    const fileB = writeFileAt(path.join(tmp, 'b'), 'tsconfig.tsbuildinfo', 1_000_000)
    const before = fingerprintBuildInfoFiles([fileA, fileB])
    utimesSync(fileB, 3_000_000, 3_000_000)
    expect(fingerprintBuildInfoFiles([fileA, fileB])).not.toBe(before)
  })

  it('never throws on an unreadable path', () => {
    expect(() =>
      fingerprintBuildInfoFiles([path.join(tmp, 'nope', 'tsconfig.tsbuildinfo')])
    ).not.toThrow()
  })
})

describe('discoverTsBuildInfoFiles', () => {
  it('returns each packages/*/tsconfig.tsbuildinfo that exists', () => {
    writeFileAt(path.join(tmp, 'packages', 'core'), 'tsconfig.tsbuildinfo', 1_000_000)
    mkdirSync(path.join(tmp, 'packages', 'no-ts'), { recursive: true })
    const files = discoverTsBuildInfoFiles(tmp)
    expect(files).toContain(path.join(tmp, 'packages', 'core', 'tsconfig.tsbuildinfo'))
    expect(files).not.toContain(
      path.join(tmp, 'packages', 'no-ts', 'tsconfig.tsbuildinfo')
    )
  })

  it('returns an empty array when there is no packages directory', () => {
    expect(discoverTsBuildInfoFiles(path.join(tmp, 'does-not-exist'))).toEqual([])
  })
})

describe('computeBuildIdentity', () => {
  it('returns the injected version verbatim (prod path, no dev prefix)', () => {
    expect(computeBuildIdentity('0.1.25', () => 'IGNORED')).toBe('0.1.25')
  })

  it('falls back to dev: + fingerprint when no version is injected', () => {
    expect(computeBuildIdentity(undefined, () => 'abc123')).toBe('dev:abc123')
  })
})

describe('computeDevFingerprint', () => {
  // Exercises the real __dirname anchor -> discoverTsBuildInfoFiles -> fingerprintBuildInfoFiles
  // wiring against the live repo. Asserts the contract (a stable, non-empty string)
  // rather than a specific value, so it is robust whether tsbuildinfo files exist or not.
  it('returns a stable, non-empty string across consecutive calls', () => {
    const first = computeDevFingerprint()
    const second = computeDevFingerprint()
    expect(typeof first).toBe('string')
    expect(first.length).toBeGreaterThan(0)
    expect(second).toBe(first)
  })
})
```

- [ ] **Step 2: Run tests to verify they fail**

```bash
cd packages/sidekick-core && pnpm test -- --reporter=verbose build-identity
```

Expected: FAIL — `fingerprintBuildInfoFiles` and `discoverTsBuildInfoFiles` are not exported from `build-identity.ts` yet.

---

### Task 2: Implement new algorithm in `build-identity.ts` (green step)

**Files:**
- Modify: `packages/sidekick-core/src/build-identity.ts`

- [ ] **Step 1: Replace the file with the new implementation**

Replace the entire contents of `packages/sidekick-core/src/build-identity.ts`:

```typescript
import { readdirSync, statSync } from 'fs'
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
 * The identity both sides of the handshake compare. In a published bundle this
 * is the real released version; in development it is a fingerprint of the
 * on-disk build output, so a rebuild is detected even though the version string
 * never changes.
 *
 * Parameters are injectable for testing; defaults read the injected constant and
 * the real fingerprint.
 */
export function computeBuildIdentity(
  injectedVersion: string | undefined = typeof __SIDEKICK_VERSION__ !== 'undefined' ? __SIDEKICK_VERSION__ : undefined,
  devFingerprint: () => string = computeDevFingerprint
): string {
  return injectedVersion !== undefined ? injectedVersion : DEV_PREFIX + devFingerprint()
}

/**
 * Fingerprint the development build output via tsconfig.tsbuildinfo mtimes.
 * Anchors the repo root at the same `../../..`-from-dist location the existing
 * handshake code uses. Only reached when unbundled (no injected version).
 */
export function computeDevFingerprint(): string {
  const repoRoot = path.resolve(__dirname, '../../..')
  return fingerprintBuildInfoFiles(discoverTsBuildInfoFiles(repoRoot))
}

/** List existing `tsconfig.tsbuildinfo` files under `<repoRoot>/packages`. Never throws. */
export function discoverTsBuildInfoFiles(repoRoot: string): string[] {
  const packagesDir = path.join(repoRoot, 'packages')
  let entries: string[]
  try {
    entries = readdirSync(packagesDir)
  } catch {
    return []
  }
  const files: string[] = []
  for (const entry of entries) {
    const tsBuildInfo = path.join(packagesDir, entry, 'tsconfig.tsbuildinfo')
    try {
      if (statSync(tsBuildInfo).isFile()) files.push(tsBuildInfo)
    } catch {
      // package has no tsbuildinfo — skip
    }
  }
  return files
}

/**
 * Max mtime (ms) across the given tsbuildinfo files, as a compact base-36 string.
 * Returns the 'nodist' sentinel when no files are found, and NEVER throws: a
 * thrown fingerprint would make checkVersion() treat every hook as a mismatch
 * and restart-loop the daemon.
 */
export function fingerprintBuildInfoFiles(files: string[]): string {
  let maxMtimeMs = 0
  for (const file of files) {
    try {
      maxMtimeMs = Math.max(maxMtimeMs, statSync(file).mtimeMs)
    } catch {
      // unreadable file — ignore
    }
  }
  return maxMtimeMs === 0 ? NO_DIST_SENTINEL : Math.floor(maxMtimeMs).toString(36)
}
```

- [ ] **Step 2: Run tests to verify they pass**

```bash
cd packages/sidekick-core && pnpm test -- --reporter=verbose build-identity
```

Expected: all tests PASS.

- [ ] **Step 3: Commit**

```bash
git add packages/sidekick-core/src/build-identity.ts \
        packages/sidekick-core/src/__tests__/build-identity.test.ts
git commit -m "perf(core): replace recursive dist walk with tsbuildinfo fingerprint (sidekick-5xuc)"
```

---

### Task 3: Add `vi.mock` + devMode test to `statusline.test.ts` (red step)

**Files:**
- Modify: `packages/feature-statusline/src/__tests__/statusline.test.ts`

- [ ] **Step 1: Add the `vi.mock` call and a devMode test**

In `packages/feature-statusline/src/__tests__/statusline.test.ts`, add the following immediately after the existing imports (before the first `import` from local files, but after the vitest import). The file currently starts with the vitest imports around line 10:

```typescript
// Add this block right after the vitest import line:
vi.mock('@sidekick/core', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@sidekick/core')>()
  return {
    ...actual,
    computeBuildIdentity: vi.fn().mockReturnValue('dev:test-fingerprint'),
  }
})
```

Then, find the `describe('StatuslineService', ...)` block (or equivalent top-level describe) and add a new describe block for the devMode indicator. Add it after the existing describe blocks at the bottom of the file:

```typescript
describe('devMode indicator', () => {
  it('populates devMode with the configured label when build identity is a dev build', async () => {
    const { computeBuildIdentity } = await import('@sidekick/core')
    vi.mocked(computeBuildIdentity).mockReturnValue('dev:test-fingerprint')

    const tmpDir = await fs.mkdtemp(path.join(tmpdir(), 'statusline-devmode-'))
    try {
      const service = createStatuslineService({
        cwd: tmpDir,
        sessionId: 'test-session',
        stateService: new StateService(projectStateDir(tmpDir, 'test-session')),
        isResumedSession: false,
        useColors: false,
        devIndicator: { enabled: true, label: '🛠 dev' },
        setupService: {
          getSetupState: async () => ({ status: 'ok' } as any),
          shouldAutoConfigureProject: async () => false,
          getEffectiveApiKeyHealth: async () => ({ status: 'ok' } as any),
        },
      })
      const result = await service.render()
      expect(result.viewModel.devMode).toBe('🛠 dev')
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true })
    }
  })

  it('leaves devMode empty when build identity is a published build', async () => {
    const { computeBuildIdentity } = await import('@sidekick/core')
    vi.mocked(computeBuildIdentity).mockReturnValue('1.2.3')

    const tmpDir = await fs.mkdtemp(path.join(tmpdir(), 'statusline-devmode-'))
    try {
      const service = createStatuslineService({
        cwd: tmpDir,
        sessionId: 'test-session',
        stateService: new StateService(projectStateDir(tmpDir, 'test-session')),
        isResumedSession: false,
        useColors: false,
        devIndicator: { enabled: true, label: '🛠 dev' },
        setupService: {
          getSetupState: async () => ({ status: 'ok' } as any),
          shouldAutoConfigureProject: async () => false,
          getEffectiveApiKeyHealth: async () => ({ status: 'ok' } as any),
        },
      })
      const result = await service.render()
      expect(result.viewModel.devMode).toBe('')
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true })
    }
  })
})
```

- [ ] **Step 2: Run the statusline tests to verify they pass (mock wires up, devMode tests pass)**

```bash
cd packages/feature-statusline && pnpm test -- --reporter=verbose statusline
```

Expected: existing tests PASS (mock eliminates the real walk), the two new devMode tests PASS (the behavior is already implemented in `buildViewModel()`). No failures expected at this step — the devMode code exists on main from PR #199.

- [ ] **Step 3: Commit**

```bash
git add packages/feature-statusline/src/__tests__/statusline.test.ts
git commit -m "test(statusline): mock computeBuildIdentity and add devMode indicator tests (sidekick-5xuc)"
```

---

### Task 4: Add `buildId` constructor field to `StatuslineService` (refactor step)

**Files:**
- Modify: `packages/feature-statusline/src/statusline-service.ts`

- [ ] **Step 1: Add the `buildId` field declaration**

In `packages/feature-statusline/src/statusline-service.ts`, find the class field declarations (around line 209). After `private readonly setupService: MinimalSetupStatusService`, add:

```typescript
  private readonly buildId: string
```

- [ ] **Step 2: Initialize the field in the constructor**

In the constructor (after `this.setupService = ...`), add:

```typescript
    this.buildId = computeBuildIdentity()
```

- [ ] **Step 3: Update `buildViewModel()` to use the field**

In `buildViewModel()` (around line 742), replace:

```typescript
    const buildId = computeBuildIdentity()
    const devMode = this.config.devIndicator.enabled && buildId.startsWith('dev:') ? this.config.devIndicator.label : ''
```

with:

```typescript
    const devMode = this.config.devIndicator.enabled && this.buildId.startsWith('dev:') ? this.config.devIndicator.label : ''
```

- [ ] **Step 4: Run tests to verify nothing broke**

```bash
cd packages/feature-statusline && pnpm test -- --reporter=verbose statusline
```

Expected: all tests PASS including the two devMode tests from Task 3.

- [ ] **Step 5: Run the full sidekick-core test suite as a smoke check**

```bash
cd packages/sidekick-core && pnpm test
```

Expected: all tests PASS.

- [ ] **Step 6: Commit**

```bash
git add packages/feature-statusline/src/statusline-service.ts
git commit -m "refactor(statusline): cache buildId as constructor field (sidekick-5xuc)"
```

---

## Self-Review

**Spec coverage check:**

| Spec requirement | Covered by |
|---|---|
| Remove `discoverDistDirs`, `fingerprintDistDirs`, `maxMtimeInDir` | Task 2 (full file replacement) |
| Add `discoverTsBuildInfoFiles`, `fingerprintBuildInfoFiles` | Task 2 |
| Wire `computeDevFingerprint` to new functions | Task 2 |
| O(N) stat calls instead of O(N×M) | Task 2 (8 `statSync` calls, no recursion) |
| Replace test suites for removed/added functions | Task 1 |
| Drop the nested-subdirectory test | Task 1 (not present in new suite) |
| Add `vi.mock` to statusline tests | Task 3 |
| Add explicit devMode behavior tests | Task 3 |
| Add `private readonly buildId: string` to `StatuslineService` | Task 4 |
| Initialize in constructor | Task 4 |
| Use `this.buildId` in `buildViewModel()` | Task 4 |

**Placeholder scan:** No TBDs, no "similar to Task N", no "handle edge cases" — all code is complete.

**Type consistency:** `fingerprintBuildInfoFiles(files: string[]): string` is defined in Task 2 and used in `computeDevFingerprint()` in Task 2. `discoverTsBuildInfoFiles(repoRoot: string): string[]` is defined in Task 2 and tested in Task 1. `this.buildId` declared as `string` in Task 4, initialized in the same task, used in the same task. Consistent throughout.
