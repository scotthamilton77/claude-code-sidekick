# Honest dev-mode arbitration + standalone status writer — Design

**Bead:** sidekick-ftsa
**Status:** Approved design, ready for implementation plan.
**Related:** `docs/superpowers/specs/2026-06-06-build-identity-handshake-design.md` (introduced `computeBuildIdentity()`, reused here as the dev/prod discriminator).

## Problem

When sidekick is both **installed** (published plugin) and in **dev-mode** at the
same time, the published npm bundle sometimes runs instead of the local dev build
— silently, with no indication during troubleshooting.

There is no literal "daemon failed → spawn npx" fallback in the code. The fallback
is **emergent**: both hook sets fire on every event —

- published plugin → `npx @scotthamilton77/sidekick hook …` (npm bundle)
- dev-mode → `$CLAUDE_PROJECT_DIR/scripts/dev-sidekick/<hook>` → local `dist/bin.js … --force-dev-mode`

— and the **only** thing suppressing the published path is the `devMode` flag read
in `checkDevModeConflict()` (`packages/sidekick-cli/src/utils/dev-mode-guard.ts:60-78`):

```
devMode === true   → 'bail'  (published defers; correct)
devMode !== true   → 'proceed'  (npm bundle RUNS)
read THROWS        → 'proceed'  (FAIL OPEN — npm bundle RUNS)   ← dev-mode-guard.ts:70-76
```

So the npm bundle wins whenever that flag read does not return `true`: a missing or
wrong-encoded-id `setup-status.json`, a corrupt/unreadable file (fail-open), a race
where the published hook reads before the dev hook's auto-correct
(`dev-mode-guard.ts:49`) writes `true`, or a dev CLI that crashes before
auto-correcting (e.g. the missing-workspace-symlink crash documented in
`AGENTS.md`, which also breaks `resolveDaemonPath()` in `daemon-client.ts:215-241`).

It is **silent** because the bail logs at `debug` and the fail-open at `warn`, both
**file-only** (`.sidekick/logs/sidekick.log`). Nothing reaches the terminal or the
statusline.

Separately: there is **no way to write `~/.sidekick/*setup*.json` without a full
setup**. The wizard and scripted modes write the status files only as a side effect
of *configuring* (installing the plugin, statusline, gitignore, alias) — i.e.
"installing for everyone". `doctor --fix` (full mode) creates `user-setup-status.json`
but with **hardcoded defaults** (`doctor.ts:218-232`) and also re-runs the plugin
install. No path detects current state and writes the status files without mutating
config.

## Goal

1. Make the dev-mode-vs-published arbitration **honest**: the published bundle must
   never silently win inside a project that has dev-mode installed, and when the
   arbitration is anomalous the operator must be able to find out.
2. Provide a **standalone status writer** that records detected state into the
   user + project `setup-status.json` files with **zero config mutation**.

## Decisions

- **(B) Fail closed, not open.** When the published hook cannot confirm
  `devMode === true` *and* dev-mode markers are present, bail (defer to the dev
  hook) instead of proceeding. This eliminates the silent-wrong-output class:
  inside a dev-mode project the published bundle never runs.
- **Marker = dev hooks in the Claude settings files**, detected by core's existing
  `detectDevModeFromSettings()` (`plugin-detector.ts:262`, exported for reuse), not
  the `devMode` flag and not a new marker file. It checks both
  `~/.claude/settings.json` and `<project>/.claude/settings.local.json` for
  `dev-sidekick` hook commands — exactly what makes the dev hook fire, so "markers
  present" is true precisely when a dev hook is also handling the event.
  Self-consistent and immune to the stale/missing-flag fragility that caused the
  bug. Missing/unreadable settings files → no markers → proceed (correct: a genuine
  published-only install). Core is the shared home so both the guard (CLI) and the
  doctor check (C2, core) reuse one detector — no duplication.
- **Escape hatch: `SIDEKICK_FORCE_PUBLISHED=1`** forces `'proceed'` even with dev
  markers, for intentionally exercising the published bundle inside a dev-mode
  project.
- **(C) One discriminator for all surfacing:** `computeBuildIdentity().startsWith('dev:')`
  (`build-identity.ts:11,27`) — published version vs `dev:`-prefixed fingerprint.
  Surfaced in three channels: warn-on-anomaly, a doctor check, and a statusline
  indicator.
- **Statusline indicator is silent off-dev** and shows a **configurable** label when
  the rendering build is `dev:`. New optional config; default label `🛠 dev`.
- **(D) `setup --write-status`** is detect-only and **preserves the existing
  `devMode` flag** — it must never clobber dev-mode state.

## Architecture

Three deliverables, one PR. All on branch `worktree-feat+dev-mode-arbitration`.

### (B) Fail-closed guard

**File:** `packages/sidekick-cli/src/utils/dev-mode-guard.ts` — published-hook branch
of `checkDevModeConflict()` (currently lines 60-78).

New control flow (the `forceDevMode`-truthy branch is unchanged):

```
if SIDEKICK_FORCE_PUBLISHED=1 → 'proceed'         (escape hatch, logged at info)
read devMode flag
  devMode === true               → 'bail'         (healthy; silent, unchanged)
  devMode !== true OR read threw:
     dev-mode markers present?   → WARN + 'bail'   (FAIL CLOSED — the anomaly)
     no markers                  → 'proceed'       (genuine published-only install)
```

**Marker detection** reuses core's `detectDevModeFromSettings(projectRoot, homeDir)`
(`plugin-detector.ts:262`), exported from `@sidekick/core`. It reads both Claude
settings files and returns true when any `dev-sidekick` hook command is present.
Read is resilient: missing/unreadable/parse-error → treat as no markers. The
pre-existing in-memory `isDevModeEnabled()` in `dev-mode.ts` is left untouched
(separate concern operating on an already-parsed settings object).

