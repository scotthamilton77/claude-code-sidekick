# Honest dev-mode arbitration + standalone status writer — Implementation Plan

> **For agentic workers:** Implement this plan task-by-task using the `test-driven-development` skill (red-green-refactor per task). For subagent dispatch, invoke one fresh subagent per task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Stop the published npm bundle from silently winning inside a dev-mode project, make which-build-ran observable, and add a `setup --write-status` writer that records detected state without mutating config.

**Architecture:** (B) Invert the published-hook guard from fail-open to fail-closed, gated on dev-mode markers detected by core's existing `detectDevModeFromSettings`. (C) Surface build identity (`computeBuildIdentity()` `dev:` prefix) via an anomaly warning, a doctor `build-identity` check, and a silent-off-dev statusline `{devMode}` token. (D) A detect-only setup path writing both `setup-status.json` files.

**Tech Stack:** TypeScript (ESM, CommonJS-compiled core), pnpm workspaces, vitest 4, zod.

**Spec:** `docs/superpowers/specs/2026-06-14-dev-mode-arbitration-and-status-writer-design.md` (bead `sidekick-ftsa`).

---

## Setup (run once in this worktree before any task)

This is a fresh worktree. Per `AGENTS.md` lessons, the daemon/tests need a real install + build first:

```bash
pnpm install
pnpm build
```

Tests run sandboxed-safe except IPC; use:
```bash
pnpm --filter @sidekick/core test -- --exclude '**/{ipc,ipc-service,daemon-client}.test.ts'
```

> **Architecture refinement vs spec:** The spec said to extract `isDevModeEnabled` from `dev-mode.ts` into a CLI util. Implementation instead **reuses core's existing `detectDevModeFromSettings`** (`plugin-detector.ts:262`), the correct shared home for both the guard (CLI) and the doctor check (core). Same intent (reuse marker detection), better placement, no new duplication. The spec is updated to match.

---

## Task 1: Export dev-hook marker detection from core

Core already detects dev-mode hooks but keeps the function private. Export it so the CLI guard (Task 2) and the doctor check (Task 3) can both reuse it.

**Files:**
- Modify: `packages/sidekick-core/src/plugin-detector.ts:262` (export `detectDevModeFromSettings`)
- Modify: `packages/sidekick-core/src/index.ts` (re-export)
- Test: `packages/sidekick-core/src/__tests__/plugin-detector.test.ts` (add case; create if absent)

- [ ] **Step 1: Write the failing test**

Add to `packages/sidekick-core/src/__tests__/plugin-detector.test.ts`:

```typescript
import { describe, it, expect, afterEach } from 'vitest'
import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import { detectDevModeFromSettings } from '../plugin-detector.js'

describe('detectDevModeFromSettings (exported)', () => {
  const tmpDirs: string[] = []
  afterEach(async () => {
    await Promise.all(tmpDirs.splice(0).map((d) => fs.rm(d, { recursive: true, force: true })))
  })
  async function tmp(): Promise<string> {
    const d = await fs.mkdtemp(path.join(os.tmpdir(), 'sk-devhooks-'))
    tmpDirs.push(d)
    return d
  }

  it('returns true when project settings.local.json has a dev-sidekick hook', async () => {
    const projectDir = await tmp()
    const homeDir = await tmp()
    await fs.mkdir(path.join(projectDir, '.claude'), { recursive: true })
    await fs.writeFile(
      path.join(projectDir, '.claude', 'settings.local.json'),
      JSON.stringify({ hooks: { SessionStart: [{ hooks: [{ type: 'command', command: '$CLAUDE_PROJECT_DIR/scripts/dev-sidekick/session-start' }] }] } })
    )
    expect(await detectDevModeFromSettings(projectDir, homeDir)).toBe(true)
  })

  it('returns false when no settings files exist', async () => {
    expect(await detectDevModeFromSettings(await tmp(), await tmp())).toBe(false)
  })
})
```

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm --filter @sidekick/core test -- plugin-detector`
Expected: FAIL — `detectDevModeFromSettings` is not exported (import is undefined).

- [ ] **Step 3: Export the function**

In `packages/sidekick-core/src/plugin-detector.ts:262`, add `export`:

```typescript
export async function detectDevModeFromSettings(projectDir: string, homeDir: string): Promise<boolean> {
```

In `packages/sidekick-core/src/index.ts`, add to the existing `plugin-detector` re-export line (near the `detectPluginInstallation` export):

```typescript
export { detectPluginInstallation, detectActualStatusline, detectPluginLiveness, detectDevModeFromSettings } from './plugin-detector.js'
```

(If those are exported individually, add `detectDevModeFromSettings` to the same place; match the file's existing export style.)

- [ ] **Step 4: Run test to verify it passes**

Run: `pnpm --filter @sidekick/core test -- plugin-detector`
Expected: PASS (both cases).

- [ ] **Step 5: Commit**

```bash
git add packages/sidekick-core/src/plugin-detector.ts packages/sidekick-core/src/index.ts packages/sidekick-core/src/__tests__/plugin-detector.test.ts
git commit -m "feat(core): export detectDevModeFromSettings for guard + doctor reuse (sidekick-ftsa)"
```

---

## Task 2: Fail-closed dev-mode guard + warn-on-anomaly + escape hatch (B + C1)

**Files:**
- Modify: `packages/sidekick-cli/src/utils/dev-mode-guard.ts` (rewrite the published-hook branch)
- Test: `packages/sidekick-cli/src/utils/__tests__/dev-mode-guard.test.ts` (create if absent)

- [ ] **Step 1: Write the failing test**

Create/extend `packages/sidekick-cli/src/utils/__tests__/dev-mode-guard.test.ts`:

```typescript
import { describe, it, expect, afterEach, vi } from 'vitest'
import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import { SetupStatusService } from '@sidekick/core'
import { checkDevModeConflict } from '../dev-mode-guard.js'

const noopLogger = { trace: vi.fn(), debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), fatal: vi.fn(), child: () => noopLogger } as any

