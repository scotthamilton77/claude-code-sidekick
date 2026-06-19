# Reminders-Only Mode — Design

- **Date:** 2026-06-19
- **Bead:** sidekick-vc31
- **Branch:** `feat/reminders-only-mode`
- **Status:** Draft for review

## Problem

A user may want Sidekick to inject **only reminders** (and, independently, a
persona voice) into a Claude Code session — with **no** session-summary LLM
generation (title/intent analysis, snarky comment, resume message) — so they can
run their **own** statusline with nothing from Sidekick fighting it.

Today that configuration is **not reachable**:

1. The `session-summary` feature-level `enabled` flag is defined
   (`feature-session-summary/src/types.ts:26`, default `true`) but is **never
   checked**. Handlers register unconditionally
   (`sidekick-daemon/src/daemon.ts:1607`) and neither `create-first-summary.ts`
   nor `update-summary.ts` consults it. So `enabled: false` silently does
   nothing — a config knob that lies.
2. **Resume-message generation has no flag at all.** It fires whenever a pivot
   is detected or no resume exists yet (`update-summary.ts` ~502-505).
3. `sidekick setup`'s statusline writer
   (`sidekick-cli/.../setup/helpers.ts:83-101`) **silently overwrites** any
   existing `statusLine` in `settings.json` (it guards only against the
   dev-mode command). It cannot *remove* Sidekick's entry, is **user-scope-only**
   for the persona/features write path (`writePersonaConfig`, helpers.ts:137),
   and does not surface which scope it is modifying.

The snarky comment is the only output that is correctly gated today
(`snarkyMessages`, enforced at `update-summary.ts:496`). Persona injection is
already decoupled — it is staged by the **reminders** feature
(`feature-reminders/.../stage-persona-reminders.ts`), gated by
`session-summary.personas.injectPersonaIntoClaude`, and requires no LLM.

## Goals

- `session-summary.enabled: false` actually stops **all** session-summary LLM
  generation (analysis, snarky, resume).
- Persona selection and injection keep working when session-summary is disabled
  — persona stays an **independent** setting.
- New `session-summary.resumeMessages` flag (**default `false`**) gates resume
  generation, mirroring `snarkyMessages`.
- `sidekick setup` (first-time install **and** modifying an existing install)
  and the `config` CLI can reach this state at **either user or project scope**,
  and **clearly state which scope/file** they modify.
- Setup **detects** an existing statusline before writing into a scope, and never
  silently clobbers a user's own statusline.
- `sidekick doctor` reports the relevant state.
- Docs and skills updated.

## Non-Goals

- No change to *how* the analysis/snarky/resume content is generated.
- No new persona behavior beyond confirming independence.
- No backward-compatibility shims (single-user project; breaking changes allowed
  per `AGENTS.md`).
- Not introducing a bundled "mode"/"profile" abstraction — configuration stays
  as independent per-concern flags (see Decision D1).

## Decisions

- **D1 — Granular flags, not a "mode".** Expose configuration as independent
  per-concern toggles, matching the existing `--personas` / `--gitignore`
  pattern. "Reminders-only" is a documented *recipe*, not a code-level preset.
- **D2 — `enabled` is the analysis (title/intent) switch.** The analysis is the
  feature's core; snarky and resume are downstream side-effects triggered by it
  (snarky fires on title/intent change; resume on pivot). So there is no separate
  "title" flag: `enabled` governs the analysis, `snarkyMessages` and
  `resumeMessages` are independent add-on toggles that additionally require
  `enabled`. The only combination this forbids — "analysis off but snarky on" —
  is nonsensical.
- **D3 — `resumeMessages` defaults to `false` globally.** Changes the shipped
  default for everyone, not just one user's config. Resume has been more tokens
  than benefit.
- **D4 — On-demand generation is exempt.** Explicit CLI invocations
  (`on-demand-generation.ts`: `generateSnarkyMessageOnDemand`,
  `generateResumeMessageOnDemand`, used by e.g. `persona test`) still work when
  the feature is disabled — explicit user action overrides the feature gate.
- **D5 — Setup couples statusline-off ⇒ session-summary-off.** In the wizard, if
  the user declines Sidekick's statusline, insights have nowhere to render, so
  setup also sets `session-summary.enabled: false` and notes it, rather than
  asking a moot question. (Runtime config keeps them independent; only the setup
  *flow* couples them for ergonomics.)
- **D6 — Remove-with-confirmation for "bring your own".** When disabling
  Sidekick's statusline, setup removes Sidekick's `statusLine` entry from the
  target scope's `settings.json` **only if it is Sidekick's**, after
  confirmation; a foreign entry is left untouched.

## Claude Code settings precedence (verified)

Per `code.claude.com/docs/en/settings.md`, scopes resolve highest → lowest:

1. Managed (`managed-settings.json`)
2. Command-line args
3. **Local** — `.claude/settings.local.json`
4. **Project** — `.claude/settings.json`
5. **User** — `~/.claude/settings.json`

