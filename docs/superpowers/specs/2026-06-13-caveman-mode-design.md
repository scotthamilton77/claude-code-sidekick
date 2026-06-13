# Caveman Mode for Sidekick — Design

**Date:** 2026-06-13
**Bead:** sidekick-xxfc (runtime feature). Follow-ups: sidekick-xxfc.1 (setup recommendation), sidekick-c01i (v2 model-assisted prose intent), sidekick-x5av (v2 source-aware suppression).

## Problem

The external **caveman** skill compresses Claude's responses (~75% fewer tokens) and has three intensity levels: `lite`, `full`, `ultra`. Sidekick's persona system fights it: at session start sidekick injects a persona reminder that orders Claude to *"adopt this personality in all responses"* in a verbose voice. When a user wants caveman brevity, that directive directly contradicts the compression contract.

Sidekick must **play well** with caveman: when caveman is desired, sidekick stops pushing the verbose-persona directive, mirrors a caveman directive instead, and reflects the active level in the statusline — while sidekick's own LLM-generated snark continues in full persona voice.

The caveman skill is **external and global** — not bundled in this repo, possibly absent in a given project, and turned on/off by the user at runtime. Sidekick therefore manages its **own** caveman state (config + per-session) and **detects** the real skill's activation to stay coherent with it.

## Goals

- A caveman-mode setting (default **off**; levels `lite`/`full`/`ultra`) that controls sidekick's persona-reminder channel and statusline.
- Persistent default **and** per-session override (parity with the persona system).
- When active, the SessionStart/UserPromptSubmit persona reminder is replaced by a **self-contained** caveman directive (works without the external skill installed).
- Statusline shows the active level: `[GLaDOS]` → `[GLaDOS (caveman)]` / `[GLaDOS (caveman-lite)]` / `[GLaDOS (caveman-ultra)]`.
- **Detect** the real caveman skill being enabled/disabled and mirror it into sidekick's per-session state.
- Interactive control via the `sidekick-personas` skill + a new CLI subcommand.

## Non-goals (v1)

- Recommending caveman during the setup/onboarding flow → **sidekick-xxfc.1**.
- Anchorless / fuzzy prose intent detection and model-delegated confidence scoring → **sidekick-c01i**.
- Source-aware reminder suppression (defer compression to the real skill when detected) → **sidekick-x5av**.
- Compressing sidekick's own snarky commentary — it stays full-voice by explicit decision.

## Concepts

- **Caveman level** ∈ `{off, lite, full, ultra}`.
- **Persona selection** is independent of caveman: caveman can be active with no persona selected.
- **Self-contained directive**: sidekick ships its own compact caveman instruction text (3 level variants) derived from the skill's rules — it does not depend on the external skill being present.

## Architecture overview

```
                      ┌─────────────────────────────────────────────┐
   persistent default │ features.session-summary.settings.personas   │
   (config, def off)  │   .cavemanMode: off|lite|full|ultra          │
                      └─────────────────────────────────────────────┘
                                      │  (fallback)
   per-session state   ┌──────────────▼───────────────┐   written by:
   caveman-mode.json   │ { level, source, updatedAt } │◄── CLI: persona caveman
   (own state file)    └──────────────┬───────────────┘◄── detector (structured + prose)
                                      │
                       resolveCavemanLevel()  =  per-session ?? persistent ?? off
                                      │
              ┌───────────────────────┼───────────────────────┐
              ▼                       ▼                        ▼
     reminder staging          statusline decoration     (read-only consumers)
   (replace persona voice    ([Name (caveman-<lvl>)])
    with caveman directive)
```

## 1. Configuration & per-session state

**Persistent default** — new field on the personas settings block (sibling of `injectPersonaIntoClaude`):

- Config path: `features.session-summary.settings.personas.cavemanMode`
- Zod: `z.enum(['off','lite','full','ultra']).default('off')`
- Default YAML: add `cavemanMode: "off"` to `assets/sidekick/defaults/features/session-summary.defaults.yaml`.

**Per-session state** — a dedicated state file, **not** folded into `session-persona.json` (because caveman is independent of persona selection):

