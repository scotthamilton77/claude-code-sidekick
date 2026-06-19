# Reminders-Only Mode Implementation Plan

> **For agentic workers:** Implement this plan task-by-task using the `test-driven-development` skill (red-green-refactor per task). For subagent dispatch, invoke one fresh subagent per task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Let a user run Sidekick with only reminders (and, independently, a persona) injected — no session-summary LLM generation and no Sidekick statusline — configurable via `setup`, the `config` CLI, and reported by `doctor`.

**Architecture:** Enforce the existing `session-summary.enabled` flag at the single analysis chokepoint (`performAnalysis`), add a `resumeMessages` flag (default `false`) mirroring `snarkyMessages`, and make the setup statusline path scope-aware with detection/removal. Persona selection/recovery stays untouched so persona remains independent.

**Tech Stack:** TypeScript (ESM), Vitest, pnpm workspaces, `yaml` (comment-preserving writes), yargs-parser.

**Spec:** `docs/superpowers/specs/2026-06-19-reminders-only-mode-design.md`

---

## File Structure

| File | Responsibility | Change |
|---|---|---|
| `packages/feature-session-summary/src/types.ts` | Config type + defaults | Add `resumeMessages` field + default `false` |
| `packages/feature-session-summary/src/handlers/update-summary.ts` | Analysis + side-effects | Gate `performAnalysis` on `enabled`; gate resume on `resumeMessages`; export `performAnalysis` |
| `packages/feature-session-summary/src/handlers/__tests__/analysis-steps.test.ts` | Side-effect tests | Fix resume test; add resume-skip + default tests |
| `packages/feature-session-summary/src/handlers/__tests__/update-summary.test.ts` | Handler tests | Add enabled-gate behavior test |
| `assets/sidekick/defaults/features/session-summary.defaults.yaml` | Shipped defaults | Add `resumeMessages: false`; clarify `enabled` |
| `packages/sidekick-cli/src/commands/setup/helpers.ts` | Statusline + config writes | `classifyStatusLine`, `removeStatusline`, scope-aware feature writes, detection in `configureStatusline` |
| `packages/sidekick-cli/src/commands/setup/__tests__/helpers.test.ts` | Helper tests | New/extended |
| `packages/sidekick-cli/src/cli.ts` | Flag parsing | `--statusline`/`--no-statusline`, `--session-summary`/`--no-session-summary` |
| `packages/sidekick-cli/src/commands/setup/scripted.ts` | Non-interactive setup | Handle new flags via scope-aware writes |
| `packages/sidekick-cli/src/commands/setup/index.ts` | Interactive wizard | Statusline yes/no → scope → insight toggles; off ⇒ session-summary off + remove |
| `packages/sidekick-cli/src/commands/setup/doctor.ts` | Health report | `session-summary` check + cross-scope statusline advisory |
| `docs/design/FEATURE-SESSION-SUMMARY.md`, `FEATURE-RESUME.md`, `FEATURE-STATUSLINE.md` | Design docs | Document gates + precedence |
| `docs/USER-GUIDE.md`, root `README.md` | User docs | Reminders-only recipe |
| `packages/sidekick-plugin/skills/sidekick-setup/resources/FEATURES.md`, `STATUSLINE.md`, `SKILL.md` | Skill docs | New flag/setting docs |

**Test command (sandbox-safe, excludes IPC):**
`pnpm --filter @sidekick/core test` and `pnpm --filter @sidekick/feature-session-summary test` and `pnpm --filter @sidekick/cli test`
**Per-file:** `pnpm --filter <pkg> test -- <path> -t '<name>'`
**Final gate:** `pnpm build && pnpm typecheck && pnpm lint`

---

## Phase 1 — Core runtime gating

### Task 1: Add `resumeMessages` config field + default

**Files:**
- Modify: `packages/feature-session-summary/src/types.ts:55` and `:109`
- Modify: `assets/sidekick/defaults/features/session-summary.defaults.yaml:56`
- Test: `packages/feature-session-summary/src/handlers/__tests__/analysis-steps.test.ts`

- [ ] **Step 1: Write the failing test** (append to the `orchestrateSideEffects` describe block, after the snarky-skip test ~line 498)

```typescript
  it('default config has resumeMessages disabled', () => {
    expect(DEFAULT_SESSION_SUMMARY_CONFIG.resumeMessages).toBe(false)
  })
```

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm --filter @sidekick/feature-session-summary test -- analysis-steps.test.ts -t 'resumeMessages disabled'`
Expected: FAIL — `resumeMessages` is `undefined`, not `false`.

- [ ] **Step 3: Add the type field.** In `types.ts`, add after line 55 (`snarkyMessages: boolean`):

```typescript
  snarkyMessages: boolean
  /** Generate resume ("welcome back") messages. Default false — more tokens than benefit. */
  resumeMessages: boolean