**Cost:** the settings read happens only in the anomaly window — once the dev hook
auto-corrects `devMode = true`, the healthy `devMode === true` branch returns before
reading settings.

### (C) Build-identity surfacing

All keyed off `computeBuildIdentity()` from `@sidekick/core`.

**C1 — Warn-on-anomaly.** The `WARN` in (B): emitted when the published bundle was
about to run under dev markers. Channels: `stderr` **and** a `warn`-level log (not
file-only debug). Message states which condition tripped it (flag `false` vs flag
unreadable) and that the published hook is deferring.

> **Honest caveat:** Claude Code does not reliably surface hook `stderr` on an
> exit-0 bail. C1 reliably hits the log and shows under hook debug; the dependable
> always-visible channels are C2 (doctor) and C3 (statusline). C1 is the breadcrumb,
> not the primary signal. To avoid spam when the anomaly is persistent (e.g. a
> wrong-encoded-id mismatch fires it every hook), the `stderr` write is **debounced
> to once per process**; the log line is unconditional.

**C2 — doctor `build-identity` check.** New read-only check in the doctor engine
(`packages/sidekick-core/src/doctor-engine.ts`) surfaced by `doctor.ts:runDoctor`
(`397`) and selectable via `--only=build-identity`. Reports:

- active build identity (`dev:<fp>` or `<version>`),
- whether dev-mode hooks are registered in `settings.local.json`,
- whether the project `devMode` flag agrees,
- a verdict: `✓ dev active & consistent` / `⚠ dev hooks installed but devMode flag off`
  / `published install`.

`--fix` for this check re-asserts `devMode = true` when dev hooks are registered but
the flag is off (the stale-flag repair). No fix otherwise.

**C3 — statusline dev indicator.** New leftmost segment in the statusline formatter
(`packages/feature-statusline/src/formatter.ts`), gated on
`computeBuildIdentity().startsWith('dev:')`. New optional config on
`StatuslineConfigSchema` (`packages/feature-statusline/src/types.ts:71`, default in
`DEFAULT_STATUSLINE_CONFIG:125`):

```ts
devIndicator: {
  enabled: boolean   // default true
  label: string      // default '🛠 dev'
}
```

Renders the label only when the rendering build is `dev:` **and** `enabled`;
otherwise renders nothing (silent). After (B), inside a dev-mode project only the
dev statusline renders, so "dev build identity" ≡ "dev-mode active" in practice;
basing the segment on build identity is the simplest correct signal. Segment
position is fixed (not configurable — YAGNI).

### (D) `setup --write-status`

**File:** the setup scripted path (`packages/sidekick-cli/src/commands/setup/scripted.ts`),
wired through the flag parser in `setup/index.ts`. Detect-only, no config mutation
(no plugin install, no statusline config, no gitignore, no alias):

1. Detect: `detectAllApiKeys()`, `detectActualStatusline()`, `detectPluginInstallation()`
   (re-exported from `setup-status-service.ts`).
2. Read existing project status; **preserve `devMode`** and any other fields not
   derived from detection.
3. Build `UserSetupStatus` + `ProjectSetupStatus` from detected values and write both
   via `writeUserStatus()` / `writeProjectStatus()`.
4. Exit. Honors `--json` for structured output of what was written.

Satisfies the original ask: writes `~/.sidekick/user-setup-status.json` and the
project `setup-status.json` with correct detected values, without installing
anything for anyone.

## Error handling

- Marker read (B) and detection (C2): any `fs`/parse failure is non-fatal — treated
  as "no markers" / "unknown", never throws out of the guard or doctor. The guard's
  existing fail-open on the `devMode` read is *replaced* by the marker-gated decision,
  but a thrown marker read still degrades to `'proceed'` only when no markers can be
  confirmed.
- `computeBuildIdentity()` already never throws (per the build-identity spec); C2/C3
  consume it directly.
- `--write-status` (D): detection failures degrade per-field to the existing
  `missing`/`none`/`unknown` states rather than aborting the write; a failed file
  write surfaces a non-zero exit and an error message.

## Testing intent

Unit coverage (per `writing-unit-tests`; concrete cases drafted in the plan):

- **Guard (B):** `devMode === true` → bail (no settings read); flag false + markers
  present → bail + warn; flag false + no markers → proceed; flag read throws +
  markers → bail; `SIDEKICK_FORCE_PUBLISHED=1` + markers → proceed; missing/corrupt
  settings → no markers → proceed. `stderr` debounced once per process; log line
  every time.
- **Marker detection:** dev hook command in any hook entry or in `statusLine` → true;
  published-only settings → false; absent/unparseable file → false.
- **C2 doctor check:** the three verdict states; `--fix` re-asserts the flag only in
  the `⚠ dev hooks installed but flag off` state.
- **C3 statusline:** `dev:` identity + enabled → label rendered; published identity →
  empty; `enabled:false` → empty even on dev; custom label honored.
- **(D) writer:** writes both files from detected state; preserves a pre-existing
  `devMode:true`; performs no config mutation (no calls to plugin/statusline/gitignore/
  alias installers); `--json` shape.

## Out of scope / noted

- No change to the daemon spawn / `resolveDaemonPath` logic. The symlink-crash root
  cause is mitigated operationally (the `AGENTS.md` `pnpm install && pnpm build`
  rule) and made *visible* by C1/C2 here, not prevented.
- No automatic repair of a wrong-encoded-id `setup-status.json` beyond the doctor
  `--fix` flag re-assertion; the writer (D) is the deliberate, explicit repair path.
- Statusline segment position is fixed; making it configurable is deferred.