- File: `.sidekick/sessions/{sessionId}/state/caveman-mode.json`
- New descriptor `CavemanModeDescriptor = sessionState('caveman-mode.json', CavemanModeStateSchema, { defaultValue: null })`
- Schema:
  ```ts
  CavemanModeStateSchema = z.object({
    level: z.enum(['off','lite','full','ultra']),
    source: z.enum(['cli','detected-command','detected-tooluse','detected-prose']),
    updatedAt: z.string(), // ISO8601
  })
  ```
- `null` (absent) means "no per-session override — inherit the persistent default".

## 2. Resolution precedence

A single shared resolver used by reminder staging **and** the statusline so they never disagree:

```
resolveCavemanLevel(sessionId):
  perSession = read caveman-mode.json
  if perSession != null: return perSession.level
  return config.personas.cavemanMode   // defaults to 'off'
```

Within the per-session file, **last-write-wins** across all writers (CLI and detector). `source` is stored for debugging only; it does not affect v1 precedence.

## 3. Persona reminder behavior

In `feature-reminders/.../stage-persona-reminders.ts`, at the point where the persona reminder is currently staged, branch on `resolveCavemanLevel`:

- **`off`** → existing behavior (stage persona-voice reminder when `injectPersonaIntoClaude`).
- **`lite`/`full`/`ultra`** → stage the **caveman directive** for that level **instead of** the persona-voice reminder. The persona stays selected (statusline + snark still use it); only Claude's main-response voice is shaped to caveman.

When caveman ≠ off, the caveman directive is injected regardless of `injectPersonaIntoClaude` (turning caveman on is itself an explicit opt-in).

**New reminder asset** `assets/sidekick/reminders/caveman-mode.yaml` with the level-appropriate directive selected at stage time (one reminder id `CAVEMAN_MODE`, level chosen via template context). The directive is **compact** (a condensed rule-set, not the full skill text):

- **lite** — drop filler / hedging / pleasantries; keep articles and full sentences; technical terms & code exact.
- **full** — also drop articles; fragments OK; short synonyms; classic caveman.
- **ultra** — full + abbreviate prose words (DB/auth/fn/impl), arrows for causality (`X → Y`), one word where one suffices; never abbreviate code symbols / API names / error strings.
- **All levels** carry the skill's auto-clarity carve-outs: security warnings, irreversible-action confirmations, and multi-step sequences are written in full.

Sidekick's snarky session commentary is generated on a separate channel and is **unchanged** — it remains in full persona voice.

## 4. Statusline decoration

In `feature-statusline`, decorate the `personaName` view-model value using `resolveCavemanLevel`:

| Level | Rendered (persona selected) | Rendered (no persona) |
|---|---|---|
| off | `[GLaDOS]` | `[…]` (unchanged) |
| lite | `[GLaDOS (caveman-lite)]` | `[caveman-lite]` |
| full | `[GLaDOS (caveman)]` | `[caveman]` |
| ultra | `[GLaDOS (caveman-ultra)]` | `[caveman-ultra]` |

`full` renders as bare `(caveman)`; `lite`/`ultra` carry the suffix. The view-model builder reads `caveman-mode.json` + the persistent default to compute the decorated value.

## 5. Detection

Detection mirrors the **real** caveman skill's state into sidekick's per-session `caveman-mode.json`. Two surfaces, split by signal type.

### 5a. Structured signals — daemon transcript-watch (any state)

The daemon already tails the transcript live (`transcript-file-watcher.ts` → `transcript-normalizer.ts` → per-entry callback). A classifier on that stream recognizes, with high confidence:

- **Slash command**: a `<command-name>` user entry naming `caveman`, with optional level → set level (no level → `full`).
- **Skill tool_use**: a `tool_use` entry with `content.name === 'Skill'` and `input.skill === 'caveman'`, parsing the level arg → set level.

Writes `{ level, source: 'detected-command' | 'detected-tooluse', updatedAt }`.

### 5b. Prose signals — UserPromptSubmit hook (gated)