Implications baked into this design:

- **Project overrides user.** A project-level `statusLine` fully suppresses a
  user-level one for that project. There is **no fallback** if the
  higher-precedence entry is empty/invalid.
- **Objects deep-merge across scopes, but a conflicting leaf key takes the
  higher scope wholesale.** A *partial* project `statusLine` can therefore merge
  with Sidekick's user entry (e.g. inherit `type`). Clean "bring your own"
  therefore means **removing Sidekick's entry at the scope where it lives**, not
  relying on shadowing.
- **Blast radius differs by scope:** removing at user scope affects every
  project; at project scope, only this one. Setup must state scope **and reach**.

## Design

### 1. Config model (`feature-session-summary`)

`SessionSummaryConfig` (`types.ts`) gains one field next to `snarkyMessages`:

```ts
snarkyMessages: boolean      // existing — gate snarky comment
resumeMessages: boolean      // NEW — gate resume message
```

`DEFAULT_SESSION_SUMMARY_CONFIG`:

```ts
snarkyMessages: true,
resumeMessages: false,       // NEW default
```

`enabled` already exists on the feature config (`getFeature()` returns
`{ enabled, settings }`, `types/src/services/config.ts:58`). No schema change:
feature `settings` is a free-form `z.record` (`config.ts:276`) and `enabled` is
already in `FeatureEntrySchema` (`config.ts:280`).

### 2. Runtime gating (`feature-session-summary/src/handlers`)

- **Single gate in `updateSessionSummary`** (`update-summary.ts`): at entry, read
  `ctx.config.getFeature('session-summary').enabled`; if `false`, log at debug
  and **return early**. This is the chokepoint for the analysis call, snarky, and
  resume — all generation funnels through `updateSessionSummary` (the
  `index.ts:30-60` handlers for UserPrompt / ToolResult / BulkProcessingComplete
  all call it). Reading per-event keeps the flag **hot-reloadable**.
- **Resume gate:** wrap the resume side-effect (`update-summary.ts` ~502) in
  `if (config.resumeMessages && …)`, mirroring the existing
  `if (config.snarkyMessages && …)` at line 496.
- **`createFirstSummary` is left untouched.** It only writes a static placeholder
  and calls `selectPersonaForSession` (line 51) — both no-LLM. Persona selection
  therefore continues regardless of `enabled`, so `injectPersonaIntoClaude` still
  has a persona to inject. This is what keeps persona independent.
- **On-demand path unchanged** (D4).

### 3. Setup wizard & flags (`sidekick-cli`)

**Flags** (`cli.ts` `CLI_OPTIONS`/`KNOWN_KEYS`/`parseArgs`,
`helpers.ts:SetupCommandOptions`, `scripted.ts:hasScriptingFlags`/`runScripted`):

- `--statusline` / `--no-statusline` — boolean enable/disable of Sidekick's
  statusline (matches `--personas`/`--gitignore` convention).
- `--statusline-scope=user|project|local` — retained; selects the scope to write
  **or remove from**.
- `--session-summary` / `--no-session-summary` — boolean enable/disable of the
  session-summary feature.
- Scope for the `features.yaml` writes follows `--statusline-scope` (or a
  dedicated resolution; see §4 writer unification).

**Wizard flow:**

```
Enable Sidekick statusline?  [Y/n]
  Y → choose scope (user/project/local)
      → detect existing entry at scope (see §5)
      → write Sidekick statusLine
      → Configure session insights?
          analysis (title/intent) on/off   → session-summary.enabled
          snarky comment       on/off       → snarkyMessages
          resume message       on/off       → resumeMessages (default off)
  n → "Insights only render in the statusline, so they'll be disabled too."
      → detect Sidekick statusLine across scopes; remove (confirm, only if ours)
      → features: statusline.enabled=false, session-summary.enabled=false

Enable persona injection?  [Y/n]   ← always asked, independent of the above
```

Every write prints scope + resolved path + reach, e.g.:
`→ PROJECT (.claude/settings.json) — applies to this project only`.

### 4. Config writer unification (scope-aware features.yaml)

`writePersonaConfig` (helpers.ts:137) is user-scope-only and hand-rolled. The
feature-config writes this work introduces must be scope-aware:

- `features.session-summary.enabled`
- `features.session-summary.settings.resumeMessages`
- `features.statusline.enabled`

Use the **scope-aware** `config-writer.ts` `configSet` that the `config` CLI
already uses (`config-writer.ts:250+`) for these, so setup and CLI share one
writer and gain user/project/local for free. The existing `writePersonaConfig`
call (persona enable/disable) is **left as-is** — persona is out of scope for
this change; migrating it onto the shared writer is a noted follow-up, not part
of this work.

### 5. Statusline detection & removal (`helpers.ts`)