const tmpDirs: string[] = []
afterEach(async () => {
  delete process.env.SIDEKICK_FORCE_PUBLISHED
  await Promise.all(tmpDirs.splice(0).map((d) => fs.rm(d, { recursive: true, force: true })))
})
async function tmp(): Promise<string> {
  const d = await fs.mkdtemp(path.join(os.tmpdir(), 'sk-guard-'))
  tmpDirs.push(d)
  return d
}
async function writeDevHooks(projectDir: string): Promise<void> {
  await fs.mkdir(path.join(projectDir, '.claude'), { recursive: true })
  await fs.writeFile(
    path.join(projectDir, '.claude', 'settings.local.json'),
    JSON.stringify({ hooks: { SessionStart: [{ hooks: [{ type: 'command', command: '$CLAUDE_PROJECT_DIR/scripts/dev-sidekick/session-start' }] }] } })
  )
}

describe('checkDevModeConflict — published hook (forceDevMode falsy)', () => {
  it('bails when devMode flag is true (healthy)', async () => {
    const projectDir = await tmp(); const homeDir = await tmp()
    await new SetupStatusService(projectDir, { homeDir }).setDevMode(true)
    expect(await checkDevModeConflict(projectDir, false, noopLogger, 'SessionStart', homeDir)).toBe('bail')
  })

  it('FAILS CLOSED: bails when flag is off but dev markers are present', async () => {
    const projectDir = await tmp(); const homeDir = await tmp()
    await writeDevHooks(projectDir) // markers present, but no devMode flag written
    expect(await checkDevModeConflict(projectDir, false, noopLogger, 'SessionStart', homeDir)).toBe('bail')
  })

  it('proceeds when no flag and no dev markers (genuine published-only install)', async () => {
    const projectDir = await tmp(); const homeDir = await tmp()
    expect(await checkDevModeConflict(projectDir, false, noopLogger, 'SessionStart', homeDir)).toBe('proceed')
  })

  it('escape hatch SIDEKICK_FORCE_PUBLISHED=1 proceeds even with dev markers', async () => {
    const projectDir = await tmp(); const homeDir = await tmp()
    await writeDevHooks(projectDir)
    process.env.SIDEKICK_FORCE_PUBLISHED = '1'
    expect(await checkDevModeConflict(projectDir, false, noopLogger, 'SessionStart', homeDir)).toBe('proceed')
  })
})
```

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm --filter @sidekick/cli test -- dev-mode-guard`
Expected: FAIL — the "fail closed" and "escape hatch" cases currently `proceed`/are not implemented.

- [ ] **Step 3: Rewrite the published-hook branch**

Replace the whole body of `packages/sidekick-cli/src/utils/dev-mode-guard.ts` below the imports. New imports + module state + function:

