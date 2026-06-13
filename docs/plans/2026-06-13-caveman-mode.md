# Caveman Mode Implementation Plan

> **For agentic workers:** Implement this plan task-by-task using the `test-driven-development` skill (red-green-refactor per task). For subagent dispatch, invoke one fresh subagent per task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Give sidekick a caveman mode that replaces the verbose persona reminder with a compact caveman directive, decorates the statusline, and detects the external caveman skill — so sidekick plays well with caveman instead of fighting it.

**Architecture:** A caveman level (`off|lite|full|ultra`) is resolved from a per-session state file (`caveman-mode.json`) falling back to a persistent config default. A pure `resolveCavemanLevel` function feeds both reminder staging (replace persona voice with a caveman directive) and the statusline (decorate the persona name). Phase 1 is config/CLI-driven and independently shippable. Phase 2 adds live detection of the real skill (structured signals via transcript handler; prose via the `UserPromptSubmit` hook, state-gated + keyword-anchored).

**Tech Stack:** TypeScript (pnpm monorepo), vitest, zod, the sidekick handler-registry + staging + state-descriptor systems.

**Spec:** `docs/superpowers/specs/2026-06-13-caveman-mode-design.md`

---

## File Structure

**New files:**
- `packages/types/src/services/caveman.ts` — `CavemanLevel`, `CAVEMAN_LEVELS`, `CavemanModeStateSchema`, `CavemanModeState`.
- `packages/feature-session-summary/src/caveman.ts` — `CavemanModeDescriptor`, pure `resolveCavemanLevel`, `buildCavemanDirective`.
- `assets/sidekick/reminders/caveman-mode.yaml` — the caveman reminder template.
- `packages/feature-reminders/src/handlers/staging/caveman-prose-detector.ts` — Phase 2 prose matcher + handler.
- `packages/feature-reminders/src/handlers/staging/caveman-detection.ts` — Phase 2 transcript classifier + registration.
- Test files mirroring each.

**Modified files:**
- `packages/feature-session-summary/src/types.ts:84` — add `cavemanMode?` to `personas`.
- `assets/sidekick/defaults/features/session-summary.defaults.yaml` — `cavemanMode: "off"` in personas block.
- `packages/feature-reminders/src/types.ts:354` — add `CAVEMAN_MODE` to `ReminderIds`.
- `packages/feature-reminders/src/handlers/staging/stage-persona-reminders.ts` — caveman branch + `clearCavemanReminder`.
- `packages/feature-statusline/src/statusline-service.ts:717` — decorate `personaName`.
- `packages/sidekick-cli/src/commands/persona.ts` — `caveman` subcommand.
- `packages/sidekick-daemon/src/daemon.ts:~1506` — register Phase 2 detection handlers.
- `packages/sidekick-plugin/skills/sidekick-personas/SKILL.md` — interactive docs.

**Test commands** use path-based pnpm filters to avoid package-name guessing:
`pnpm --filter "./packages/<dir>" test -- run <relative-test-path>`

---

# Phase 1 — Config/CLI-driven core (independently shippable)

## Task 1: Caveman level type + per-session state schema