```

In `DEFAULT_SESSION_SUMMARY_CONFIG`, add after line 109 (`snarkyMessages: true,`):

```typescript
  snarkyMessages: true,
  resumeMessages: false,
```

- [ ] **Step 4: Add the YAML default.** In `session-summary.defaults.yaml`, after `snarkyMessages: true` (line 56):

```yaml
  snarkyMessages: true
  # Generate resume ("welcome back") messages. Default false — historically more
  # tokens than benefit. Set true to re-enable. Requires `enabled: true`.
  resumeMessages: false
```

Also update the comment on `enabled` (line 6) to:

```yaml
# Master switch for the session-summary feature. When false, NO session-summary
# LLM generation occurs (analysis/title/intent, snarky comment, resume message).
# Persona selection/injection is independent and unaffected.
enabled: true
```

- [ ] **Step 5: Run test to verify it passes**

Run: `pnpm --filter @sidekick/feature-session-summary test -- analysis-steps.test.ts -t 'resumeMessages disabled'`
Expected: PASS.

- [ ] **Step 6: Commit**

```bash
git add packages/feature-session-summary/src/types.ts assets/sidekick/defaults/features/session-summary.defaults.yaml packages/feature-session-summary/src/handlers/__tests__/analysis-steps.test.ts
git commit -m "feat(session-summary): add resumeMessages config flag (default false)"
```

---

### Task 2: Gate resume generation on `resumeMessages`

**Files:**
- Modify: `packages/feature-session-summary/src/handlers/update-summary.ts:502-505`
- Modify (fix existing): `packages/feature-session-summary/src/handlers/__tests__/analysis-steps.test.ts:458-475`
- Test: same test file

- [ ] **Step 1: Fix the existing resume test** so it does not break under the new default. Replace the config arg at `analysis-steps.test.ts:469` inside the `'generates resume message when no resume exists yet'` test:

```typescript
      { ...DEFAULT_SESSION_SUMMARY_CONFIG, snarkyMessages: false, resumeMessages: true }, // disable snarky, enable resume
```

- [ ] **Step 2: Write the failing test** (append after the snarky-skip test):

```typescript
  it('skips resume message when resumeMessages config is false', async () => {
    const updated = createMockSummary()
    llm.queueResponses(['Snarky comment'])

    // resumeMessages false (default); snarky stays on so something still runs
    const config = { ...DEFAULT_SESSION_SUMMARY_CONFIG, resumeMessages: false }

    await orchestrateSideEffects(
      ctx,
      createEventContext(),
      SESSION_ID,
      summaryState,
      config,
      null, // initial analysis would normally trigger resume (no resume exists)
      updated
    )

    const requests = llm.recordedRequests
    const hasResume = requests.some((r) => r.messages[0].content.includes('Resume:'))
    expect(hasResume).toBe(false)
  })
```

- [ ] **Step 3: Run test to verify it fails**

Run: `pnpm --filter @sidekick/feature-session-summary test -- analysis-steps.test.ts -t 'skips resume message'`
Expected: FAIL — resume currently generates regardless of config.

- [ ] **Step 4: Add the gate.** In `update-summary.ts`, replace lines 502-505:

```typescript
  // Resume message: generate when pivot detected OR when no resume exists yet,
  // and only when resume generation is enabled.
  // @see docs/design/FEATURE-RESUME.md §3.2
  const hasResume = await resumeMessageExists(summaryState, sessionId)
  if (config.resumeMessages && (updatedSummary.pivot_detected || !hasResume)) {
    sideEffects.push(generateResumeMessage(ctx, summaryState, eventContext, updatedSummary, config))
  }
```

- [ ] **Step 5: Run tests to verify they pass**

Run: `pnpm --filter @sidekick/feature-session-summary test -- analysis-steps.test.ts`
Expected: PASS (including the fixed resume test and the new skip test).

- [ ] **Step 6: Commit**

```bash
git add packages/feature-session-summary/src/handlers/update-summary.ts packages/feature-session-summary/src/handlers/__tests__/analysis-steps.test.ts
git commit -m "feat(session-summary): gate resume generation on resumeMessages flag"
```

---

### Task 3: Enforce `enabled` at the analysis chokepoint

**Files:**
- Modify: `packages/feature-session-summary/src/handlers/update-summary.ts:566` (`performAnalysis` — add gate + export)
- Test: `packages/feature-session-summary/src/handlers/__tests__/update-summary.test.ts`

Rationale: all four dispatch paths funnel through `performAnalysis`. `ensurePersonaForSession` runs earlier in `updateSessionSummary` (line 120) and must stay reachable, so the gate goes in `performAnalysis`, not at the top of `updateSessionSummary`.

- [ ] **Step 1: Write the failing test.** In `update-summary.test.ts`, import `performAnalysis` and `MockConfigService`, then add (mirror the existing event construction used elsewhere in this file for the `UserPrompt` event; if the file has a `makeTranscriptEvent`/inline event helper, reuse it):

```typescript
import { performAnalysis } from '../update-summary.js'
import { MockConfigService } from '@sidekick/testing-fixtures'