```typescript
import os from 'node:os'
import type { Logger } from '@sidekick/core'
import { SetupStatusService, toErrorMessage, detectDevModeFromSettings } from '@sidekick/core'

export type DevModeGuardResult = 'proceed' | 'bail'

// Debounce the stderr breadcrumb to once per process (the log line is unconditional).
let stderrWarned = false

export async function checkDevModeConflict(
  projectRoot: string,
  forceDevMode: boolean | undefined,
  logger: Logger,
  callerLabel: string,
  home?: string
): Promise<DevModeGuardResult> {
  if (forceDevMode) {
    try {
      const setupService = new SetupStatusService(projectRoot, { homeDir: home })
      const devMode = await setupService.getDevMode()
      if (!devMode) {
        logger.warn(`Dev-mode ${callerLabel} running but devMode flag is off — auto-correcting`, { caller: callerLabel })
        await setupService.setDevMode(true)
      }
    } catch (err) {
      logger.warn(`Failed to auto-correct devMode flag for ${callerLabel}`, { error: toErrorMessage(err), caller: callerLabel })
    }
    return 'proceed'
  }

  // Escape hatch: intentionally exercise the published bundle inside a dev-mode project.
  if (process.env.SIDEKICK_FORCE_PUBLISHED === '1') {
    logger.info(`SIDEKICK_FORCE_PUBLISHED=1 — ${callerLabel} proceeding on published bundle`, { caller: callerLabel })
    return 'proceed'
  }

  let devMode = false
  let flagReadable = true
  try {
    devMode = await new SetupStatusService(projectRoot, { homeDir: home }).getDevMode()
  } catch (err) {
    flagReadable = false
    logger.warn(`Failed to read devMode flag for ${callerLabel}`, { error: toErrorMessage(err), caller: callerLabel })
  }

  if (devMode) {
    logger.debug(`Dev-mode active, ${callerLabel} bailing early (let dev-mode hooks win)`, { caller: callerLabel, devMode })
    return 'bail'
  }

  // Flag not confirmed true. Fail CLOSED if dev-mode hooks are installed.
  const markersPresent = await detectDevModeFromSettings(projectRoot, home ?? os.homedir()).catch(() => false)
  if (markersPresent) {
    const reason = flagReadable ? 'devMode flag is off' : 'devMode flag is unreadable'
    logger.warn(`Dev-mode hooks installed but ${reason}; ${callerLabel} deferring to dev-mode (fail-closed)`, { caller: callerLabel })
    if (!stderrWarned) {
      stderrWarned = true
      process.stderr.write(
        `[sidekick] dev-mode hooks installed but ${reason}; published bundle is deferring. ` +
          `Run 'pnpm sidekick doctor --only=build-identity' to inspect.\n`
      )
    }
    return 'bail'
  }

  return 'proceed'
}
```

Keep the existing JSDoc block at the top of the file; only the implementation changes.

- [ ] **Step 4: Run test to verify it passes**

Run: `pnpm --filter @sidekick/cli test -- dev-mode-guard`
Expected: PASS (all four cases).

- [ ] **Step 5: Commit**

```bash
git add packages/sidekick-cli/src/utils/dev-mode-guard.ts packages/sidekick-cli/src/utils/__tests__/dev-mode-guard.test.ts
git commit -m "feat(cli): fail-closed dev-mode guard + anomaly warning + escape hatch (sidekick-ftsa)"
```

---

## Task 3: Doctor `build-identity` check — engine (C2 detect)

**Files:**
- Modify: `packages/sidekick-core/src/doctor-engine.ts` (new result type + field + check logic)
- Test: `packages/sidekick-core/src/__tests__/doctor-engine.test.ts` (add cases; file exists)

- [ ] **Step 1: Write the failing test**

