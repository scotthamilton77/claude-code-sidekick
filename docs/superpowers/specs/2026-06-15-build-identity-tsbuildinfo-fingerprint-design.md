# Build Identity: tsbuildinfo Fingerprint

**Bead:** sidekick-5xuc

## Problem

In dev mode every statusline render triggers a synchronous recursive filesystem walk over
`packages/*/dist` to compute a build identity fingerprint. The walk is O(N×M) — one
`readdirSync` + one `statSync` per file across all compiled package outputs (~240 stat
calls in this repo). The result is stable for the lifetime of a daemon session (it only
changes when `tsc` recompiles a package), yet it is recomputed from scratch on every
hook invocation.

## Goal

Reduce the per-invocation cost of `computeDevFingerprint()` from O(N×M) stat calls to
O(N) while preserving the rebuild-detection contract: if any package is recompiled since
the last invocation, the fingerprint must change.

## Design

### Algorithm change — `packages/sidekick-core/src/build-identity.ts`

Replace the three recursive-walk helpers with two simpler ones.

**Remove:**
- `discoverDistDirs(repoRoot)` — discovers `packages/*/dist` directories
- `fingerprintDistDirs(distDirs)` — delegates to `maxMtimeInDir` per directory
- `maxMtimeInDir(dir)` — recursive `readdirSync` + `statSync` over every file

**Add:**
- `discoverTsBuildInfoFiles(repoRoot)` — reads `packages/` entries and returns the
  path of each existing `packages/X/tsconfig.tsbuildinfo`. One `statSync` per package,
  no directory traversal.
- `fingerprintBuildInfoFiles(files)` — stats each file directly and returns the max
  mtime as a base-36 string, or `'nodist'` when the list is empty. No recursion needed:
  each input is a regular file, not a directory.

`computeDevFingerprint()` is unchanged in signature:

```typescript
export function computeDevFingerprint(): string {
  const repoRoot = path.resolve(__dirname, '../../..')
  return fingerprintBuildInfoFiles(discoverTsBuildInfoFiles(repoRoot))
}
```

**Why `tsconfig.tsbuildinfo` is the right signal:**
TypeScript updates this file on every incremental recompile, regardless of which source
files changed. It is therefore a reliable proxy for "has this package been rebuilt?"

Packages that emit a `tsbuildinfo` require `composite: true` or `incremental: true` in
their tsconfig. In this repo, `sidekick-daemon` lacked this flag and was added as part of
this change (see `packages/sidekick-daemon/tsconfig.json`). The remaining two packages
that do not produce a `tsbuildinfo` file (`sidekick-dist`, `sidekick-ui`) are genuinely
excluded from dev-mode hook execution — `sidekick-dist` produces the published bundle and
`sidekick-ui` is the web UI — so skipping them is correct.

**Behavioral change:** the old algorithm detected changes in nested dist subdirectories
(e.g. `dist/sub/helper.js`). The new one does not recurse. TypeScript's `tsbuildinfo`
reflects the full package compile output, so a nested file change still triggers a
tsbuildinfo update. The net detection contract is equivalent.

**Syscall comparison (this repo):**

| Algorithm | Syscalls per invocation |
|---|---|
| Old: recursive dist walk | ~240 stat + readdirSync calls |
| New: tsbuildinfo stats | 8 stat calls |

### Caching — `packages/feature-statusline/src/statusline-service.ts`

Add `private readonly buildId: string` initialized in the constructor:

```typescript
this.buildId = computeBuildIdentity()
```

Replace the inline call in `buildViewModel()`:

```typescript
// Before
const buildId = computeBuildIdentity()
const devMode = this.config.devIndicator.enabled && buildId.startsWith('dev:') ? ...

// After
const devMode = this.config.devIndicator.enabled && this.buildId.startsWith('dev:') ? ...
```

`StatuslineService` is currently short-lived (one instance per hook invocation), so this
field does not reduce syscall count today. It makes the design intent explicit — build
identity is a property of the runtime environment, not something to recompute per
`buildViewModel()` call — and will be load-bearing if the service ever becomes
long-lived.

### Testing — `packages/sidekick-core/src/__tests__/build-identity.test.ts`

Replace the `fingerprintDistDirs` and `discoverDistDirs` suites with equivalent suites
for the new functions:

- `fingerprintBuildInfoFiles` suite: mtime-change detection, stability across repeated
  reads, no-throw on missing files, multi-file max. The nested-subdirectory test is
  dropped (not applicable to single-file fingerprinting).
- `discoverTsBuildInfoFiles` suite: temp directory with `packages/X/tsconfig.tsbuildinfo`
  fixtures; verifies discovery and graceful handling of missing packages directory.
- `computeBuildIdentity` and `computeDevFingerprint` suites: unchanged — they are
  contract tests independent of the lower-level algorithm.

### Testing — `packages/feature-statusline/src/__tests__/statusline.test.ts`

Add `vi.mock('@sidekick/core', ...)` to stub `computeBuildIdentity` with a fixed return
value. This prevents the statusline test suite from hitting the real filesystem on every
test run (currently it does, since the tests run unbundled and `__SIDEKICK_VERSION__` is
undefined in vitest).

## Out of scope

- Daemon-side version authority via IPC (tracked separately; architecturally cleaner
  long-term but requires protocol changes)
- Cross-invocation disk caching of the fingerprint
- Changes to the `__dirname`-based repo root anchoring in `computeDevFingerprint()`
