# Split `.sidekick/` into project config + user-scoped state

**Bead:** sidekick-5wi7 · **Date:** 2026-06-06 · **Status:** Design approved

## Problem

The project-level `<project-root>/.sidekick/` directory mixes two kinds of files with
opposite lifecycles:

- **Versioned config** the user may want to commit and share with teammates
  (`core.yaml`, `llm.yaml`, `transcript.yaml`, `features.yaml`, `assets/`).
- **Ephemeral runtime state** that is per-machine and regenerates on demand
  (`sessions/`, `state/`, `logs/`, daemon `pid`/`token`/`lock`, setup progress).

Because both live in one directory, `.sidekick/` cannot be cleanly committed: the
managed `.gitignore` section has to carve runtime files back out, and a teammate
cloning the repo inherits nothing useful while a local checkout accumulates churn.

## Goals

- `<project-root>/.sidekick/` holds **only** project config — committable by default.
- All per-project runtime state lives under `~/.sidekick/projects/<encoded-id>/`.
- No behavior change for the no-project (pure user-scope) path.
- A `sidekick doctor` check cleans up the old layout and shrinks the gitignore
  section so the remaining `.sidekick/` is git-friendly.

## Non-goals

- No data-preserving migration. Runtime state is ephemeral; per the project's
  "no backward compat / single-user" constraint we do **not** move existing files.
  Old session history on a given machine is abandoned (it regenerates).
- The Unix domain socket is **not** relocated — it stays hashed under `tmp/` to
  respect the 108-byte socket-path limit.
- The cross-project zombie-daemon registry (`~/.sidekick/daemons/<hash>.pid`) is
  unchanged — it is a global index serving a different purpose.

## Current state

Path resolution is already centralized, which makes this tractable:

| Concern | Resolver | Today resolves to |
|---|---|---|
| State root, sessions, global state, logs | `sidekick-core/src/state/path-resolver.ts` | `<project>/.sidekick/...` |
| Daemon token / pid / lock | `sidekick-core/src/ipc/transport.ts` | `<project>/.sidekick/...` |
| Daemon socket | `sidekick-core/src/ipc/transport.ts` (`getSocketPath`) | hashed path under `tmp/` |
| Config + asset cascade | `sidekick-core/src/config.ts`, `sidekick-core/src/assets.ts` | `<project>/.sidekick/` (among cascade layers) |
| Runtime paths struct | `sidekick-cli/src/context.ts` | `projectConfigDir = <project>/.sidekick`, `userConfigDir = ~/.sidekick` |
| Path encoding (Claude convention) | `sidekick-core/src/claude-paths.ts` | `/Users/x/y` → `-Users-x-y` |

The codebase already half-models a user scope: `getUserDaemonsDir()` →
`~/.sidekick/daemons/`, a user-global config cascade layer, and a `~/.sidekick/logs/`
log fallback all exist today.

## Target layout

```
<project-root>/.sidekick/            CONFIG ONLY (committable)
  core.yaml  llm.yaml  transcript.yaml  features.yaml     committed
  *.local.yaml  .env  .env.local                          gitignored (secrets/overrides)
  assets/                                                  committed
  assets.local/                                            gitignored
  .gitignore                                               committed (trimmed)

~/.sidekick/projects/<encoded-id>/    RUNTIME STATE (ephemeral, never committed)
  sessions/   state/   logs/
  sidekickd.pid   sidekickd.token   sidekickd.lock
  setup-status.json
```

`<encoded-id>` is the absolute project root path encoded with the **same** encoder
used for `~/.claude/projects/`, e.g.
`/Users/scott/src/projects/claude-code-sidekick` →
`-Users-scott-src-projects-claude-code-sidekick`.

## Project registry alignment

`~/.sidekick/projects/<encoded-id>/` is **not new** — the project registry
(`ProjectRegistryService`, for UI project discovery) already owns this directory and
already keys it by the same encoder (`encodeProjectDir` ≡ `encodeProjectPath`,
`/`→`-`). Today each entry holds only `registry.json`. This refactor **unifies**
runtime state into that same per-project directory: `registry.json` coexists with
`sessions/`, `state/`, `logs/`, and the daemon files. There is exactly one
per-project user directory and one path encoder (the two duplicate encoders are
collapsed to one).