Add to `packages/sidekick-core/src/__tests__/doctor-engine.test.ts` (reuse the file's existing fake `StatusFileIO` helper if present; otherwise this self-contained block):

```typescript
import { describe, it, expect, afterEach } from 'vitest'
import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import { runDoctorCheck, type StatusFileIO } from '../doctor-engine.js'

function fakeIO(project: any = null): StatusFileIO {
  return {
    getUserStatus: async () => null,
    getProjectStatus: async () => project,
    writeUserStatus: async () => {},
    writeProjectStatus: async () => {},
    updateUserStatus: async () => {},
    updateProjectStatus: async () => {},
    getEffectiveApiKeyHealth: async () => 'missing',
    getStatuslineStatus: async () => 'none',
  }
}

describe('runDoctorCheck — build-identity', () => {
  const tmpDirs: string[] = []
  afterEach(async () => { await Promise.all(tmpDirs.splice(0).map((d) => fs.rm(d, { recursive: true, force: true }))) })
  async function tmp(): Promise<string> { const d = await fs.mkdtemp(path.join(os.tmpdir(), 'sk-doc-')); tmpDirs.push(d); return d }
  async function withDevHooks(projectDir: string): Promise<void> {
    await fs.mkdir(path.join(projectDir, '.claude'), { recursive: true })
    await fs.writeFile(path.join(projectDir, '.claude', 'settings.local.json'),
      JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: 'command', command: 'scripts/dev-sidekick/stop' }] }] } }))
  }

  it('verdict "dev-flag-off" when dev hooks present but flag false', async () => {
    const projectDir = await tmp(); const homeDir = await tmp()
    await withDevHooks(projectDir)
    const result = await runDoctorCheck(projectDir, homeDir, fakeIO({ devMode: false }), { skipValidation: true })
    expect(result.buildIdentity.devHooksRegistered).toBe(true)
    expect(result.buildIdentity.devModeFlag).toBe(false)
    expect(result.buildIdentity.verdict).toBe('dev-flag-off')
  })

  it('verdict "published" when no dev hooks present', async () => {
    const projectDir = await tmp(); const homeDir = await tmp()
    const result = await runDoctorCheck(projectDir, homeDir, fakeIO(null), { skipValidation: true })
    expect(result.buildIdentity.devHooksRegistered).toBe(false)
    expect(result.buildIdentity.verdict).toBe('published')
  })

  it('reports the running build identity string', async () => {
    const result = await runDoctorCheck(await tmp(), await tmp(), fakeIO(null), { skipValidation: true })
    expect(typeof result.buildIdentity.identity).toBe('string')
    expect(result.buildIdentity.identity.length).toBeGreaterThan(0)
  })
})
```

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm --filter @sidekick/core test -- doctor-engine`
Expected: FAIL — `result.buildIdentity` is undefined.

- [ ] **Step 3: Add the result type, the field, and the check logic**

In `packages/sidekick-core/src/doctor-engine.ts`:

(a) Add imports near the top (after the existing `plugin-detector` import on line 11):

```typescript
import { detectActualStatusline, detectDevModeFromSettings } from './plugin-detector.js'
import { computeBuildIdentity } from './build-identity.js'
```

(replace the existing line 11 `import { detectActualStatusline } from './plugin-detector.js'` with the first line above.)

(b) Add the result type after `DoctorApiKeyResult` (around line 33):

```typescript
export interface DoctorBuildIdentityResult {
  /** computeBuildIdentity() of the running process: 'dev:<fp>' or a published version */
  identity: string
  /** Whether the running process is an unbundled dev build */
  isDevBuild: boolean
  /** Whether dev-mode hooks are registered in settings files */
  devHooksRegistered: boolean
  /** The project devMode flag from setup-status.json */
  devModeFlag: boolean
  /** Consistency verdict */
  verdict: 'dev-consistent' | 'dev-flag-off' | 'published'
}
```

(c) Add the field to `DoctorCheckResult` (line 35-41):

```typescript
export interface DoctorCheckResult {
  userSetupExists: boolean
  statusline: DoctorItemResult
  apiKeys: Record<ApiKeyName, DoctorApiKeyResult>
  buildIdentity: DoctorBuildIdentityResult
  overallHealth: 'healthy' | 'unhealthy'
  fixes: string[]
}
```

(d) Inside `runDoctorCheck`, before the final `return {...}` object, compute the check:

```typescript
  // Build-identity / dev-mode consistency check (read-only)
  const identity = computeBuildIdentity()
  const isDevBuild = identity.startsWith('dev:')
  const devHooksRegistered = await detectDevModeFromSettings(projectDir, homeDir)
  const devModeFlag = (await io.getProjectStatus())?.devMode ?? false
  const verdict: DoctorBuildIdentityResult['verdict'] = !devHooksRegistered
    ? 'published'
    : devModeFlag
      ? 'dev-consistent'
      : 'dev-flag-off'
  const buildIdentity: DoctorBuildIdentityResult = { identity, isDevBuild, devHooksRegistered, devModeFlag, verdict }
```

(e) Add `buildIdentity,` to the returned object (alongside `statusline`, `apiKeys`).

- [ ] **Step 4: Run test to verify it passes**

Run: `pnpm --filter @sidekick/core test -- doctor-engine`
Expected: PASS (all three cases).

- [ ] **Step 5: Commit**

```bash
git add packages/sidekick-core/src/doctor-engine.ts packages/sidekick-core/src/__tests__/doctor-engine.test.ts
git commit -m "feat(core): doctor build-identity / dev-mode consistency check (sidekick-ftsa)"
```

---

## Task 4: Doctor `build-identity` — render, `--only`, `--fix` (C2 surface)

**Files:**
- Modify: `packages/sidekick-cli/src/commands/setup/doctor.ts` (check name, render block, fix block)
- Test: `packages/sidekick-cli/src/commands/setup/__tests__/doctor.test.ts` (add cases; file exists)

- [ ] **Step 1: Write the failing test**

Add to the doctor CLI test (model the harness on the existing tests in that file — they call `runDoctor(projectDir, logger, captureStream, { homeDir, only, fix })`):

```typescript
it('renders the build-identity verdict line', async () => {
  // projectDir/homeDir set up by the file's existing temp-dir helper; write dev hooks:
  await fs.mkdir(path.join(projectDir, '.claude'), { recursive: true })
  await fs.writeFile(path.join(projectDir, '.claude', 'settings.local.json'),
    JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: 'command', command: 'scripts/dev-sidekick/stop' }] }] } }))
  let out = ''
  const stream = { write: (s: string) => { out += s; return true } } as any
  await runDoctor(projectDir, logger, stream, { homeDir, only: 'build-identity' })
  expect(out).toMatch(/Build identity/i)
  expect(out).toMatch(/dev hooks installed but devMode flag is off|dev-mode active/i)
})
```

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm --filter @sidekick/cli test -- setup/__tests__/doctor`
Expected: FAIL — `build-identity` is not a known check (`--only` throws) / no render line.