it('skips analysis entirely when session-summary is disabled', async () => {
  const config = new MockConfigService()
  config.set({ features: { 'session-summary': { enabled: false } } })
  const disabledCtx = createMockDaemonContext({
    config,
    logger,
    llm,
    assets,
    transcript,
    stateService,
    paths: {
      projectDir: tempDir,
      userConfigDir: path.join(tempDir, '.sidekick'),
      projectConfigDir: path.join(tempDir, '.sidekick'),
    },
  })

  // Construct the same UserPrompt TranscriptEvent shape the other tests in this
  // file build (sessionId = SESSION constant, payload.lineNumber set).
  const event = makeUserPromptEvent() // reuse this file's existing event builder

  await performAnalysis(event, disabledCtx, summaryState, 'user_prompt_forced')

  expect(llm.recordedRequests.length).toBe(0)
  const summary = await summaryState.sessionSummary.read(event.context.sessionId)
  expect(summary.data).toBeNull()
})
```

(If no event builder exists in the file, construct the event inline matching the `TranscriptEvent` shape used by the other `updateSessionSummary` tests in this same file.)

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm --filter @sidekick/feature-session-summary test -- update-summary.test.ts -t 'skips analysis entirely'`
Expected: FAIL — `performAnalysis` is not exported (import error) / LLM is called.

- [ ] **Step 3: Add the gate and export.** In `update-summary.ts`, change the `performAnalysis` declaration (line 566) to `export async function performAnalysis(` and insert the gate immediately after the `const { sessionId } = eventContext` line (before the `try {`):

```typescript
export async function performAnalysis(
  event: TranscriptEvent,
  ctx: DaemonContext,
  summaryState: SessionSummaryStateAccessors,
  reason: 'user_prompt_forced' | 'countdown_reached' | 'compaction_reset' | 'bulk_replay_complete'
): Promise<void> {
  const { context: eventContext, payload } = event
  const { sessionId } = eventContext

  // Gate: when the session-summary feature is disabled, do no LLM generation
  // (analysis, snarky, resume). Persona selection/recovery is independent and
  // already handled in createFirstSummary / updateSessionSummary before dispatch.
  if (!ctx.config.getFeature<SessionSummaryConfig>('session-summary').enabled) {
    ctx.logger.debug('Session summary disabled; skipping analysis', { sessionId, reason })
    return
  }

  try {
```

- [ ] **Step 4: Run test to verify it passes**

Run: `pnpm --filter @sidekick/feature-session-summary test -- update-summary.test.ts -t 'skips analysis entirely'`
Expected: PASS — no LLM request, no summary written.

- [ ] **Step 5: Regression — full package tests**

Run: `pnpm --filter @sidekick/feature-session-summary test`
Expected: PASS. Confirms persona recovery (`ensurePersonaForSession`) tests still pass since the gate is downstream of it.

- [ ] **Step 6: Commit**

```bash
git add packages/feature-session-summary/src/handlers/update-summary.ts packages/feature-session-summary/src/handlers/__tests__/update-summary.test.ts
git commit -m "feat(session-summary): enforce enabled flag to gate all generation"
```

---

## Phase 2 — Statusline detection, removal, scope-aware writes

### Task 4: `classifyStatusLine` pure helper

**Files:**
- Modify: `packages/sidekick-cli/src/commands/setup/helpers.ts` (add near `STATUSLINE_COMMAND`, line 57)
- Test: `packages/sidekick-cli/src/commands/setup/__tests__/helpers.test.ts`

- [ ] **Step 1: Write the failing test**

```typescript
import { classifyStatusLine } from '../helpers.js'

describe('classifyStatusLine', () => {
  it('classifies sidekick command', () => {
    expect(classifyStatusLine({ type: 'command', command: 'npx @scotthamilton77/sidekick statusline --project-dir=$CLAUDE_PROJECT_DIR' })).toBe('sidekick')
  })
  it('classifies dev-mode command', () => {
    expect(classifyStatusLine({ type: 'command', command: 'node scripts/dev-sidekick/statusline.js' })).toBe('dev-mode')
  })
  it('classifies foreign command', () => {
    expect(classifyStatusLine({ type: 'command', command: '~/.claude/my-status.sh' })).toBe('foreign')
  })
  it('classifies missing entry as none', () => {
    expect(classifyStatusLine(undefined)).toBe('none')
  })
})
```

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm --filter @sidekick/cli test -- helpers.test.ts -t 'classifyStatusLine'`
Expected: FAIL — `classifyStatusLine` not exported.

- [ ] **Step 3: Implement.** In `helpers.ts` after `STATUSLINE_COMMAND` (line 57):

```typescript
export type StatusLineKind = 'sidekick' | 'dev-mode' | 'foreign' | 'none'