Consequence — the registry's `prune()` (run on UI startup) currently does
`rm -rf <entryDir>` on path-missing, `lastActive` age-exceeded, or unreadable
`registry.json`. Because that directory now holds live state, `prune()` is
**hardened**: it never deletes a directory that lacks a valid `registry.json`
(closing the race where a CLI hook writes state before the daemon registers).
Path-missing and age-exceeded removal are retained as intentional cleanup (state is
ephemeral; the daemon heartbeat refreshes `lastActive` for active projects).

## File classification

| File / dir | Disposition | Rationale |
|---|---|---|
| `core.yaml`, `llm.yaml`, `transcript.yaml`, `features.yaml` | stays (committed) | Shareable project config — the entire motivation |
| `.env`, `.env.local`, `*.local.yaml` | stays (gitignored) | Per-machine secrets / overrides, still *project* config |
| `assets/` | stays (committed) | Project-persistent assets in the cascade |
| `assets.local/` | stays (local, untracked by convention) | Project-local assets, highest cascade priority; not in the managed gitignore section (unchanged) |
| `sessions/`, `state/`, `logs/` | moves | Pure runtime; regenerates |
| `sidekickd.pid`, `sidekickd.token`, `sidekickd.lock` | moves | Daemon runtime |
| `setup-status.json` | moves | Per-machine setup *progress*, not shareable config |
| Dev-mode `.bak` history | moves (under `state/`) | Rides with `state/` |
| Socket (`tmp/`) | unchanged | 108-byte path limit |
| `~/.sidekick/daemons/<hash>.pid` | unchanged | Global zombie-detection index |

## Resolver design

Split the single conceptual `.sidekick/` location into two resolvers with single,
separate responsibilities:

- **`projectConfigDir`** (exists) — `<project>/.sidekick/`. Consumed by config
  loaders (`config.ts`) and the asset cascade (`assets.ts`). **Unchanged.**
- **`projectStateDir`** (new) — `~/.sidekick/projects/<encoded-id>/`. The single
  source of truth for the runtime-state root.

`projectStateDir` derivation:

```
projectStateDir(projectRoot?) =
  projectRoot ? join(userRoot, "projects", encodeProjectPath(projectRoot))
              : userRoot          // no-project / pure user scope
```

where `userRoot = ~/.sidekick` and `encodeProjectPath` is the **existing exported
function** in `claude-paths.ts` (`/Users/x/y` → `-Users-x-y`) — reused directly, so
there is exactly one path encoder (DRY). No extraction needed.

Call-sites repointed to `projectStateDir`. The chokepoint (`PathResolver`) covers
every `StateService` consumer; the remainder are **direct joins** that bypass
`StateService` and must be repointed individually:

- **Chokepoint** — `state/path-resolver.ts`: `rootDir()`/`sessionsDir()`/
  `globalStateDir()`/`logsDir()` and everything derived from `rootDir()`. This alone
  redirects all 9 project-scope `StateService` sites; the dev-mode `.bak` writer
  follows `state/` automatically.
- **Direct joins (core)** — `ipc/transport.ts` (`getTokenPath`/`getPidPath`/
  `getLockPath`; `getSocketPath` unchanged), `daemon-health.ts` (`daemon-health.json`),
  `state/state-journal.ts` (`state-history.jsonl`), `setup-status-service.ts`
  (project status file).
- **Direct joins (cli)** — `runtime.ts` (CLI log path + sessions dir; no-project →
  user scope), `commands/uninstall.ts` (logs/sessions/state + pid/token/lock +
  project setup-status detection/removal), `commands/dev-mode.ts` (clean targets).
- **Direct joins (daemon)** — `daemon.ts` (log dir + sessions dir; plus the 5
  `RuntimePaths` builds, which keep `projectConfigDir` config-scope and add
  `projectStateDir`).
- **Direct joins (ui server)** — `sidekick-ui/server/` reads project state for the
  monitoring UI: `utils.ts`, `sessions-api.ts`, `state-snapshots-api.ts`,
  `transcript-api.ts`, `timeline-api.ts`. All must read from `projectStateDir`
  (the UI already resolves the real project path via the registry).
- **Fakes** — `testing-fixtures` `MockStateService` mirrors the real path scheme.

`context.ts` `RuntimePaths` gains a `projectStateDir` field alongside the existing
`projectConfigDir`.

## No-project / user-scope behavior

When there is no project context, `projectStateDir` resolves to `~/.sidekick/`
(the user root) — identical to today's user-scope behavior. No new sentinel
directory; the dual-scope contract is preserved unchanged.

## Migration: lazy cutover + doctor cleanup