- [ ] **Step 3: Wire the check name, render, and fix**

In `packages/sidekick-cli/src/commands/setup/doctor.ts`:

(a) Add `'build-identity'` to `DOCTOR_CHECK_NAMES` (the `as const` array near line 50):

```typescript
const DOCTOR_CHECK_NAMES = [
  'api-keys',
  'statusline',
  'gitignore',
  'plugin',
  'liveness',
  'zombies',
  'auto-config',
  'shell-alias',
  'llm-config',
  'legacy-state',
  'build-identity',
] as const
```

(b) In `runDoctor`, inside the rendering section (where `shouldRun('statusline')` etc. render), add:

```typescript
if (shouldRun('build-identity')) {
  const bi = result.buildIdentity
  const icon = bi.verdict === 'dev-flag-off' ? '⚠' : '✓'
  const detail =
    bi.verdict === 'dev-consistent'
      ? 'dev-mode active & consistent'
      : bi.verdict === 'dev-flag-off'
        ? 'dev hooks installed but devMode flag is off'
        : 'published install'
  stdout.write(`${icon} Build identity: ${bi.identity} — ${detail}\n`)
}
```

(c) In `runDoctorFixes`, add a fix block (alongside the other `shouldFix(...)` blocks). It re-asserts the flag only in the `dev-flag-off` state:

```typescript
if (shouldFix('build-identity') && doctorResult?.buildIdentity.verdict === 'dev-flag-off') {
  stdout.write('Fixing: Build identity (re-asserting devMode flag)\n')
  const setupService = new SetupStatusService(projectDir, { homeDir, logger })
  await setupService.setDevMode(true)
  stdout.write('  ✓ devMode flag re-asserted to true\n')
  fixedCount++
}
```

(`SetupStatusService` is already imported in this file; confirm and reuse the existing import.)

- [ ] **Step 4: Run test to verify it passes**

Run: `pnpm --filter @sidekick/cli test -- setup/__tests__/doctor`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/sidekick-cli/src/commands/setup/doctor.ts packages/sidekick-cli/src/commands/setup/__tests__/doctor.test.ts
git commit -m "feat(cli): doctor build-identity render + --only + --fix flag re-assert (sidekick-ftsa)"
```

---

## Task 5: Statusline `devIndicator` config (C3 config)

**Files:**
- Modify: `packages/feature-statusline/src/types.ts` (schema + default)
- Modify: `assets/sidekick/defaults/features/statusline.defaults.yaml` (defaults + format token)
- Test: `packages/feature-statusline/src/__tests__/types.test.ts` (add case; create if absent)

- [ ] **Step 1: Write the failing test**

```typescript
import { describe, it, expect } from 'vitest'
import { StatuslineConfigSchema, DEFAULT_STATUSLINE_CONFIG } from '../types.js'

describe('StatuslineConfig devIndicator', () => {
  it('default config carries a devIndicator with enabled + label', () => {
    expect(DEFAULT_STATUSLINE_CONFIG.devIndicator).toEqual({ enabled: true, label: '🛠 dev' })
  })
  it('schema fills devIndicator default when omitted', () => {
    const parsed = StatuslineConfigSchema.parse({ ...DEFAULT_STATUSLINE_CONFIG, devIndicator: undefined })
    expect(parsed.devIndicator.enabled).toBe(true)
    expect(parsed.devIndicator.label).toBe('🛠 dev')
  })
})
```

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm --filter @sidekick/feature-statusline test -- types`
Expected: FAIL — `devIndicator` is undefined / not in schema.

- [ ] **Step 3: Add the schema field, default, and YAML**

(a) In `packages/feature-statusline/src/types.ts`, add to `StatuslineConfigSchema` (after the `theme` block, before the closing `})` on line 116). `.optional().default(...)` keeps existing parsed configs valid:

```typescript
  devIndicator: z
    .object({
      enabled: z.boolean(),
      label: z.string(),
    })
    .optional()
    .default({ enabled: true, label: '🛠 dev' }),
```

(b) In `DEFAULT_STATUSLINE_CONFIG` (line 125), add the field (it is required in the inferred output type):

```typescript
  devIndicator: { enabled: true, label: '🛠 dev' },
```

(c) In `assets/sidekick/defaults/features/statusline.defaults.yaml`, add a `devIndicator` block (sibling of `theme:`/`thresholds:`):