- `configureStatusline(settingsPath)` gains pre-write **classification** of any
  existing `settings.statusLine`:
  - **sidekick** (command matches `STATUSLINE_COMMAND` / contains the package) →
    update in place, report "updating".
  - **dev-mode** (`dev-sidekick`) → skip (existing behavior).
  - **foreign** (anything else) → **do not overwrite**; warn and require
    confirmation (in `--force`/scripted mode, refuse and report unless an
    explicit override flag is given).
  - **none** → write.
- New `removeStatusline(settingsPath)` — deletes `settings.statusLine` **only if
  it is Sidekick's**; leaves foreign/dev-mode entries; reports what it did.
- New helper to **detect Sidekick's statusLine across all scopes** (user /
  project / local) for the disable flow and the cross-scope advisory.
- Classification logic extracted to a small pure function (`classifyStatusLine`)
  for unit testing.

### 6. Doctor (`setup/doctor.ts`)

Add a `session-summary` check to `DOCTOR_CHECK_NAMES` (doctor.ts:49) and a case
in `runDoctorChecks()` that reports, e.g.:

```
✓ Session insights: analysis ✓  snarky ✓  resume ✗
```
or, when disabled:
```
⚠ Session insights: disabled (reminders-only)
```

Optionally surface a cross-scope statusline note when Sidekick's statusline is
present at more than one scope.

### 7. Defaults YAML

`assets/sidekick/defaults/features/session-summary.defaults.yaml`: add
`resumeMessages: false` immediately after `snarkyMessages` (line 56), with a
comment that it gates resume-message generation; add a comment on `enabled`
(line 6) clarifying it gates **all** session-summary LLM generation.

### 8. Docs & skills

- `docs/design/FEATURE-SESSION-SUMMARY.md`, `docs/design/FEATURE-RESUME.md`,
  `docs/design/FEATURE-STATUSLINE.md` — document the gates + precedence.
- `docs/USER-GUIDE.md` — add the "reminders-only / bring-your-own-statusline"
  recipe.
- Root `README.md` — brief mention if it enumerates features.
- `packages/sidekick-plugin/skills/sidekick-setup/resources/FEATURES.md` — add
  `resumeMessages` row; clarify `enabled` semantics.
- `packages/sidekick-plugin/skills/sidekick-setup/resources/STATUSLINE.md` and
  `SKILL.md` — document `--statusline`/`--no-statusline`, scope behavior,
  precedence, the bring-your-own recipe.
- Root/relevant `AGENTS.md` only if a constraint changes (likely none).

## Edge cases

- `enabled:false` + `statusline.enabled:true` (manual combo): analysis never
  runs, so `{title}`/`{summary}` render empty. Allowed; documented.
- `enabled:true` + `snarkyMessages:false` + `resumeMessages:false`: analysis
  only (title/intent). Valid.
- Foreign statusline present at the target scope: never silently overwritten (§5).
- Sidekick statusline at user scope + user installs own at project scope: project
  wins (precedence); doctor advisory notes the user-scope entry still applies to
  other projects.
- Hot reload: gate is read per event, so toggling `enabled` mid-session takes
  effect on the next transcript event without a daemon restart.

## Testing strategy (TDD)

- **Unit — gating:** `updateSessionSummary` returns early and performs no
  generation when `enabled:false` (assert analysis/snarky/resume generators not
  invoked); persona selection in `createFirstSummary` still runs when
  `enabled:false`.
- **Unit — resume flag:** resume generated when `resumeMessages:true` &
  conditions met; skipped when `false` (mirror the existing snarky test at
  `analysis-steps.test.ts:469-481`); default config yields `resumeMessages:false`.
- **Unit — statusline classification:** `classifyStatusLine` → sidekick /
  dev-mode / foreign / none; `removeStatusline` removes only Sidekick's.
- **Unit — scope writer:** setup writes to the correct file per scope; output
  states scope + path.
- **Unit — doctor:** reports correct insights line for representative configs.
- **Integration (where feasible without LLM/IPC):** setup `--no-statusline`
  end-to-end produces features.yaml `statusline.enabled=false` +
  `session-summary.enabled=false` and removes only a Sidekick statusLine.
- Defaults excluded from runs per project conventions: LLM/IPC tests.

## Acceptance criteria

Mirrors bead sidekick-vc31:

1. `session-summary.enabled=false` stops all session-summary LLM generation
   (analysis, snarky, resume) — test-verified.
2. Persona selection + injection still work when `enabled=false`.
3. `resumeMessages` flag added, default `false`, gates resume.
4. Statusline independently disable-able; bring-your-own documented.
5. `setup` configures this for first-time install and existing installs, at user
   or project scope, clearly stating what it modifies.
6. `doctor` reports the state.
7. `config get/set` handles the new + enforced flags.
8. Docs updated (design docs, USER-GUIDE, README, AGENTS.md if needed).
9. Skills updated (sidekick-setup FEATURES/STATUSLINE/SKILL).
10. build + typecheck + lint + tests pass.

## Open questions

- None blocking. Confirm at review: D2 (`enabled` doubles as the analysis
  toggle) and D3 (global `resumeMessages` default flip).