/** Classify an existing settings.json statusLine entry by ownership. */
export function classifyStatusLine(existing: { command?: string } | undefined): StatusLineKind {
  const command = existing?.command
  if (!command) return 'none'
  if (command.includes('dev-sidekick')) return 'dev-mode'
  if (command.includes('@scotthamilton77/sidekick') || command.includes('sidekick statusline')) return 'sidekick'
  return 'foreign'
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `pnpm --filter @sidekick/cli test -- helpers.test.ts -t 'classifyStatusLine'`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/sidekick-cli/src/commands/setup/helpers.ts packages/sidekick-cli/src/commands/setup/__tests__/helpers.test.ts
git commit -m "feat(setup): add classifyStatusLine ownership helper"
```

---

### Task 5: Detection-aware `configureStatusline` + `removeStatusline` + cross-scope detection

**Files:**
- Modify: `packages/sidekick-cli/src/commands/setup/helpers.ts:83-101`
- Test: `packages/sidekick-cli/src/commands/setup/__tests__/helpers.test.ts`

- [ ] **Step 1: Write failing tests** (use a temp dir for settings paths)

```typescript
import { configureStatusline, removeStatusline, detectStatuslineScopes } from '../helpers.js'
import { readSettingsFile, writeSettingsFile } from '../../../utils/settings.js'
import * as os from 'node:os'
import * as path from 'node:path'
import * as fs from 'node:fs/promises'

describe('configureStatusline detection', () => {
  let dir: string
  beforeEach(async () => { dir = await fs.mkdtemp(path.join(os.tmpdir(), 'sl-')) })

  it('does not overwrite a foreign statusline (returns "foreign")', async () => {
    const p = path.join(dir, 'settings.json')
    await writeSettingsFile(p, { statusLine: { type: 'command', command: '~/me.sh' } })
    const result = await configureStatusline(p)
    expect(result).toBe('foreign')
    const after = await readSettingsFile(p)
    expect((after.statusLine as { command: string }).command).toBe('~/me.sh')
  })

  it('writes when none present (returns "written")', async () => {
    const p = path.join(dir, 'settings.json')
    expect(await configureStatusline(p)).toBe('written')
    const after = await readSettingsFile(p)
    expect((after.statusLine as { command: string }).command).toContain('@scotthamilton77/sidekick')
  })

  it('removeStatusline removes only sidekick entry', async () => {
    const p = path.join(dir, 'settings.json')
    await writeSettingsFile(p, { statusLine: { type: 'command', command: 'npx @scotthamilton77/sidekick statusline' }, other: 1 })
    expect(await removeStatusline(p)).toBe('removed')
    const after = await readSettingsFile(p)
    expect(after.statusLine).toBeUndefined()
    expect(after.other).toBe(1)
  })

  it('removeStatusline leaves a foreign entry', async () => {
    const p = path.join(dir, 'settings.json')
    await writeSettingsFile(p, { statusLine: { type: 'command', command: '~/me.sh' } })
    expect(await removeStatusline(p)).toBe('foreign')
    const after = await readSettingsFile(p)
    expect((after.statusLine as { command: string }).command).toBe('~/me.sh')
  })
})
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `pnpm --filter @sidekick/cli test -- helpers.test.ts -t 'configureStatusline detection'`
Expected: FAIL — new return contract / `removeStatusline` missing.

- [ ] **Step 3: Implement.** Replace `configureStatusline` (helpers.ts:83-101) and add helpers:

```typescript
export type ConfigureStatuslineResult = 'written' | 'dev-mode' | 'foreign'

/**
 * Write Sidekick's statusline into settings.json.
 * - 'dev-mode': dev-mode statusline present, left untouched.
 * - 'foreign':  a non-Sidekick statusline present, NOT overwritten.
 * - 'written':  Sidekick statusline written (or updated).
 */
export async function configureStatusline(settingsPath: string, logger?: Logger): Promise<ConfigureStatuslineResult> {
  const settings = await readSettingsFile(settingsPath)
  const kind = classifyStatusLine(settings.statusLine as { command?: string } | undefined)

  if (kind === 'dev-mode') {
    logger?.warn('Statusline managed by dev-mode, skipping overwrite', { path: settingsPath })
    return 'dev-mode'
  }
  if (kind === 'foreign') {
    logger?.warn('Foreign statusline present, not overwriting', { path: settingsPath })
    return 'foreign'
  }

  settings.statusLine = { type: 'command', command: STATUSLINE_COMMAND }
  await writeSettingsFile(settingsPath, settings)
  logger?.info('Statusline configured', { path: settingsPath })
  return 'written'
}

export type RemoveStatuslineResult = 'removed' | 'dev-mode' | 'foreign' | 'absent'

/** Remove the statusLine entry only if it is Sidekick's. */
export async function removeStatusline(settingsPath: string, logger?: Logger): Promise<RemoveStatuslineResult> {
  const settings = await readSettingsFile(settingsPath)
  const kind = classifyStatusLine(settings.statusLine as { command?: string } | undefined)
  if (kind === 'none') return 'absent'
  if (kind === 'dev-mode') return 'dev-mode'
  if (kind === 'foreign') return 'foreign'

  delete settings.statusLine
  await writeSettingsFile(settingsPath, settings)
  logger?.info('Sidekick statusline removed', { path: settingsPath })
  return 'removed'
}

/** Detect which scopes currently hold a Sidekick statusline. */
export async function detectStatuslineScopes(
  homeDir: string,
  projectDir: string
): Promise<InstallScope[]> {
  const scopes: InstallScope[] = ['user', 'project', 'local']
  const found: InstallScope[] = []
  for (const scope of scopes) {
    const settings = await readSettingsFile(statuslineSettingsPath(scope, homeDir, projectDir))
    if (classifyStatusLine(settings.statusLine as { command?: string } | undefined) === 'sidekick') {
      found.push(scope)
    }
  }
  return found
}
```

- [ ] **Step 4: Update the existing `configureStatusline` caller** in `scripted.ts:113` to match the new return type (handled in Task 7). For now, run the helper tests:

Run: `pnpm --filter @sidekick/cli test -- helpers.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/sidekick-cli/src/commands/setup/helpers.ts packages/sidekick-cli/src/commands/setup/__tests__/helpers.test.ts
git commit -m "feat(setup): detection-aware statusline write + scope-aware removal"
```

---

## Phase 3 — Setup CLI (flags, scripted, wizard)

### Task 6: Add CLI flags

**Files:**
- Modify: `packages/sidekick-cli/src/cli.ts` (`ParsedArgs` ~50-88, `CLI_OPTIONS` ~114-152, `parseArgs` ~186-231)
- Modify: `packages/sidekick-cli/src/commands/setup/helpers.ts:25-51` (`SetupCommandOptions`)
- Test: `packages/sidekick-cli/src/__tests__/cli.test.ts` (mirror existing flag-parse tests)

- [ ] **Step 1: Write failing test** (mirror existing gitignore/personas parse tests in the cli test file):

```typescript
it('parses --no-statusline and --no-session-summary as false', () => {
  const args = parseArgs(['setup', '--no-statusline', '--no-session-summary'])
  expect(args.statusline).toBe(false)
  expect(args.sessionSummary).toBe(false)
})
it('leaves statusline/sessionSummary undefined when not passed', () => {
  const args = parseArgs(['setup'])
  expect(args.statusline).toBeUndefined()
  expect(args.sessionSummary).toBeUndefined()
})
```

- [ ] **Step 2: Run to verify fail**

Run: `pnpm --filter @sidekick/cli test -- cli.test.ts -t 'statusline'`
Expected: FAIL — properties undefined / not parsed.

- [ ] **Step 3: Implement.**
  In `ParsedArgs` add:

```typescript
  statusline?: boolean
  sessionSummary?: boolean
```

  In `CLI_OPTIONS.boolean` add `'statusline'` and `'session-summary'` to the array.

  In `parseArgs`, add detection alongside the existing `hasGitignoreFlag` block:

```typescript
  const hasStatuslineFlag = argv.some((arg) => arg === '--statusline' || arg === '--no-statusline')
  const hasSessionSummaryFlag = argv.some((arg) => arg === '--session-summary' || arg === '--no-session-summary')
```

  And in the returned object (near `gitignore`/`personas`):

```typescript
    statusline: hasStatuslineFlag ? Boolean(parsed.statusline) : undefined,
    sessionSummary: hasSessionSummaryFlag ? Boolean(parsed['session-summary']) : undefined,
```

  In `SetupCommandOptions` (helpers.ts) add:

```typescript
  statusline?: boolean // true = install sidekick statusline, false = disable + remove, undefined = not specified
  sessionSummary?: boolean // true = enable session-summary generation, false = disable, undefined = not specified
```

  Wire these from `parseArgs` output into the `SetupCommandOptions` passed to the setup command (follow how `gitignore`/`personas` are threaded in `cli.ts`).

- [ ] **Step 4: Run to verify pass**

Run: `pnpm --filter @sidekick/cli test -- cli.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/sidekick-cli/src/cli.ts packages/sidekick-cli/src/commands/setup/helpers.ts packages/sidekick-cli/src/__tests__/cli.test.ts
git commit -m "feat(cli): add --statusline and --session-summary setup flags"
```

---

### Task 7: Scripted (non-interactive) handling

**Files:**
- Modify: `packages/sidekick-cli/src/commands/setup/scripted.ts` (`hasScriptingFlags` ~37-51, `runScripted` ~110+)
- Test: `packages/sidekick-cli/src/commands/setup/__tests__/scripted.test.ts`

Scope resolution: statusline writes/removes use `options.statuslineScope ?? 'user'`; feature-config writes use `configSet(path, value, { scope, projectRoot: projectDir, homeDir })` with the same resolved scope. Every branch prints the scope + path.

- [ ] **Step 1: Write failing tests** (mirror the existing scripted tests; assert files + output):

```typescript
it('--no-statusline removes sidekick statusline and disables session-summary', async () => {
  // arrange: sidekick statusline at user scope under a temp home
  // act: runScripted with { statusline: false, statuslineScope: 'user', homeDir, ... }
  // assert: settings.json statusLine removed; features.yaml statusline.enabled=false and session-summary.enabled=false; stdout names the scope+path
})
it('--no-session-summary writes session-summary.enabled=false at chosen scope', async () => {
  // act: runScripted with { sessionSummary: false, statuslineScope: 'project', projectDir, ... }
  // assert: project .sidekick/features.yaml has session-summary.enabled false; stdout names PROJECT scope+path
})
```

(Fill arrange/act/assert bodies following the existing scripted-test setup in this file — temp dirs, `homeDir`, reading back `features.yaml` via `configGet` or file read.)

- [ ] **Step 2: Run to verify fail**

Run: `pnpm --filter @sidekick/cli test -- scripted.test.ts -t 'statusline'`
Expected: FAIL.

- [ ] **Step 3: Implement.** Add to `hasScriptingFlags`:

```typescript
    options.statusline !== undefined ||
    options.sessionSummary !== undefined ||
```

  Update the existing statusline section (scripted.ts:110-121) to use the new return contract and add the disable path. Add a session-summary section. Use `configSet` from `@sidekick/core` for feature writes:

```typescript
  // 1. Configure statusline if specified
  if (options.statusline === true || options.statuslineScope) {
    const scope = options.statuslineScope ?? 'user'
    const settingsPath = statuslineSettingsPath(scope, homeDir, projectDir)
    const result = await configureStatusline(settingsPath, logger)
    if (result === 'written') {
      stdout.write(`✓ Statusline configured (${scope}: ${settingsPath})\n`)
      configuredCount++
    } else if (result === 'dev-mode') {
      stdout.write(`⚠ Statusline managed by dev-mode (skipped) at ${settingsPath}\n`)
    } else {
      stdout.write(`⚠ A non-Sidekick statusline already exists at ${settingsPath}; left unchanged. Use --no-statusline to remove Sidekick's, or edit manually.\n`)
    }
  } else if (options.statusline === false) {
    const scope = options.statuslineScope ?? 'user'
    const settingsPath = statuslineSettingsPath(scope, homeDir, projectDir)
    const result = await removeStatusline(settingsPath, logger)
    stdout.write(`${result === 'removed' ? '✓' : '-'} Sidekick statusline ${result} (${scope}: ${settingsPath})\n`)
    configSet('features.statusline.enabled', 'false', { scope, projectRoot: projectDir, homeDir })
    configSet('features.session-summary.enabled', 'false', { scope, projectRoot: projectDir, homeDir })
    stdout.write(`✓ Session insights disabled (they only render in the statusline) — features.yaml (${scope})\n`)
    configuredCount++
  }

  // Session-summary toggle (independent of statusline disable above)
  if (options.sessionSummary !== undefined) {
    const scope = options.statuslineScope ?? 'user'
    configSet('features.session-summary.enabled', String(options.sessionSummary), { scope, projectRoot: projectDir, homeDir })
    stdout.write(`✓ Session insights ${options.sessionSummary ? 'enabled' : 'disabled'} — features.yaml (${scope})\n`)
    configuredCount++
  }