```yaml
  devIndicator:
    enabled: true
    label: '🛠 dev'
```

(d) In the same YAML, **prepend** the `{devMode}` token to the existing `format:` string so the indicator is leftmost and silent off-dev. Read the current `format:` value and insert `{devMode,suffix=' | '}` at its start (do not rewrite the rest of the string). Do the same for the `format:` literal in `DEFAULT_STATUSLINE_CONFIG` (types.ts) so test fixtures and defaults agree.

- [ ] **Step 4: Run test to verify it passes**

Run: `pnpm --filter @sidekick/feature-statusline test -- types`
Expected: PASS. Then `pnpm --filter @sidekick/feature-statusline typecheck` — fix any other `StatuslineConfig` literal that now requires `devIndicator` (add `{ enabled: true, label: '🛠 dev' }`).

- [ ] **Step 5: Commit**

```bash
git add packages/feature-statusline/src/types.ts assets/sidekick/defaults/features/statusline.defaults.yaml packages/feature-statusline/src/__tests__/types.test.ts
git commit -m "feat(statusline): devIndicator config + {devMode} token in default format (sidekick-ftsa)"
```

---

## Task 6: Statusline `{devMode}` token — view-model + formatter (C3 render)

The token value is computed upstream in the view model (keeps the formatter free of `fs`/build-identity calls), then mapped to a `{devMode}` token.

**Files:**
- Modify: `packages/feature-statusline/src/types.ts` (`StatuslineViewModel` field)
- Modify: `packages/feature-statusline/src/statusline-service.ts` (compute `devMode` in `buildViewModel`)
- Modify: `packages/feature-statusline/src/formatter.ts` (rawTokens + colorize case)
- Test: `packages/feature-statusline/src/__tests__/formatter.test.ts` (add cases; file exists)

- [ ] **Step 1: Write the failing test**

```typescript
import { describe, it, expect } from 'vitest'
import { Formatter } from '../formatter.js'
import { DEFAULT_STATUSLINE_CONFIG } from '../types.js'

function makeViewModel(overrides: Record<string, unknown>): any {
  // Minimal view model; extend the file's existing fixture if it has one.
  return {
    model: 'opus', contextWindow: '200k', tokenUsageActual: '1k', tokenUsageEffective: '1k',
    tokenPercentageActual: '1%', tokenPercentageEffective: '1%', tokensStatus: 'normal',
    cost: '$0', costStatus: 'normal', duration: '1m', cwd: '~/p', branch: 'main', branchColor: 'green',
    branchWT: 'main', projectDirShort: 'p', projectDirFull: '~/p', worktreeName: '', displayMode: 'normal',
    summary: '', title: '', warningCount: 0, errorCount: 0, logStatus: 'normal', personaName: '',
    devMode: '', ...overrides,
  }
}

describe('{devMode} token', () => {
  const fmt = new Formatter({ theme: DEFAULT_STATUSLINE_CONFIG.theme, useColors: false })

  it('renders the label when devMode value is set', () => {
    const out = fmt.format('{devMode,suffix=" | "}END', makeViewModel({ devMode: '🛠 dev' }))
    expect(out).toContain('🛠 dev')
    expect(out).toContain('| END')
  })

  it('is silent (token + suffix collapse) when devMode is empty', () => {
    const out = fmt.format('{devMode,suffix=" | "}END', makeViewModel({ devMode: '' }))
    expect(out).toBe('END')
  })
})
```

(Match the real `Formatter.format(...)` method name/signature used by the existing tests in this file; adjust the call if it differs.)

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm --filter @sidekick/feature-statusline test -- formatter`
Expected: FAIL — `{devMode}` resolves to empty even when set (not in `rawTokens`).

- [ ] **Step 3: Wire the view model + formatter**

(a) In `packages/feature-statusline/src/types.ts`, add to `StatuslineViewModel` (after `personaName`, ~line 259):

```typescript
  /** Dev-mode indicator label (e.g. "🛠 dev") when running a dev build; empty string otherwise. */
  devMode: string