**Files:**
- Create: `packages/types/src/services/caveman.ts`
- Modify: `packages/types/src/index.ts` (re-export — match the file's existing export style)
- Test: `packages/types/src/services/__tests__/caveman.test.ts`

- [ ] **Step 1: Write the failing test**

```typescript
// packages/types/src/services/__tests__/caveman.test.ts
import { describe, it, expect } from 'vitest'
import { CavemanModeStateSchema, CAVEMAN_LEVELS } from '../caveman'

describe('CavemanModeStateSchema', () => {
  it('accepts every valid level', () => {
    for (const level of CAVEMAN_LEVELS) {
      const parsed = CavemanModeStateSchema.parse({
        level,
        source: 'cli',
        updatedAt: '2026-06-13T00:00:00.000Z',
      })
      expect(parsed.level).toBe(level)
    }
  })

  it('rejects an unknown level', () => {
    expect(() =>
      CavemanModeStateSchema.parse({ level: 'mega', source: 'cli', updatedAt: '2026-06-13T00:00:00.000Z' })
    ).toThrow()
  })

  it('rejects an unknown source', () => {
    expect(() =>
      CavemanModeStateSchema.parse({ level: 'full', source: 'telepathy', updatedAt: '2026-06-13T00:00:00.000Z' })
    ).toThrow()
  })
})
```

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm --filter "./packages/types" test -- run src/services/__tests__/caveman.test.ts`
Expected: FAIL — cannot find module `../caveman`.

- [ ] **Step 3: Write minimal implementation**

```typescript
// packages/types/src/services/caveman.ts
import { z } from 'zod'

/** Caveman intensity levels. `off` means caveman mode is inactive. */
export const CAVEMAN_LEVELS = ['off', 'lite', 'full', 'ultra'] as const
export type CavemanLevel = (typeof CAVEMAN_LEVELS)[number]
/** Active (non-off) levels. */
export type CavemanActiveLevel = Exclude<CavemanLevel, 'off'>

/** How the current per-session caveman level was set. Diagnostic only. */
export const CAVEMAN_SOURCES = ['cli', 'detected-command', 'detected-tooluse', 'detected-prose'] as const
export type CavemanSource = (typeof CAVEMAN_SOURCES)[number]

export const CavemanModeStateSchema = z.object({
  level: z.enum(CAVEMAN_LEVELS),
  source: z.enum(CAVEMAN_SOURCES),
  updatedAt: z.string(),
})
export type CavemanModeState = z.infer<typeof CavemanModeStateSchema>
```

- [ ] **Step 4: Re-export from the types barrel**

Add to `packages/types/src/index.ts` following the existing `export * from './services/...'` pattern:
```typescript
export * from './services/caveman'
```

- [ ] **Step 5: Run test to verify it passes**

Run: `pnpm --filter "./packages/types" test -- run src/services/__tests__/caveman.test.ts`
Expected: PASS (3 tests).

- [ ] **Step 6: Commit**

```bash
git add packages/types/src/services/caveman.ts packages/types/src/services/__tests__/caveman.test.ts packages/types/src/index.ts
git commit -m "feat(types): add caveman level + per-session state schema"
```

---

## Task 2: Descriptor + persistent config field + pure resolver

**Files:**
- Create: `packages/feature-session-summary/src/caveman.ts`
- Modify: `packages/feature-session-summary/src/types.ts:84` (add `cavemanMode?`)
- Modify: `assets/sidekick/defaults/features/session-summary.defaults.yaml` (personas block)
- Test: `packages/feature-session-summary/src/__tests__/caveman.test.ts`

- [ ] **Step 1: Add the config field** in `packages/feature-session-summary/src/types.ts`, immediately after `persistThroughClear?: boolean` (line 84):

```typescript
    /** Persona-reminder caveman mode level (default 'off'). When non-off, the persona-voice reminder is replaced by a compact caveman directive and the statusline shows the level. */
    cavemanMode?: 'off' | 'lite' | 'full' | 'ultra'
```

- [ ] **Step 2: Add the YAML default** in `assets/sidekick/defaults/features/session-summary.defaults.yaml`, inside the `personas:` block (sibling of `persistThroughClear`):

```yaml
    cavemanMode: "off"
```

If a `DEFAULT_SESSION_SUMMARY_CONFIG` constant in this package carries a `personas` default object, add `cavemanMode: 'off'` there too (Task 2 Step 7 test proves the default resolves to `'off'`).

- [ ] **Step 3: Write the failing test**

```typescript
// packages/feature-session-summary/src/__tests__/caveman.test.ts
import { describe, it, expect } from 'vitest'
import { resolveCavemanLevel, buildCavemanDirective, CavemanModeDescriptor } from '../caveman'

describe('resolveCavemanLevel', () => {
  it('prefers the per-session level over the persistent default', () => {
    expect(resolveCavemanLevel({ level: 'ultra', source: 'cli', updatedAt: 'x' }, 'lite')).toBe('ultra')
  })
  it('falls back to the persistent default when there is no per-session state', () => {
    expect(resolveCavemanLevel(null, 'full')).toBe('full')
  })
  it('falls back to off when neither is set', () => {
    expect(resolveCavemanLevel(null, undefined)).toBe('off')
  })
})

describe('buildCavemanDirective', () => {
  it('returns level-appropriate, code-safe text', () => {
    expect(buildCavemanDirective('lite')).toMatch(/keep articles/i)
    expect(buildCavemanDirective('full')).toMatch(/drop articles/i)
    expect(buildCavemanDirective('ultra')).toMatch(/never abbreviate code symbols/i)
    // all levels preserve the auto-clarity carve-out
    for (const lvl of ['lite', 'full', 'ultra'] as const) {
      expect(buildCavemanDirective(lvl)).toMatch(/irreversible/i)
    }
  })
})

describe('CavemanModeDescriptor', () => {
  it('targets the caveman-mode.json session file with a null default', () => {
    expect(CavemanModeDescriptor.filename).toBe('caveman-mode.json')
    expect(CavemanModeDescriptor.scope).toBe('session')
    expect(CavemanModeDescriptor.defaultValue).toBeNull()
  })
})
```

- [ ] **Step 4: Run test to verify it fails**

Run: `pnpm --filter "./packages/feature-session-summary" test -- run src/__tests__/caveman.test.ts`
Expected: FAIL — cannot find module `../caveman`.

- [ ] **Step 5: Write minimal implementation**

```typescript
// packages/feature-session-summary/src/caveman.ts
import { sessionState } from '@sidekick/core'
import {
  CavemanModeStateSchema,
  type CavemanModeState,
  type CavemanLevel,
  type CavemanActiveLevel,
} from '@sidekick/types'

/**
 * Session caveman state descriptor. Independent of session-persona.json because
 * caveman can be active with no persona selected.
 * Default: null (file absent until a level is set).
 */
export const CavemanModeDescriptor = sessionState('caveman-mode.json', CavemanModeStateSchema, {
  defaultValue: null,
})

/**
 * Resolve the effective caveman level.
 * Per-session state wins; otherwise the persistent config default; otherwise 'off'.
 * Pure — callers supply the inputs so daemon and statusline share one rule.
 */
export function resolveCavemanLevel(
  perSession: CavemanModeState | null,
  persistentDefault: CavemanLevel | undefined
): CavemanLevel {
  return perSession?.level ?? persistentDefault ?? 'off'
}

const CARVE_OUT =
  'Write security warnings, irreversible-action confirmations, and multi-step sequences in full normal prose.'

const DIRECTIVES: Record<CavemanActiveLevel, string> = {
  lite:
    'Caveman mode (lite). Respond tight: drop filler, hedging, and pleasantries. Keep articles and full sentences. ' +
    'Technical terms, code blocks, and error strings stay exact. ' +
    CARVE_OUT,
  full:
    'Caveman mode (full). Respond terse like smart caveman. Drop articles, filler, pleasantries, hedging. Fragments OK. ' +
    "Short synonyms (big not extensive, fix not 'implement a solution for'). " +
    'Technical terms, code blocks, and error strings stay exact. ' +
    CARVE_OUT,
  ultra:
    'Caveman mode (ultra). Terse caveman + abbreviate prose words (DB, auth, config, req, res, fn, impl). ' +
    'Strip conjunctions. Arrows for causality (X → Y). One word when one word enough. ' +
    'Never abbreviate code symbols, function names, API names, or error strings. ' +
    CARVE_OUT,
}

/** Build the compact caveman directive injected in place of the persona-voice reminder. */
export function buildCavemanDirective(level: CavemanActiveLevel): string {
  return DIRECTIVES[level]
}
```

- [ ] **Step 6: Run test to verify it passes**

Run: `pnpm --filter "./packages/feature-session-summary" test -- run src/__tests__/caveman.test.ts`
Expected: PASS (5 tests). (If `sessionState` is not re-exported from `@sidekick/core`, import it from its actual module path — confirm via the `SessionPersonaDescriptor` import in `state.ts`.)

- [ ] **Step 7: Commit**

```bash
git add packages/feature-session-summary/src/caveman.ts packages/feature-session-summary/src/types.ts packages/feature-session-summary/src/__tests__/caveman.test.ts assets/sidekick/defaults/features/session-summary.defaults.yaml
git commit -m "feat(session-summary): add caveman descriptor, config default, resolver, directive"
```

---

## Task 3: Caveman reminder asset + reminder id

**Files:**
- Modify: `packages/feature-reminders/src/types.ts:354` (`ReminderIds`)
- Create: `assets/sidekick/reminders/caveman-mode.yaml`
- Test: `packages/feature-reminders/src/__tests__/caveman-reminder.test.ts`

- [ ] **Step 1: Add the reminder id** in `packages/feature-reminders/src/types.ts`, inside the `ReminderIds` object after `REMEMBER_YOUR_PERSONA`:

```typescript
  CAVEMAN_MODE: 'caveman-mode',
```

- [ ] **Step 2: Create the reminder asset** `assets/sidekick/reminders/caveman-mode.yaml`:

```yaml
# caveman-mode.yaml
# Replaces remember-your-persona on SessionStart and UserPromptSubmit when caveman
# mode is active. Persona voice is suppressed in Claude's main responses; sidekick's
# own snarky commentary stays in persona voice on a separate channel.
id: caveman-mode
blocking: false
priority: 5
persistent: false

additionalContext: |
  {{caveman_directive}}
```

- [ ] **Step 3: Write the failing test**

```typescript
// packages/feature-reminders/src/__tests__/caveman-reminder.test.ts
import { describe, it, expect } from 'vitest'
import { resolveReminder } from '../reminder-utils'
import { ReminderIds } from '../types'

describe('caveman-mode reminder', () => {
  it('resolves and interpolates the directive', () => {
    const reminder = resolveReminder(ReminderIds.CAVEMAN_MODE, {
      context: { caveman_directive: 'TERSE_DIRECTIVE_MARKER' },
      assetsDir: 'assets/sidekick',
    })
    expect(reminder).not.toBeNull()
    expect(reminder?.name).toBe('caveman-mode')
    expect(reminder?.additionalContext).toContain('TERSE_DIRECTIVE_MARKER')
  })
})
```

- [ ] **Step 4: Run test to verify it fails, then passes**

Run: `pnpm --filter "./packages/feature-reminders" test -- run src/__tests__/caveman-reminder.test.ts`
Expected: PASS once the asset + id exist. (`assetsDir` is resolved relative to the repo root; confirm the relative path matches how other reminder tests in this package locate assets — mirror their `assetsDir`/asset-resolver setup if different.)

- [ ] **Step 5: Commit**

```bash
git add packages/feature-reminders/src/types.ts assets/sidekick/reminders/caveman-mode.yaml packages/feature-reminders/src/__tests__/caveman-reminder.test.ts
git commit -m "feat(reminders): add caveman-mode reminder asset and id"
```

---

## Task 4: Reminder staging branch

**Files:**
- Modify: `packages/feature-reminders/src/handlers/staging/stage-persona-reminders.ts`
- Test: `packages/feature-reminders/src/handlers/staging/__tests__/caveman-staging.test.ts`

The caveman branch goes at the **top** of `stagePersonaRemindersForSession`, before the `isPersonaInjectionEnabled` and `!persona` early-returns, so caveman injects regardless of injection toggle or persona presence (per spec edge rulings).

- [ ] **Step 1: Write the failing test** (uses this package's existing daemon-context test harness — mirror the setup already used by `stage-persona-reminders` tests in this folder):

```typescript
// packages/feature-reminders/src/handlers/staging/__tests__/caveman-staging.test.ts
import { describe, it, expect, beforeEach, vi } from 'vitest'
import { stagePersonaRemindersForSession } from '../stage-persona-reminders'
// import { makeDaemonCtx, setCavemanState, setPersona, setConfig } from '<existing test helpers>'

// Replace the helper imports/wiring with this folder's established pattern for
// building a DaemonContext with a fake staging service, config, and state service.

describe('caveman staging branch', () => {
  let ctx: any
  const sessionId = 'sess-1'

  beforeEach(() => {
    vi.clearAllMocks()
    // ctx = makeDaemonCtx(...) with staging.stageReminder spied
  })

  it('stages the caveman reminder (not the persona reminder) when level is ultra', async () => {
    // setCavemanState(ctx, sessionId, { level: 'ultra', source: 'cli', updatedAt: 'x' })
    // setPersona(ctx, sessionId, 'glados')
    await stagePersonaRemindersForSession(ctx, sessionId)
    const staged = ctx.staging.stageReminder.mock.calls.map((c: any[]) => c[1]) // reminder name arg
    expect(staged).toContain('caveman-mode')
    expect(staged).not.toContain('remember-your-persona')
  })

  it('stages the persona reminder when caveman is off', async () => {
    // setCavemanState(ctx, sessionId, null); setConfig caveman default 'off'; setPersona glados
    await stagePersonaRemindersForSession(ctx, sessionId)
    const staged = ctx.staging.stageReminder.mock.calls.map((c: any[]) => c[1])
    expect(staged).toContain('remember-your-persona')
    expect(staged).not.toContain('caveman-mode')
  })

  it('stages caveman even when persona injection is disabled', async () => {
    // setConfig injectPersonaIntoClaude=false; setCavemanState level 'full'
    await stagePersonaRemindersForSession(ctx, sessionId)
    const staged = ctx.staging.stageReminder.mock.calls.map((c: any[]) => c[1])
    expect(staged).toContain('caveman-mode')
  })

  it('stages caveman even when no persona is selected', async () => {
    // setPersona(ctx, sessionId, null); setCavemanState level 'lite'
    await stagePersonaRemindersForSession(ctx, sessionId)
    const staged = ctx.staging.stageReminder.mock.calls.map((c: any[]) => c[1])
    expect(staged).toContain('caveman-mode')
  })
})
```

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm --filter "./packages/feature-reminders" test -- run src/handlers/staging/__tests__/caveman-staging.test.ts`
Expected: FAIL (caveman branch not implemented).

- [ ] **Step 3: Implement the branch.** At the start of `stagePersonaRemindersForSession`, before the `isPersonaInjectionEnabled` check, insert:

```typescript
  // Caveman mode: when active, replace the persona-voice reminder with a compact
  // caveman directive — regardless of injection toggle or persona presence.
  const cavemanState = await readCavemanState(ctx, sessionId)
  const cavemanLevel = resolveCavemanLevel(
    cavemanState,
    ctx.config.getFeature<SessionSummaryConfig>('session-summary').settings?.personas?.cavemanMode
  )
  if (cavemanLevel !== 'off') {
    await clearPersonaReminders(ctx, sessionId)
    const reminder = resolveReminder(ReminderIds.CAVEMAN_MODE, {
      context: { caveman_directive: buildCavemanDirective(cavemanLevel) },
      assets: ctx.assets,
      logger: ctx.logger,
    })
    if (reminder) {
      for (const targetHook of PERSONA_REMINDER_HOOKS) {
        await stageReminder(ctx, targetHook, reminder)
        if (targetHook === 'UserPromptSubmit') {
          await registerThrottledReminder(ctx, sessionId, ReminderIds.CAVEMAN_MODE, 'UserPromptSubmit', reminder)
        }
      }
    } else {
      ctx.logger.warn('Failed to resolve caveman reminder', { sessionId, level: cavemanLevel })
    }
    return
  }
  // Caveman off: drop any stale caveman reminder before the persona path.
  await clearCavemanReminder(ctx, sessionId)
```

Add the imports at the top of the file:
```typescript
import { resolveCavemanLevel, buildCavemanDirective, CavemanModeDescriptor } from '@sidekick/feature-session-summary'
import { SessionStateAccessor } from '@sidekick/core'
import type { CavemanModeState } from '@sidekick/types'
```

Add two helpers near `isPersonaInjectionEnabled`:
```typescript
async function readCavemanState(ctx: DaemonContext, sessionId: string): Promise<CavemanModeState | null> {
  const accessor = new SessionStateAccessor(ctx.stateService, CavemanModeDescriptor)
  const result = await accessor.read(sessionId)
  return result.data
}

/** Mirror of clearPersonaReminders, targeting the caveman-mode reminder name. */
async function clearCavemanReminder(ctx: DaemonContext, sessionId: string): Promise<void> {
  // Mirror the unstage calls in clearPersonaReminders, using ReminderIds.CAVEMAN_MODE
  // ('caveman-mode') as the reminder name across PERSONA_REMINDER_HOOKS.
}
```

Read `clearPersonaReminders` in this file and implement `clearCavemanReminder` identically except for the reminder name. Confirm the exact import path for `@sidekick/feature-session-summary` / `@sidekick/core` against this package's existing imports.

- [ ] **Step 4: Run test to verify it passes**

Run: `pnpm --filter "./packages/feature-reminders" test -- run src/handlers/staging/__tests__/caveman-staging.test.ts`
Expected: PASS (4 tests).

- [ ] **Step 5: Run the existing persona-staging tests to confirm no regression**

Run: `pnpm --filter "./packages/feature-reminders" test -- run src/handlers/staging`
Expected: PASS (all).

- [ ] **Step 6: Commit**

```bash
git add packages/feature-reminders/src/handlers/staging/stage-persona-reminders.ts packages/feature-reminders/src/handlers/staging/__tests__/caveman-staging.test.ts
git commit -m "feat(reminders): replace persona reminder with caveman directive when active"
```

---

## Task 5: CLI `persona caveman` subcommand

**Files:**
- Modify: `packages/sidekick-cli/src/commands/persona.ts`
- Test: `packages/sidekick-cli/src/commands/__tests__/persona-caveman.test.ts`

- [ ] **Step 1: Write the failing test** (mirror the existing `handlePersonaSet` test harness in this package):

```typescript
// packages/sidekick-cli/src/commands/__tests__/persona-caveman.test.ts
import { describe, it, expect, beforeEach } from 'vitest'
import { handlePersonaCommand } from '../persona'
// import { makeTempProject, readCavemanFile, fakeLoggerAndStdout } from '<existing CLI test helpers>'

describe('persona caveman', () => {
  // beforeEach: create temp project + session

  it('writes the per-session caveman level with source=cli', async () => {
    const res = await handlePersonaCommand('caveman', ['ultra'], projectRoot, logger, stdout, { sessionId: 's1', homeDir })
    expect(res.exitCode).toBe(0)
    const state = await readCavemanFile(projectRoot, 's1') // reads .sidekick/sessions/s1/state/caveman-mode.json
    expect(state.level).toBe('ultra')
    expect(state.source).toBe('cli')
  })

  it('rejects an invalid level', async () => {
    const res = await handlePersonaCommand('caveman', ['mega'], projectRoot, logger, stdout, { sessionId: 's1', homeDir })
    expect(res.exitCode).toBe(1)
  })

  it('requires --session-id', async () => {
    const res = await handlePersonaCommand('caveman', ['full'], projectRoot, logger, stdout, { homeDir })
    expect(res.exitCode).toBe(1)
  })
})
```

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm --filter "./packages/sidekick-cli" test -- run src/commands/__tests__/persona-caveman.test.ts`
Expected: FAIL.

- [ ] **Step 3: Add the dispatch case** in `handlePersonaCommand`'s switch, after `case 'unpin':`:

```typescript
    case 'caveman': {
      const level = args[0] as string | undefined
      if (!level) {
        const error = 'Error: persona caveman requires a level (off|lite|full|ultra)'
        stdout.write(error + '\n')
        stdout.write('Usage: sidekick persona caveman <off|lite|full|ultra> --session-id=<id>\n')
        return { exitCode: 1, output: error }
      }
      return handlePersonaCaveman(level, projectRoot, logger, stdout, options)
    }
```

- [ ] **Step 4: Add the handler** (mirrors `handlePersonaSet`); place near it, and import the descriptor + level set:

```typescript
import { CavemanModeDescriptor } from '@sidekick/feature-session-summary'
import { CAVEMAN_LEVELS, type CavemanLevel } from '@sidekick/types'

async function handlePersonaCaveman(
  level: string,
  projectRoot: string,
  logger: Logger,
  stdout: Writable,
  options: PersonaCommandOptions
): Promise<PersonaCommandResult> {
  const { sessionId } = options
  if (!sessionId) {
    const error = 'Error: persona caveman requires --session-id'
    stdout.write(error + '\n')
    stdout.write('Usage: sidekick persona caveman <off|lite|full|ultra> --session-id=<id>\n')
    return { exitCode: 1, output: error }
  }
  if (!(CAVEMAN_LEVELS as readonly string[]).includes(level)) {
    const error = `Error: invalid caveman level '${level}' (expected off|lite|full|ultra)`
    stdout.write(error + '\n')
    return { exitCode: 1, output: error }
  }

  const stateService = new StateService(projectRoot, { cache: false, logger, homeDir: options.homeDir })
  const accessor = new SessionStateAccessor(stateService, CavemanModeDescriptor)
  try {
    await accessor.write(sessionId, {
      level: level as CavemanLevel,
      source: 'cli',
      updatedAt: new Date().toISOString(),
    })
    logger.info('[persona-lifecycle] CavemanSet', { sessionId, level })
    return writeJsonResponse(stdout, { success: true, level }, 0)
  } catch (err) {
    const errorMsg = toErrorMessage(err)
    logger.error('Failed to set caveman level', { error: errorMsg })
    return writeJsonResponse(stdout, { success: false, error: errorMsg }, 1)
  }
}
```

Reuse the already-imported `StateService`, `SessionStateAccessor`, `writeJsonResponse`, `toErrorMessage` (same imports `handlePersonaSet` uses). Add a `caveman` line to `showPersonaHelp`.

- [ ] **Step 5: Run test to verify it passes**

Run: `pnpm --filter "./packages/sidekick-cli" test -- run src/commands/__tests__/persona-caveman.test.ts`
Expected: PASS (3 tests).

- [ ] **Step 6: Commit**

```bash
git add packages/sidekick-cli/src/commands/persona.ts packages/sidekick-cli/src/commands/__tests__/persona-caveman.test.ts
git commit -m "feat(cli): add 'persona caveman <level>' subcommand"
```

---

## Task 6: Statusline decoration

**Files:**
- Modify: `packages/feature-statusline/src/statusline-service.ts`
- Test: `packages/feature-statusline/src/__tests__/caveman-statusline.test.ts`

- [ ] **Step 1: Write the failing test** for a pure decoration helper (extract the logic so it is unit-testable without the whole service):

```typescript
// packages/feature-statusline/src/__tests__/caveman-statusline.test.ts
import { describe, it, expect } from 'vitest'
import { decoratePersonaName } from '../statusline-service'

describe('decoratePersonaName', () => {
  it('leaves the name unchanged when caveman is off', () => {
    expect(decoratePersonaName('GLaDOS', 'off')).toBe('GLaDOS')
  })
  it('renders full as bare (caveman)', () => {
    expect(decoratePersonaName('GLaDOS', 'full')).toBe('GLaDOS (caveman)')
  })
  it('renders lite/ultra with the level suffix', () => {
    expect(decoratePersonaName('GLaDOS', 'lite')).toBe('GLaDOS (caveman-lite)')
    expect(decoratePersonaName('GLaDOS', 'ultra')).toBe('GLaDOS (caveman-ultra)')
  })
  it('renders a bare caveman tag when no persona is selected', () => {
    expect(decoratePersonaName('', 'ultra')).toBe('caveman-ultra')
    expect(decoratePersonaName('', 'full')).toBe('caveman')
  })
})
```

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm --filter "./packages/feature-statusline" test -- run src/__tests__/caveman-statusline.test.ts`
Expected: FAIL — `decoratePersonaName` not exported.

- [ ] **Step 3: Implement and export the helper** in `statusline-service.ts`:

```typescript
import type { CavemanLevel } from '@sidekick/types'

/** Decorate the persona name with the active caveman level. `full` → bare "(caveman)". */
export function decoratePersonaName(personaName: string, level: CavemanLevel): string {
  if (level === 'off') return personaName
  const tag = level === 'full' ? 'caveman' : `caveman-${level}`
  return personaName ? `${personaName} (${tag})` : tag
}
```

- [ ] **Step 4: Wire it into `buildViewModel`.** Load the caveman level alongside the persona and apply the helper. Replace line 717:

```typescript
const personaName = persona && persona.id !== 'disabled' ? persona.display_name : ''
```
with:
```typescript
const baseName = persona && persona.id !== 'disabled' ? persona.display_name : ''
const personaName = decoratePersonaName(baseName, this.resolveCavemanLevelForSession())
```

Add a private method that reads `caveman-mode.json` (via `SessionStateAccessor` + `CavemanModeDescriptor`, mirroring how this service already reads `session-persona.json`) and the config default, then calls the pure `resolveCavemanLevel`. Mirror the existing persona-state read in this service for the accessor wiring; read the config default via `this.config` (`getFeature<SessionSummaryConfig>('session-summary').settings?.personas?.cavemanMode`). If the service loads state asynchronously, compute the level where the persona state is loaded (≈ line 476) and thread it into `buildViewModel` as a parameter instead of a sync method.

- [ ] **Step 5: Run test + existing statusline tests**

Run: `pnpm --filter "./packages/feature-statusline" test -- run src/__tests__/caveman-statusline.test.ts`
Then: `pnpm --filter "./packages/feature-statusline" test -- run src`
Expected: PASS; no regressions.

- [ ] **Step 6: Commit**

```bash
git add packages/feature-statusline/src/statusline-service.ts packages/feature-statusline/src/__tests__/caveman-statusline.test.ts
git commit -m "feat(statusline): decorate persona name with active caveman level"
```

---

## Task 7: Personas skill docs + Phase 1 verification

**Files:**
- Modify: `packages/sidekick-plugin/skills/sidekick-personas/SKILL.md` (package source — NOT the gitignored `.claude/skills` mirror)

- [ ] **Step 1: Document caveman mode** in the SKILL.md config table — add a row for the ephemeral command and the persistent config path:
  - Ephemeral (this session): `persona caveman <off|lite|full|ultra> --session-id=<id>`
  - Persistent default: `config set features.session-summary.settings.personas.cavemanMode <level> --scope=user|project|local`
  Follow the existing scope-prompt flow (user / project / local) used by the other persistent rows.

- [ ] **Step 2: Phase 1 verification (project gate)**

Run from the worktree root:
```bash
pnpm build && pnpm typecheck && pnpm lint
```
Expected: all clean. Then run the changed packages' tests:
```bash
pnpm --filter "./packages/types" --filter "./packages/feature-session-summary" --filter "./packages/feature-reminders" --filter "./packages/sidekick-cli" --filter "./packages/feature-statusline" test -- run
```

- [ ] **Step 3: Commit**

```bash
git add packages/sidekick-plugin/skills/sidekick-personas/SKILL.md
git commit -m "docs(personas): document caveman mode configuration"
```

**Phase 1 is now independently shippable** — caveman mode works via CLI + config, with reminder and statusline behavior. Phase 2 adds detection of the external skill.

---

# Phase 2 — Live detection

## Task 8: SPIKE — confirm transcript/​hook shapes (tracer bullet, investigation only)

No permanent code. Goal: observe exactly how `/caveman <level>` (user command) and a model-invoked `Skill(caveman)` appear in the transcript event stream, and which `TranscriptEventType` values fire.

- [ ] **Step 1:** In a transcript handler registration in the daemon (or a throwaway handler), temporarily log every entry: `eventType`, `entry.type`, and `entry.content` (truncated). Enable dev-mode: `pnpm build && pnpm sidekick dev-mode enable`.
- [ ] **Step 2:** In a Claude Code session with the caveman skill installed: (a) type `/caveman ultra`; (b) trigger a model-invoked caveman; (c) type "stop caveman". Capture the logged entries from `.sidekick/*.log`.
- [ ] **Step 3:** Record findings at the top of `caveman-detection.ts` as a comment: the exact `eventType` + entry shape for the command form, the tool_use form, and confirm prose lands via the `UserPromptSubmit` hook payload. Remove the temporary logging.
- [ ] **Step 4:** No commit (investigation). If findings contradict the assumptions below (ToolCall for tool_use, UserPrompt entry carrying `<command-name>` for the slash command), adjust Tasks 9–10 accordingly before implementing.

---

## Task 9: Structured detection (transcript handler)

**Files:**
- Create: `packages/feature-reminders/src/handlers/staging/caveman-detection.ts`
- Modify: daemon registration site (`packages/sidekick-daemon/src/daemon.ts`, near `registerStagingHandlers`)
- Test: `packages/feature-reminders/src/handlers/staging/__tests__/caveman-detection.test.ts`

- [ ] **Step 1: Write the failing test** for a pure classifier (`classifyStructuredCaveman(entry)` → `{ level, source } | null`), using the entry shapes confirmed by the spike:

```typescript
// caveman-detection.test.ts
import { describe, it, expect } from 'vitest'
import { classifyStructuredCaveman } from '../caveman-detection'

describe('classifyStructuredCaveman', () => {
  it('detects a Skill tool_use for caveman with a level', () => {
    const entry: any = { type: 'tool_use', content: { name: 'Skill', input: { skill: 'caveman', args: 'ultra' } } }
    expect(classifyStructuredCaveman(entry)).toEqual({ level: 'ultra', source: 'detected-tooluse' })
  })
  it('defaults to full when a caveman signal carries no level', () => {
    const entry: any = { type: 'tool_use', content: { name: 'Skill', input: { skill: 'caveman' } } }
    expect(classifyStructuredCaveman(entry)).toEqual({ level: 'full', source: 'detected-tooluse' })
  })
  it('detects a /caveman command entry', () => {
    const entry: any = { type: 'text', role: 'user', content: '<command-name>caveman</command-name> lite' }
    expect(classifyStructuredCaveman(entry)).toEqual({ level: 'lite', source: 'detected-command' })
  })
  it('ignores unrelated entries', () => {
    expect(classifyStructuredCaveman({ type: 'tool_use', content: { name: 'Read', input: {} } } as any)).toBeNull()
    expect(classifyStructuredCaveman({ type: 'text', role: 'user', content: 'just chatting' } as any)).toBeNull()
  })
})
```

(Adjust the entry literals to match the spike's confirmed shapes.)

- [ ] **Step 2: Run to fail, then implement** `classifyStructuredCaveman` + `registerCavemanDetectionHandlers(ctx)`:

```typescript
// caveman-detection.ts  (spike findings recorded here)
import type { CavemanLevel, CavemanModeState } from '@sidekick/types'
import { CAVEMAN_LEVELS } from '@sidekick/types'
import { CavemanModeDescriptor } from '@sidekick/feature-session-summary'
import { SessionStateAccessor } from '@sidekick/core'
import { stagePersonaRemindersForSession } from './stage-persona-reminders'

function levelFromText(text: string | undefined): CavemanLevel {
  const m = (text ?? '').toLowerCase().match(/\b(off|lite|full|ultra)\b/)
  return (m?.[1] as CavemanLevel) ?? 'full'
}

export function classifyStructuredCaveman(
  entry: { type?: string; role?: string; content?: any }
): { level: CavemanLevel; source: CavemanModeState['source'] } | null {
  const c = entry.content
  if (entry.type === 'tool_use' && c?.name === 'Skill' && c?.input?.skill === 'caveman') {
    return { level: levelFromText(String(c.input.args ?? c.input.level ?? 'full')), source: 'detected-tooluse' }
  }
  if (typeof c === 'string' && /<command-name>\s*caveman\s*<\/command-name>/i.test(c)) {
    return { level: levelFromText(c), source: 'detected-command' }
  }
  return null
}

/** Write detected caveman state and re-stage reminders so the change takes effect. */
export async function applyDetectedCaveman(
  ctx: DaemonContext,
  sessionId: string,
  detected: { level: CavemanLevel; source: CavemanModeState['source'] }
): Promise<void> {
  const accessor = new SessionStateAccessor(ctx.stateService, CavemanModeDescriptor)
  await accessor.write(sessionId, { ...detected, updatedAt: new Date().toISOString() })
  await stagePersonaRemindersForSession(ctx, sessionId)
}

export function registerCavemanDetectionHandlers(ctx: DaemonContext): void {
  ctx.handlers.register({
    id: 'reminders:caveman-detect-structured',
    priority: 50,
    filter: { kind: 'transcript', eventTypes: ['ToolCall', 'UserPrompt'] },
    handler: async (event, context) => {
      if (!isTranscriptEvent(event)) return
      const detected = classifyStructuredCaveman(event.payload.entry as any)
      if (detected) await applyDetectedCaveman(context as unknown as DaemonContext, event.context.sessionId, detected)
    },
  })
}
```

Confirm `isTranscriptEvent`, `event.payload.entry`, the transcript `eventTypes` literals, and `DaemonContext` import paths against `feature-session-summary/src/handlers/index.ts` (which registers the same `kind: 'transcript'` pattern).

- [ ] **Step 3: Register in the daemon.** In `daemon.ts` where `registerStagingHandlers(registrationContext)` etc. are called, add `registerCavemanDetectionHandlers(registrationContext)`.

- [ ] **Step 4: Run tests**

Run: `pnpm --filter "./packages/feature-reminders" test -- run src/handlers/staging/__tests__/caveman-detection.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/feature-reminders/src/handlers/staging/caveman-detection.ts packages/feature-reminders/src/handlers/staging/__tests__/caveman-detection.test.ts packages/sidekick-daemon/src/daemon.ts
git commit -m "feat(detection): detect external caveman skill via transcript signals"
```

---

## Task 10: Prose detection (UserPromptSubmit hook, gated + anchored)

**Files:**
- Create: `packages/feature-reminders/src/handlers/staging/caveman-prose-detector.ts`
- Modify: daemon registration site (add the hook handler)
- Test: `packages/feature-reminders/src/handlers/staging/__tests__/caveman-prose.test.ts`

- [ ] **Step 1: Write the failing test** for the pure matcher — this is the highest-risk logic, so cover the negatives hard:

```typescript
// caveman-prose.test.ts
import { describe, it, expect } from 'vitest'
import { detectCavemanProseDirective } from '../caveman-prose-detector'

describe('detectCavemanProseDirective (gated on current level, anchored on "caveman")', () => {
  it('returns null when caveman is currently off (no scan)', () => {
    expect(detectCavemanProseDirective('make caveman ultra', 'off')).toBeNull()
  })
  it('changes level while on', () => {
    expect(detectCavemanProseDirective('make caveman ultra', 'lite')).toEqual({ level: 'ultra' })
  })
  it('turns off on "stop caveman" while on', () => {
    expect(detectCavemanProseDirective('ok stop caveman please', 'full')).toEqual({ level: 'off' })
  })
  it('ignores anchorless "normal mode" while on (v1 precision)', () => {
    expect(detectCavemanProseDirective('in normal mode the app does X', 'full')).toBeNull()
  })
  it('ignores a level token with no caveman anchor', () => {
    expect(detectCavemanProseDirective('switch to ultra widescreen', 'full')).toBeNull()
  })
  it('respects the proximity window', () => {
    // "caveman" and "ultra" more than 3 tokens apart, no match
    expect(detectCavemanProseDirective('caveman mode is great but later switch the renderer to ultra', 'full')).toBeNull()
  })
  it('returns null when the requested level equals the current level', () => {
    expect(detectCavemanProseDirective('keep caveman full', 'full')).toBeNull()
  })
})
```

- [ ] **Step 2: Run to fail, then implement** the matcher + handler:

```typescript
// caveman-prose-detector.ts
import type { CavemanLevel } from '@sidekick/types'
import { CavemanModeDescriptor } from '@sidekick/feature-session-summary'
import { SessionStateAccessor } from '@sidekick/core'
import { applyDetectedCaveman } from './caveman-detection'

const LEVEL_TOKENS = new Set(['lite', 'full', 'ultra'])
const OFF_TOKENS = new Set(['off', 'stop', 'disable', 'done'])
const WINDOW = 3

/**
 * Detect a prose caveman directive. Returns the requested level (or 'off'), or null.
 * Gated: returns null unless caveman is currently active (currentLevel !== 'off').
 * Anchored: requires the literal token "caveman"; an intent token must sit within
 * WINDOW tokens of it (either order, same prompt). Nearest token to "caveman" wins.
 */
export function detectCavemanProseDirective(
  prompt: string,
  currentLevel: CavemanLevel
): { level: CavemanLevel } | null {
  if (currentLevel === 'off') return null
  const tokens = prompt.toLowerCase().split(/[^a-z]+/).filter(Boolean)
  const anchors = tokens.flatMap((t, i) => (t === 'caveman' ? [i] : []))
  if (anchors.length === 0) return null

  let best: { level: CavemanLevel; dist: number } | null = null
  for (const a of anchors) {
    for (let j = Math.max(0, a - WINDOW); j <= Math.min(tokens.length - 1, a + WINDOW); j++) {
      const t = tokens[j]
      let lvl: CavemanLevel | null = null
      if (LEVEL_TOKENS.has(t)) lvl = t as CavemanLevel
      else if (OFF_TOKENS.has(t) || (t === 'no' && tokens[j + 1] === 'more')) lvl = 'off'
      if (lvl) {
        const dist = Math.abs(j - a)
        if (!best || dist < best.dist) best = { level: lvl, dist }
      }
    }
  }
  if (!best || best.level === currentLevel) return null
  return { level: best.level }
}

export function registerCavemanProseHandler(ctx: DaemonContext): void {
  ctx.handlers.register({
    id: 'reminders:caveman-detect-prose',
    priority: 60, // higher than persona staging (40) so state updates before reminders
    filter: { kind: 'hook', hooks: ['UserPromptSubmit'] },
    handler: async (event, context) => {
      if (!isUserPromptSubmitEvent(event)) return
      const dctx = context as unknown as DaemonContext
      const sessionId = event.context.sessionId
      const accessor = new SessionStateAccessor(dctx.stateService, CavemanModeDescriptor)
      const current = (await accessor.read(sessionId)).data
      const currentLevel: CavemanLevel =
        current?.level ?? dctx.config.getFeature<SessionSummaryConfig>('session-summary').settings?.personas?.cavemanMode ?? 'off'
      const hit = detectCavemanProseDirective(event.payload.prompt, currentLevel)
      if (hit) await applyDetectedCaveman(dctx, sessionId, { level: hit.level, source: 'detected-prose' })
    },
  })
}
```

Confirm `isUserPromptSubmitEvent` import path. Register `registerCavemanProseHandler(registrationContext)` in `daemon.ts` alongside Task 9's registration.

- [ ] **Step 3: Run tests**

Run: `pnpm --filter "./packages/feature-reminders" test -- run src/handlers/staging/__tests__/caveman-prose.test.ts`
Expected: PASS (7 tests).

- [ ] **Step 4: Commit**

```bash
git add packages/feature-reminders/src/handlers/staging/caveman-prose-detector.ts packages/feature-reminders/src/handlers/staging/__tests__/caveman-prose.test.ts packages/sidekick-daemon/src/daemon.ts
git commit -m "feat(detection): gated+anchored prose detection for caveman level changes"
```

---

## Task 11: Phase 2 verification + docs note

- [ ] **Step 1:** Update `sidekick-personas/SKILL.md` with a short "Detection" note: caveman level also follows the real skill when you `/caveman <level>`, invoke it, or (while active) say "stop caveman"; bare "normal mode" is not auto-detected in v1.
- [ ] **Step 2: Project gate**

```bash
pnpm build && pnpm typecheck && pnpm lint
INTEGRATION_TESTS=1 pnpm --filter "./packages/feature-reminders" --filter "./packages/sidekick-daemon" test -- run
```
(Daemon IPC tests require running outside the sandbox; follow the project's IPC-exclusion convention if running inside it.)

- [ ] **Step 3: Commit**

```bash
git add packages/sidekick-plugin/skills/sidekick-personas/SKILL.md
git commit -m "docs(personas): document caveman skill detection"
```

---

## Self-Review (completed during authoring)

- **Spec coverage:** config + per-session state (T1–T2), resolver (T2), self-contained directive + reminder replacement (T2–T4), statusline decoration incl. no-persona (T6), structured + prose detection (T9–T10), CLI + skill docs (T5, T7, T11). Setup recommendation and v2 enhancements are out of scope (beads sidekick-xxfc.1 / c01i / x5av).
- **Placeholder scan:** the only deferred specifics are `clearCavemanReminder`'s unstage calls (mirror the existing `clearPersonaReminders`) and the statusline state-read wiring (mirror the existing persona-state read) — both reference a concrete existing function to copy, with tests asserting the resulting behavior; entry-shape literals in T9 are gated behind the T8 spike.
- **Type consistency:** `CavemanLevel`, `CavemanModeState`, `CAVEMAN_LEVELS`, `CavemanModeDescriptor`, `resolveCavemanLevel`, `buildCavemanDirective`, `decoratePersonaName`, `classifyStructuredCaveman`, `applyDetectedCaveman`, `detectCavemanProseDirective` are defined once and referenced consistently across tasks.