```

  Add the import: `import { configSet } from '@sidekick/core'`.

- [ ] **Step 4: Run to verify pass**

Run: `pnpm --filter @sidekick/cli test -- scripted.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/sidekick-cli/src/commands/setup/scripted.ts packages/sidekick-cli/src/commands/setup/__tests__/scripted.test.ts
git commit -m "feat(setup): scripted reminders-only + scope-aware statusline/session-summary"
```

---

### Task 8: Interactive wizard flow

**Files:**
- Modify: `packages/sidekick-cli/src/commands/setup/index.ts` (statusline section of the wizard)
- Test: `packages/sidekick-cli/src/commands/setup/__tests__/index.test.ts` (mirror existing wizard tests with scripted stdin)

Flow (using `promptSelect` and `printStatus` from `prompts.ts`):

```
Enable Sidekick statusline?  [yes/no]   (promptSelect, default yes)
  yes →
    choose scope (user/project/local)  (promptSelect, existing pattern)
    detect existing entry at scope:
      - foreign → printStatus('warning', ...); confirm overwrite (promptSelect yes/no); skip if no
      - else → configureStatusline(); printStatus with scope+path
    Configure session insights?
      - analysis (title/intent)  yes/no  → configSet features.session-summary.enabled
      - snarky comment           yes/no  → configSet features.session-summary.settings.snarkyMessages
      - resume message           yes/no  (default no) → configSet features.session-summary.settings.resumeMessages
  no →
    printStatus('info', 'Insights only render in the statusline, so they will be disabled too.')
    detected = detectStatuslineScopes(homeDir, projectDir)
    for each detected scope → removeStatusline (confirm); printStatus with scope+path
    configSet features.statusline.enabled=false and features.session-summary.enabled=false (chosen scope)