```

(b) In `packages/feature-statusline/src/statusline-service.ts`, import `computeBuildIdentity` from `@sidekick/core` (add to the existing `@sidekick/core` import block, ~lines 10-28). Then in `buildViewModel`, before the `return {`:

```typescript
    const buildId = computeBuildIdentity()
    const devMode =
      this.config.devIndicator.enabled && buildId.startsWith('dev:') ? this.config.devIndicator.label : ''
```

and add `devMode,` to the returned view-model object (after `personaName`).

(c) In `packages/feature-statusline/src/formatter.ts`, add to the `rawTokens` object (after `personaName: viewModel.personaName,`, ~line 222):

```typescript
      devMode: viewModel.devMode,
```

and add a case in `colorizeToken` before `default:` (~line 389):

```typescript
      case 'devMode':
        return this.colorize(value, (this.theme.colors as Record<string, string>).devMode ?? 'yellow')
```

- [ ] **Step 4: Run test to verify it passes**

Run: `pnpm --filter @sidekick/feature-statusline test -- formatter`
Expected: PASS (label rendered when set; silent when empty).

- [ ] **Step 5: Commit**

```bash
git add packages/feature-statusline/src/types.ts packages/feature-statusline/src/statusline-service.ts packages/feature-statusline/src/formatter.ts packages/feature-statusline/src/__tests__/formatter.test.ts
git commit -m "feat(statusline): {devMode} token resolved from build identity (sidekick-ftsa)"
```

---

## Task 7: `setup --write-status` detect-only writer (D)

**Files:**
- Modify: `packages/sidekick-cli/src/commands/setup/helpers.ts` (`SetupCommandOptions.writeStatus`)
- Create: `packages/sidekick-cli/src/commands/setup/write-status.ts` (`runWriteStatus`)
- Modify: `packages/sidekick-cli/src/commands/setup/index.ts` (route)
- Modify: `packages/sidekick-cli/src/cli.ts` (parse `--write-status` → option)
- Test: `packages/sidekick-cli/src/commands/setup/__tests__/write-status.test.ts` (create)

- [ ] **Step 1: Write the failing test**

```typescript
import { describe, it, expect, afterEach, vi } from 'vitest'
import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import { SetupStatusService } from '@sidekick/core'
import { runWriteStatus } from '../write-status.js'

const logger = { trace: vi.fn(), debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), fatal: vi.fn(), child: () => logger } as any
const tmpDirs: string[] = []
afterEach(async () => { await Promise.all(tmpDirs.splice(0).map((d) => fs.rm(d, { recursive: true, force: true }))) })
async function tmp(): Promise<string> { const d = await fs.mkdtemp(path.join(os.tmpdir(), 'sk-ws-')); tmpDirs.push(d); return d }

describe('runWriteStatus', () => {
  it('writes both status files and preserves an existing devMode flag', async () => {
    const projectDir = await tmp(); const homeDir = await tmp()
    const svc = new SetupStatusService(projectDir, { homeDir })
    await svc.setDevMode(true) // pre-existing dev-mode state

    const out = { write: (_: string) => true } as any
    const res = await runWriteStatus(projectDir, logger, out, { homeDir })
    expect(res.exitCode).toBe(0)

    const user = await svc.getUserStatus()
    const project = await svc.getProjectStatus()
    expect(user).not.toBeNull()
    expect(project).not.toBeNull()
    expect(project?.devMode).toBe(true) // preserved, not clobbered
  })
})
```

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm --filter @sidekick/cli test -- write-status`
Expected: FAIL — `../write-status.js` does not exist.

- [ ] **Step 3: Implement the writer, the option, the route, and the flag**

(a) Create `packages/sidekick-cli/src/commands/setup/write-status.ts`:

```typescript
import os from 'node:os'
import type { Logger } from '@sidekick/core'
import { SetupStatusService } from '@sidekick/core'
import type { UserSetupStatus, ProjectSetupStatus } from '@sidekick/types'
import type { SetupCommandResult } from './helpers.js'

/**
 * Detect current state and write the user + project setup-status.json files
 * WITHOUT mutating any config (no plugin install, statusline, gitignore, alias).
 * Preserves fields owned by other subsystems (notably the dev-mode flag).
 */
export async function runWriteStatus(
  projectDir: string,
  logger: Logger,
  stdout: NodeJS.WritableStream,
  options: { homeDir?: string }
): Promise<SetupCommandResult> {
  const homeDir = options.homeDir ?? os.homedir()
  const setupService = new SetupStatusService(projectDir, { homeDir, logger })

  const statusline = await setupService.detectActualStatusline()
  const orDetection = await setupService.detectAllApiKeys('OPENROUTER_API_KEY', true)
  const existingUser = await setupService.getUserStatus()
  const existingProject = await setupService.getProjectStatus()
  const now = new Date().toISOString()

  const userStatus: UserSetupStatus = {
    version: 1,
    lastUpdatedAt: now,
    preferences: existingUser?.preferences ?? {
      autoConfigureProjects: true,
      defaultStatuslineScope: 'user',
      defaultApiKeyScope: 'user',
    },
    statusline,
    apiKeys: {
      OPENROUTER_API_KEY: setupService.buildUserApiKeyStatus(orDetection),
      OPENAI_API_KEY: SetupStatusService.userApiKeyStatusFromHealth('not-required'),
    },
  }
  await setupService.writeUserStatus(userStatus)

  const projectStatus: ProjectSetupStatus = {
    version: 1,
    lastUpdatedAt: now,
    autoConfigured: existingProject?.autoConfigured ?? false,
    statusline,
    apiKeys: {
      OPENROUTER_API_KEY: setupService.buildProjectApiKeyStatus(orDetection),
      OPENAI_API_KEY: SetupStatusService.projectApiKeyStatusFromHealth('not-required'),
    },
    gitignore: existingProject?.gitignore ?? 'unknown',
    ...(existingProject?.devMode !== undefined && { devMode: existingProject.devMode }),
  }
  await setupService.writeProjectStatus(projectStatus)

  stdout.write(`Wrote user + project setup-status.json (no config changed). statusline=${statusline}\n`)
  return { exitCode: 0 }
}
```