1. **Lazy cutover.** On the first run after upgrade, the repointed resolvers simply
   create and use `~/.sidekick/projects/<encoded-id>/`. Old ephemeral files left in
   `<project>/.sidekick/` are ignored; the daemon recreates `pid`/`token`/`lock`,
   sessions/state/logs regenerate. No file moving of live daemon state.

2. **Doctor cleanup** (`sidekick doctor`, reusing the existing doctor-check +
   `gitignore.ts` pattern), idempotent and **gated on no legacy daemon being live**:
   - **Live-daemon safety gate (runs first).** Read the legacy
     `<project>/.sidekick/sidekickd.pid` (and `.lock`). A pre-upgrade daemon may
     still be running against the old paths while the upgraded CLI targets
     `projectStateDir`; deleting its `pid`/`token`/`lock`/`state` would orphan it,
     break client auth/coordination, and erase recovery logs. If the referenced
     process is alive, **refuse destructive removal**: report that a pre-upgrade
     daemon is still running and require it be stopped (`sidekick daemon stop` /
     `kill`) before re-running. Proceed past the gate only when no legacy daemon is
     live (process absent or stopped). Risk-asymmetric default: when liveness is
     uncertain, do **not** delete.
   - Detect leftover runtime entries in `<project>/.sidekick/` (`sessions/`,
     `state/`, `logs/`, `sidekickd.*`, `setup-status.json`) and remove them.
   - Trim the managed `.gitignore` section to only the entries that remain and must
     stay untracked: `.env`, `.env.local`, `*.local.yaml`. (The managed section's
     pre-split entries `logs/`, `sessions/`, `state/`, `setup-status.json`,
     `sidekick*.pid`, `sidekick*.token` all move out and are dropped.
     `assets.local/` is not part of the managed section today and is out of scope.)
   - Report what was removed/trimmed; with `--fix`, apply (still subject to the gate).

After cleanup, `<project>/.sidekick/` contains only committable config plus a small
gitignore section for secrets/overrides.

## Decisions (resolved during design)

- **`setup-status.json` → state.** It records per-machine setup progress, not
  shareable config, so it belongs with runtime state.
- **Daemon zombie registry stays separate.** `~/.sidekick/daemons/` is a global
  cross-project index; folding it into `projects/<id>/` would break zombie scans.
- **Gitignore is trimmed, not removed.** `.env`/`*.local.yaml`/`assets.local/`
  still must be ignored; the rest of `.sidekick/` becomes committable.
- **Encoded path over hash/UUID.** Matches the existing `~/.claude/projects/`
  convention, is human-readable/debuggable, and reuses one encoder. Move-fragility
  is acceptable for a single-user tool (state regenerates).
- **Unify state into the registry dir, one encoder.** State shares the existing
  per-project registry directory rather than a parallel root; the two duplicate
  encoders (`encodeProjectPath`, `encodeProjectDir`) collapse to one. DRY, and the
  encoding already matches.
- **Harden `prune()` instead of separating roots.** `prune()` never deletes a
  directory lacking a valid `registry.json` (race-safe); path-missing/age-exceeded
  removal is retained as deliberate cleanup of ephemeral state.

## Testing strategy

- Unit: `projectStateDir` derivation (with project → `projects/<id>/`, without
  project → user root) using the existing `encodeProjectPath`.
- Unit: updated `path-resolver.ts` and `transport.ts` resolver tests asserting the
  new state root and that `getSocketPath()` is unchanged.
- Unit: doctor cleanup — live-daemon safety gate (legacy pid alive → refuse
  removal; stale or absent pid → proceed), detects and removes old runtime entries,
  trims the gitignore section, and is idempotent on a second run.
- IPC-touching tests run with `dangerouslyDisableSandbox` per project rules.
- Verification gate: `pnpm build && pnpm typecheck && pnpm lint` (fresh worktree
  requires `pnpm install` + `pnpm build` first).

## Risks

- **Stale references on project move/rename** orphan a `projects/<id>/` directory.
  Accepted: state regenerates; path-missing `prune()` cleans these on next UI start.
- **Age-based prune now clears idle state.** A project untouched for
  `projects.retentionDays` (default 30) loses its whole state dir (history, logs) on
  the next UI startup, not just `registry.json`. Accepted: state is ephemeral and the
  daemon heartbeat refreshes `lastActive` for any active project. Retention is
  configurable if 30 days proves too aggressive.
- **Socket vs. state divergence.** Keeping the socket in `tmp/` while pid/token/lock
  move means the daemon-client must read them from `projectStateDir`, not next to
  the socket. The resolver split makes this explicit; tests assert it.