Enable persona injection?  [yes/no]   (UNCHANGED existing prompt — independent)
```

- [ ] **Step 1: Write failing test** — drive the wizard with scripted stdin answering "no" to statusline, assert: stdout notes insights disabled, `removeStatusline` invoked, features.yaml has `statusline.enabled=false` + `session-summary.enabled=false`. (Mirror the existing wizard test harness in `index.test.ts`.)

- [ ] **Step 2: Run to verify fail**

Run: `pnpm --filter @sidekick/cli test -- index.test.ts -t 'statusline'`
Expected: FAIL.

- [ ] **Step 3: Implement** the flow above in the wizard's statusline section, reusing `promptSelect`, `printStatus`, `printHeader`, `statuslineSettingsPath`, `configureStatusline`, `removeStatusline`, `detectStatuslineScopes`, and `configSet`. Keep the persona prompt exactly as-is and independent.

- [ ] **Step 4: Run to verify pass**

Run: `pnpm --filter @sidekick/cli test -- index.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/sidekick-cli/src/commands/setup/index.ts packages/sidekick-cli/src/commands/setup/__tests__/index.test.ts
git commit -m "feat(setup): wizard statusline yes/no with insight toggles + byo-statusline removal"
```

---

## Phase 4 — Doctor

### Task 9: `session-summary` doctor check + cross-scope advisory

**Files:**
- Modify: `packages/sidekick-cli/src/commands/setup/doctor.ts` (`DOCTOR_CHECK_NAMES` ~49-62; add check in `runDoctorChecks`)
- Test: `packages/sidekick-cli/src/commands/setup/__tests__/doctor.test.ts`

- [ ] **Step 1: Write failing test** (mirror existing doctor check tests):

```typescript
it('reports session insights as disabled when session-summary.enabled is false', async () => {
  // arrange features.yaml with session-summary.enabled=false under temp home/project
  // act run doctor with --only=session-summary
  // assert stdout matches /Session insights: disabled \(reminders-only\)/
})
it('reports per-output insight state when enabled', async () => {
  // arrange enabled=true, snarkyMessages=true, resumeMessages=false
  // assert stdout matches /Session insights: analysis ✓ +snarky ✓ +resume ✗/-ish
})
```

- [ ] **Step 2: Run to verify fail**

Run: `pnpm --filter @sidekick/cli test -- doctor.test.ts -t 'session insights'`
Expected: FAIL.

- [ ] **Step 3: Implement.** Add `'session-summary'` to `DOCTOR_CHECK_NAMES`. In `runDoctorChecks`, resolve config via the same loader the other checks use and add (mirror the `shouldRun('statusline')` print pattern at doctor.ts:465):

```typescript
        if (shouldRun('session-summary')) {
          const ss = config.getFeature('session-summary')
          const s = ss.settings as { snarkyMessages?: boolean; resumeMessages?: boolean }
          if (!ss.enabled) {
            stdout.write(`⚠ Session insights: disabled (reminders-only)\n`)
          } else {
            const mark = (b: boolean | undefined, dflt: boolean) => ((b ?? dflt) ? '✓' : '✗')
            stdout.write(`✓ Session insights: analysis ✓  snarky ${mark(s.snarkyMessages, true)}  resume ${mark(s.resumeMessages, false)}\n`)
          }
        }