Prose directives are caught at the `UserPromptSubmit` hook (raw prompt text; fires before that turn's reminder is staged, so changes apply immediately). Two hard constraints make this safe:

1. **State gate** — prose is scanned **only when `resolveCavemanLevel` ≠ off**. While off, sidekick scans prose for nothing; activation comes only through structured signals (5a) or the CLI. This eliminates the "in normal mode the app does X" false-positive class.
2. **Keyword anchor** — every prose directive **requires the literal token `caveman`**. No `caveman` in the prompt → no action.

Within those constraints (current ≠ off):

- Find a standalone `caveman` token (case-insensitive).
- Within ±3 tokens, same sentence, either order, look for:
  - a standalone level token `{lite|full|ultra}` → set that level;
  - an off token `{off|stop|disable|done}` or the phrase `no more` → set `off`.
- Nearest token to `caveman` wins ties.

Writes `{ level, source: 'detected-prose', updatedAt }`.

**Deliberate v1 gaps (documented, not silent):** bare `"normal mode"` / `"be brief"` without the `caveman` anchor are **not** matched (→ sidekick-c01i); prose *activation from off* is not matched (use the command / Skill / CLI). The statusline always shows the live level, so a missed off is visible, not silent. No LLM runs in the detection path — v1 is deterministic regex.

The detector and reminder staging both run inside the daemon and share file-based state; the UserPromptSubmit detector runs at a higher priority than reminder staging so the updated level is read within the same turn.

## 6. CLI & personas skill

**CLI** — new subcommand in `sidekick-cli/.../persona.ts`:

- `persona caveman <off|lite|full|ultra> --session-id=<id>` → writes per-session `caveman-mode.json` with `source: 'cli'` (ephemeral, mirrors `persona set`).
- Persistent default uses the existing config surface: `config set features.session-summary.settings.personas.cavemanMode <level> --scope=user|project|local`.

**Skill** — extend `packages/sidekick-plugin/skills/sidekick-personas/SKILL.md` (the **package source**, not the gitignored `.claude/skills` dev mirror) with a caveman-mode row covering both the ephemeral subcommand and the persistent config path, following the existing scope-prompt flow (user / project / local).

## 7. Edge-case decisions

- **Caveman with no persona selected** → caveman still operates; reminder fires; statusline shows bare `[caveman-<lvl>]`. (Reason this state file is separate from `session-persona.json`.)
- **caveman ≠ off but `injectPersonaIntoClaude = false`** → caveman wins and injects (explicit opt-in).
- **Missed prose-off asymmetry** → v1 accepts it (uniform: always inject when ≠ off); the visible statusline is the safety net. Source-aware mitigation deferred to sidekick-x5av.
- **Discussing caveman while caveman is on** (e.g. "make caveman ultra-configurable") may false-positive within the window; recoverable via the visible statusline; precision improvements deferred to sidekick-c01i.

## 8. Testing approach (behavior-level)

Detailed test names/assertions are produced in the implementation plan via the `writing-unit-tests` skill. Behaviors that must be covered:

- `resolveCavemanLevel` precedence: per-session override > persistent default > off.
- Reminder staging: each level stages the caveman directive; `off` stages the persona reminder; caveman with no persona; caveman overriding `injectPersonaIntoClaude=false`.
- Statusline decoration for each level, with and without a selected persona.
- Detection — structured: command entry + Skill tool_use parse to the right level.
- Detection — prose: state gate (no scan when off), keyword anchor (no `caveman` → no-op), level change, off, proximity window boundary, nearest-token tie-break, negative case ("in normal mode the app does X" while on → no-op).
- CLI subcommand writes the expected per-session state with `source: 'cli'`.

(Daemon IPC-dependent tests follow the project's sandbox exclusion conventions.)

## 9. Affected packages / files

- `packages/types` — `CavemanModeStateSchema`; `cavemanMode` on the personas settings schema.
- `assets/sidekick/defaults/features/session-summary.defaults.yaml` — `cavemanMode: "off"`.
- `assets/sidekick/reminders/caveman-mode.yaml` — new caveman directive (3 levels).
- `packages/sidekick-core` (or feature-session-summary) — `CavemanModeDescriptor`, `resolveCavemanLevel`.
- `packages/feature-reminders` — reminder staging branch.
- `packages/feature-statusline` — `personaName` decoration.
- daemon — transcript-watch caveman classifier; UserPromptSubmit prose detector handler.
- `packages/sidekick-cli` — `persona caveman` subcommand.
- `packages/sidekick-plugin/skills/sidekick-personas/SKILL.md` — interactive caveman-mode docs.

## Implementation strategy

Tracer bullet first: confirm empirically how `/caveman` (user command) vs. a model-invoked `Skill(caveman)` actually appear in the transcript and which hook events fire, before building the classifier — then expand to the full feature.