(b) In `packages/sidekick-cli/src/commands/setup/helpers.ts`, add to `SetupCommandOptions`:

```typescript
  /** Detect current state and write status files only — no config mutation. */
  writeStatus?: boolean
```

(c) In `packages/sidekick-cli/src/commands/setup/index.ts`, route early in `handleSetupCommand` (after the `options.help` block, before `options.checkOnly`):

```typescript
  if (options.writeStatus) {
    const { runWriteStatus } = await import('./write-status.js')
    return runWriteStatus(projectDir, logger, stdout, { homeDir: options.homeDir })
  }
```

(d) In `packages/sidekick-cli/src/cli.ts`: add `'write-status'` to the `CLI_OPTIONS.boolean` array (line 113), and pass it through in the setup options object (line 600-619):

```typescript
      writeStatus: parsed.writeStatus,
```

(Note: `parserConfiguration['camel-case-expansion']` is `false` at cli.ts:171, so declare the parsed key explicitly. Add the alias mapping if the file maps kebab flags to camel keys; otherwise read `parsed['write-status']` and assign `writeStatus: Boolean(parsed['write-status'])`. Verify against how `statuslineScope`/`api-key-scope` are mapped in this file and match that exact mechanism.)

- [ ] **Step 4: Run test to verify it passes**

Run: `pnpm --filter @sidekick/cli test -- write-status`
Expected: PASS (both files written, devMode preserved).

- [ ] **Step 5: Commit**

```bash
git add packages/sidekick-cli/src/commands/setup/write-status.ts packages/sidekick-cli/src/commands/setup/helpers.ts packages/sidekick-cli/src/commands/setup/index.ts packages/sidekick-cli/src/cli.ts packages/sidekick-cli/src/commands/setup/__tests__/write-status.test.ts
git commit -m "feat(cli): setup --write-status detect-only status writer (sidekick-ftsa)"
```

---

## Task 8: Docs + full verification

**Files:**
- Modify: `docs/design/CLI.md` (document `setup --write-status` and `doctor --only=build-identity`)
- Modify: `docs/design/FEATURE-STATUSLINE.md` (document the `{devMode}` token + `devIndicator` config)

- [ ] **Step 1: Update docs**

Add a short subsection to `docs/design/CLI.md` describing `setup --write-status` (detect-only, preserves devMode) and the new `build-identity` doctor check (`--only=build-identity`, `--fix` re-asserts the flag). Add the `{devMode}` token + `devIndicator: { enabled, label }` to the statusline config/token tables in `docs/design/FEATURE-STATUSLINE.md`.

- [ ] **Step 2: Full build + typecheck + lint + tests**

Run:
```bash
pnpm build && pnpm typecheck && pnpm lint
pnpm --filter @sidekick/core test -- --exclude '**/{ipc,ipc-service,daemon-client}.test.ts'
pnpm --filter @sidekick/cli test
pnpm --filter @sidekick/feature-statusline test
```
Expected: all green. (IPC tests need an unsandboxed run; the user runs `INTEGRATION_TESTS=1 pnpm test` outside the sandbox.)

- [ ] **Step 3: Manual smoke (dev-mode active)**

```bash
pnpm sidekick doctor --only=build-identity
```
Expected: a `Build identity: dev:<fp> — …` line reflecting the current dev/flag state.

- [ ] **Step 4: Commit**

```bash
git add docs/design/CLI.md docs/design/FEATURE-STATUSLINE.md
git commit -m "docs(dev-mode): document write-status, build-identity check, devMode token (sidekick-ftsa)"
```

---

## Completion gate + delivery (after Task 8)

Per project workflow:
1. `quality-reviewer` agent — review the full diff against this plan and the spec.
2. Address findings.
3. `simplify` skill — on the changed code.
4. Address findings.
5. `verify-checklist` skill — evidence (build/typecheck/lint/tests output).
6. `finishing-a-development-branch` → push branch, open PR to `main` (do NOT merge).
7. `wait-for-pr-comments` → triage Copilot, fix, reply/resolve.
8. `bd close sidekick-ftsa` after merge.
