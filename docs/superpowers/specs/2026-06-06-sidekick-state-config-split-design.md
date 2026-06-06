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

Call-sites repointed from `projectConfigDir` to `projectStateDir`:

- `state/path-resolver.ts`: `rootDir()`, `sessionsDir()`, `globalStateDir()`,
  `logsDir()` (and anything derived from `rootDir()`).
- `ipc/transport.ts`: `getTokenPath()`, `getPidPath()`, `getLockPath()`.
  `getSocketPath()` is **not** changed.
- `setup-status.ts`: the project setup-status file.
- The dev-mode `.bak` writer follows `state/` automatically.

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
  Accepted: state regenerates; doctor could later offer to prune orphans (out of
  scope here).
- **Socket vs. state divergence.** Keeping the socket in `tmp/` while pid/token/lock
  move means the daemon-client must read them from `projectStateDir`, not next to
  the socket. The resolver split makes this explicit; tests assert it.