```

  Add an advisory when `detectStatuslineScopes` returns more than one scope:

```typescript
        if (shouldRun('statusline')) {
          const slScopes = await detectStatuslineScopes(homeDir, projectDir)
          if (slScopes.length > 1) {
            stdout.write(`• Sidekick statusline present at multiple scopes (${slScopes.join(', ')}); project/local override user.\n`)
          }
        }
```

- [ ] **Step 4: Run to verify pass**

Run: `pnpm --filter @sidekick/cli test -- doctor.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/sidekick-cli/src/commands/setup/doctor.ts packages/sidekick-cli/src/commands/setup/__tests__/doctor.test.ts
git commit -m "feat(doctor): report session insights state + cross-scope statusline advisory"
```

---

## Phase 5 — Docs & skills

### Task 10: Design docs

**Files (no tests — docs):**
- Modify: `docs/design/FEATURE-SESSION-SUMMARY.md`, `docs/design/FEATURE-RESUME.md`, `docs/design/FEATURE-STATUSLINE.md`

- [ ] **Step 1:** In `FEATURE-SESSION-SUMMARY.md`, document that `enabled` gates all generation (analysis/snarky/resume) at `performAnalysis`, and persona selection is independent.
- [ ] **Step 2:** In `FEATURE-RESUME.md`, document the new `resumeMessages` flag (default `false`) and that resume requires `enabled: true`.
- [ ] **Step 3:** In `FEATURE-STATUSLINE.md`, document the user/project/local precedence (project > user; local highest), detection/removal behavior, and the bring-your-own recipe.
- [ ] **Step 4: Commit**

```bash
git add docs/design/FEATURE-SESSION-SUMMARY.md docs/design/FEATURE-RESUME.md docs/design/FEATURE-STATUSLINE.md
git commit -m "docs(design): document session-summary gates, resumeMessages, statusline precedence"
```

### Task 11: User docs + skills

**Files:**
- Modify: `docs/USER-GUIDE.md`, root `README.md`
- Modify: `packages/sidekick-plugin/skills/sidekick-setup/resources/FEATURES.md`, `resources/STATUSLINE.md`, `SKILL.md`

- [ ] **Step 1:** `USER-GUIDE.md` — add a "Reminders-only / bring-your-own-statusline" recipe showing the `config set` commands and the `setup --no-statusline` path, with scope notes.
- [ ] **Step 2:** `README.md` — one line if features are enumerated.
- [ ] **Step 3:** `FEATURES.md` — add a `resumeMessages | boolean | false | gate resume generation` row after `snarkyMessages` (line 98); clarify `enabled` semantics (line 26).
- [ ] **Step 4:** `STATUSLINE.md` / `SKILL.md` — document `--statusline`/`--no-statusline`, `--session-summary`/`--no-session-summary`, scope behavior + precedence, and the recipe.
- [ ] **Step 5: Commit**

```bash
git add docs/USER-GUIDE.md README.md packages/sidekick-plugin/skills/sidekick-setup/resources/FEATURES.md packages/sidekick-plugin/skills/sidekick-setup/resources/STATUSLINE.md packages/sidekick-plugin/skills/sidekick-setup/SKILL.md
git commit -m "docs: reminders-only recipe + statusline scope/flag docs + skill updates"
```

---

## Phase 6 — Verification & delivery

### Task 12: Full gate + completion

- [ ] **Step 1: Build + typecheck + lint**

Run: `pnpm build && pnpm typecheck && pnpm lint`
Expected: all pass.

- [ ] **Step 2: Targeted test suites**

Run: `pnpm --filter @sidekick/feature-session-summary test && pnpm --filter @sidekick/cli test && pnpm --filter @sidekick/core test`
Expected: PASS.

- [ ] **Step 3: Completion gate** — run `quality-reviewer` agent, address findings; run `simplify` skill, address findings; run `verify-checklist`.

- [ ] **Step 4: Delivery** — push branch, open PR, run `wait-for-pr-comments`. Do not merge without explicit authorization.

---

## Self-Review

- **Spec coverage:** AC1 → Task 3; AC2 → Task 3 (gate is downstream of persona); AC3 → Tasks 1-2; AC4 → Tasks 5,7,8; AC5 → Tasks 6-8; AC6 → Task 9; AC7 → confirmed via `configSet` (free-form settings); AC8 → Tasks 10-11; AC9 → Task 11; AC10 → Task 12. ✓
- **Placeholders:** Wizard (Task 8) and scripted tests (Task 7) reference "mirror existing test harness" for arrange/act bodies because those harnesses are file-local fixtures; the production code and assertions are concrete. The enabled-gate test (Task 3) reuses this file's event builder. Acceptable per "follow established patterns."
- **Type consistency:** `configureStatusline` returns `ConfigureStatuslineResult` (Task 5) — the caller in `scripted.ts` is updated in Task 7. `classifyStatusLine` / `StatusLineKind` consistent across Tasks 4-5,9. `resumeMessages` field name consistent Tasks 1-2, 9, 11.
