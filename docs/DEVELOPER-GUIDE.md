# Sidekick Developer Guide

Practical reference for developing, testing, and extending the Sidekick monorepo.

For the executive architectural overview, see [ARCHITECTURE.md](./ARCHITECTURE.md). For detailed design documents, see [docs/design/](./design/).

---

## Table of Contents

1. [Architecture Overview](#architecture-overview)
2. [Getting Started](#getting-started)
3. [Package Dependency Graph](#package-dependency-graph)
4. [How Hooks Work](#how-hooks-work)
5. [Development Workflow](#development-workflow)
6. [Testing Strategy](#testing-strategy)
7. [Configuration System](#configuration-system)
8. [Cross-Package Conventions](#cross-package-conventions)
9. [Adding a New Package](#adding-a-new-package)
10. [Distribution and Publishing](#distribution-and-publishing)

---

## Architecture Overview

Sidekick is a **Claude Code hooks companion** that enhances Claude Code sessions with session tracking, reminders, personas, and a status line. It is implemented as a **pnpm monorepo** of TypeScript packages under `packages/`.

### Packages and Their Roles

| Package | Scope Name | Role |
|---------|-----------|------|
| `types` | `@sidekick/types` | Shared TypeScript types and Zod schemas. Zero runtime dependencies beyond Zod. Leaf node in the dependency graph. |
| `sidekick-core` | `@sidekick/core` | Core runtime library: config cascade, transcript service, structured logging (pino), scope resolution, asset resolver, IPC client. |
| `shared-providers` | `@sidekick/shared-providers` | LLM provider abstractions (Claude CLI, OpenAI, OpenRouter, plus emulators for zero-cost testing) with retry logic and fallback chains. |
| `testing-fixtures` | `@sidekick/testing-fixtures` | Shared test infrastructure: service mocks (`MockLLMService`, `MockHandlerRegistry`, etc.) and context, config, feature and logger factories. |
| `feature-reminders` | `@sidekick/feature-reminders` | Reminder staging, consumption, and cross-reminder coordination via `ReminderOrchestrator`. |
| `feature-session-summary` | `@sidekick/feature-session-summary` | LLM-based conversation analysis, persona selection, snarky/resume message generation. |
| `feature-statusline` | `@sidekick/feature-statusline` | Token tracking, context bar, git branch display, persona indicator. |
| `sidekick-daemon` | `@sidekick/daemon` | Background Node.js process for async work: LLM calls, transcript analysis, state management. Communicates via IPC (Unix domain sockets). |
| `sidekick-cli` | `@sidekick/cli` | CLI entrypoint and hook dispatcher. Synchronous responses to Claude Code, reads staged files from the daemon. |
| `sidekick-dist` | `@scotthamilton77/sidekick` | esbuild bundle for npm distribution. The published package that `npx` invokes. |
| `sidekick-plugin` | (not on npm) | Claude Code plugin definition: `hooks.json`, skills, and `plugin.json`. |
| `sidekick-ui` | `@sidekick/ui` | React SPA monitoring UI for time-travel debugging (Vite + Tailwind). |

### High-Level Data Flow

```
Claude Code
    |
    | (hook events: SessionStart, UserPromptSubmit, PreToolUse, PostToolUse, Stop, etc.)
    v
sidekick-cli  ----IPC (fire-and-forget)----> sidekick-daemon
    |                                              |
    | reads staged files                           | writes staged files
    | (sync response to Claude Code)               | (async LLM calls, transcript analysis)
    v                                              v
<stateRoot>/sessions/{id}/stage/            <stateRoot>/sessions/{id}/state/
```

(`<stateRoot>` = the per-project state dir `~/.sidekick/projects/<encoded-id>/`, outside the repo.)

---

## Getting Started

### Prerequisites

| Tool | Version | Install (macOS) |
|------|---------|-----------------|
| Homebrew | Latest | [brew.sh](https://brew.sh) (macOS built-in, Linux: linuxbrew) |
| Node.js | >=20.x | `brew install node` |
| pnpm | 9.12.2 | `corepack enable && corepack prepare pnpm@9.12.2 --activate` |
| Git | >=2.x | `brew install git` |
| Claude Code CLI | Latest | [Install guide](https://docs.claude.com/en/docs/claude-code) |

### Claude Code Plugins

The maintainer's workflow uses several Claude Code plugins. They are optional: nothing in the build or tests needs them. Install them from the marketplace:

```bash
# Official plugins (code review, code simplifier, context7, etc.)
claude plugin marketplace add https://github.com/anthropics/claude-plugins-official.git
claude plugin install code-review@claude-plugins-official
claude plugin install code-simplifier@claude-plugins-official
claude plugin install context7@claude-plugins-official
claude plugin install superpowers@claude-plugins-official

# Beads issue tracking plugin
claude plugin marketplace add steveyegge/beads
claude plugin install beads
```

> **Tip**: The [devcontainer](#dev-container-recommended) installs all of the above automatically — it's the fastest path to a working environment.

### Clone and Build

```bash
git clone https://github.com/scotthamilton77/claude-code-sidekick.git
cd claude-code-sidekick
pnpm install
pnpm build
```

### Verify the Build

```bash
pnpm typecheck   # Type-check all packages (including test files)
pnpm test        # Run all unit tests (mocked LLM, zero API costs)
pnpm lint        # ESLint all packages
```

### Dev Container (Recommended)

A `.devcontainer/` configuration is provided for VS Code Remote Containers / GitHub Codespaces. It's the recommended path for new contributors — everything is installed automatically via `post-create.sh`:

- **Homebrew** (package manager)
- **agents-config** — the maintainer's Claude Code skills and personas ([public repo](https://github.com/scotthamilton77/agents-config)); cloned next to the workspace when absent, and its install script always runs
- **beads** (`bd`, the maintainer's issue tracker)
- **Claude Code plugins**: code-review, code-simplifier, context7, frontend-design, playwright, superpowers, typescript-lsp (from `claude-plugins-official`), and beads (from `steveyegge/beads`)
- **pnpm** and project dependencies

API keys come from the host's `~/.secrets/api-keys` file, which the container bind-mounts read-only and sources at shell startup. The file is optional: `initializeCommand` creates `~/.secrets` on the host if it is missing, and setup skips sourcing when there is no key file. See [.devcontainer/README.md](../.devcontainer/README.md).

---

## Package Dependency Graph

Each package's workspace `dependencies` (runtime, from its `package.json`):

```
@sidekick/types                     (leaf -- zero workspace deps)
@sidekick/shared-providers          -> types
@sidekick/core                      -> types, shared-providers
@sidekick/feature-session-summary   -> types, core, shared-providers
@sidekick/feature-reminders         -> types, core, feature-session-summary
@sidekick/feature-statusline        -> types, core, feature-session-summary
@sidekick/daemon                    -> types, core, shared-providers,
                                       feature-reminders, feature-session-summary
@sidekick/cli                       -> types, core, feature-reminders,
                                       feature-session-summary, feature-statusline
@sidekick/ui                        -> types, core
@scotthamilton77/sidekick           (sidekick-dist: esbuild bundle of cli -- published to npm)
```

`@sidekick/testing-fixtures` depends on `types` and is test-only: core, shared-providers, the feature packages, daemon and cli list it under `devDependencies`, and it lists `core` the same way.

**Import order rule**: `@sidekick/types` -> `@sidekick/core` -> feature packages. This prevents circular dependencies.

All runtime packages use **CommonJS output** (`"type": "commonjs"`) for Claude Code hook compatibility. The exception is `sidekick-ui`, which uses ESM (`"type": "module"`) as a Vite-based React SPA.

---

## How Hooks Work

### The Plugin System

Claude Code's hook system allows external commands to run at specific conversation lifecycle events. Sidekick registers hooks via a `hooks.json` file in the plugin package (`packages/sidekick-plugin/hooks/hooks.json`).

Each hook entry invokes the Sidekick CLI:

```json
{
  "hooks": {
    "SessionStart": [{
      "hooks": [{ "type": "command", "command": "npx @scotthamilton77/sidekick hook session-start --project-dir=$CLAUDE_PROJECT_DIR" }]
    }],
    "UserPromptSubmit": [{
      "hooks": [{ "type": "command", "command": "npx @scotthamilton77/sidekick hook user-prompt-submit --project-dir=$CLAUDE_PROJECT_DIR" }]
    }]
  }
}
```

The statusline is not part of the plugin. Claude Code accepts only `hooks` and `modules` in a plugin's `hooks.json`, so the `statusLine` entry lives in a settings file, written by `sidekick setup` or `sidekick doctor --fix`.

### Hook Lifecycle Events

| Event | When It Fires | Sidekick Behavior |
|-------|--------------|-------------------|
| `SessionStart` | New conversation begins | Daemon startup, session initialization |
| `UserPromptSubmit` | User sends a prompt | Stage reminders, update transcript metrics |
| `PreToolUse` | Before a tool is invoked | Cadence-based "pause and reflect" reminders |
| `PostToolUse` | After a tool completes | Transcript metrics update |
| `Stop` | Assistant finishes responding | "Verify completion" reminders after modifications |
| `PreCompact` | Before context compaction | Snapshot transcript state for UI time-travel |
| `PostCompact` | After context compaction | Daemon resets the session's context-token count; the statusline shows it as indeterminate until the next usage report |
| `SubagentStart` | A subagent is launched | Dispatches a subagent-scoped event (`agentId`, `agentType`); handlers may inject `additionalContext` |
| `SubagentStop` | A subagent finishes | Dispatches a subagent-scoped event; responses share `Stop`'s blocking semantics |
| `SessionEnd` | Conversation ends | Cleanup, daemon shutdown |

### CLI/Daemon Split

The CLI must respond **synchronously** to Claude Code (hooks block the conversation). Expensive work (LLM calls, transcript analysis) runs in the **daemon** asynchronously.

1. Claude Code fires a hook event.
2. The **CLI** receives it, reads any staged files from `<stateRoot>/sessions/{id}/stage/`, and returns a response (e.g., a reminder message or empty).
3. The CLI also sends the event to the **daemon** via IPC (fire-and-forget over a Unix domain socket). The socket lives in `$XDG_RUNTIME_DIR` or the OS temp dir as `sidekick-<hash>.sock` — not under `.sidekick/` — because `sockaddr_un` caps paths at 108 bytes.
4. The daemon processes the event asynchronously: runs LLM calls, updates session state, stages files for future CLI reads.

### Dev-Mode vs Plugin

In **dev-mode**, hook scripts under `scripts/dev-sidekick/` invoke the local CLI build directly (`node packages/sidekick-cli/dist/bin.js`). This bypasses npm and is used for rapid iteration within this project.

In **plugin mode**, `hooks.json` uses `npx @scotthamilton77/sidekick` which fetches the published npm package. This is how end users consume Sidekick.

---

## Development Workflow

### Getting Started with Dev-Mode

Dev-mode is the contributor workflow for testing local changes within this project. It registers hook scripts in `.claude/settings.local.json` that point at your local build instead of the npm package.

```bash
# 1. Build the monorepo
pnpm build

# 2. Enable dev-mode (installs local hook scripts)
pnpm sidekick dev-mode enable

# 3. Verify dev-mode is active
pnpm sidekick dev-mode status
```

After enabling, the Sidekick statusline and persona should appear in your Claude Code session. If hooks are not firing, check `pnpm sidekick dev-mode status` to verify the hook scripts exist and point to the correct local build paths.

### Iterating on Code

1. Make changes to source files under `packages/`.

2. Rebuild:
   ```bash
   pnpm build
   ```

Claude Code picks up hook changes automatically — no restart required. Changes to daemon code require a daemon restart (`pnpm sidekick daemon kill && pnpm sidekick daemon start`).

### Troubleshooting Dev-Mode

**Hooks not firing**: Run `pnpm sidekick dev-mode status` to check hook script paths. If they point to stale locations, run `pnpm sidekick dev-mode disable && pnpm sidekick dev-mode enable` to re-register.

**Plugin and dev-mode conflict**: If both the marketplace plugin and dev-mode are active, `pnpm sidekick doctor` reports a `both` status. THIS SHOULD NOT BE A PROBLEM (sidekick is engineered to run safely in this configuration, favoring the dev-mode hooks), but if you suspect it is causing issues, disable one — typically disable the plugin when developing:
```bash
claude plugin uninstall sidekick
```

**Daemon not picking up changes**: The daemon is a long-running process. If you changed daemon code, you must restart it:
```bash
pnpm sidekick daemon kill
pnpm sidekick daemon start
```

**Full reset of transient state**: Use `clean` or `clean-all` to wipe transient state:
```bash
pnpm sidekick dev-mode clean       # Truncate logs, kill daemon(s)
pnpm sidekick dev-mode clean-all   # Also removes sessions, sockets, state
```

### Verification Checklist

Before considering any change complete:

```bash
pnpm build       # Build all packages
pnpm typecheck   # Type-check (includes test files)
pnpm lint        # ESLint
pnpm test        # Unit tests
```

### Checking the OpenRouter Catalogue

Two hand-maintained tables describe a third-party catalogue that changes without notice: the `AVAILABLE MODELS` header comment in `assets/sidekick/defaults/llm.defaults.yaml`, and the pricing table in `packages/sidekick-plugin/skills/sidekick-setup/resources/LLM.md`. `pnpm check:models` compares both against the live catalogue at `https://openrouter.ai/api/v1/models` and reports every row whose price or context window has moved, naming the file, line and correct value.

It also checks the case that actually takes users down: every model a shipped `profiles` or `fallbackProfiles` entry is pinned to must still exist in the catalogue. A delisted model there is a live 404 on the default configuration, not merely a stale menu.

```bash
pnpm check:models                     # fetch the live catalogue
pnpm check:models --catalogue=<file>  # read a saved payload instead
```

Exit status is 0 for clean, 1 for drift, 2 when the catalogue cannot be read — so an unreachable endpoint never masquerades as a clean result. The fetch is bounded by a 15s wall-clock budget covering the whole ~670KB response, and a stall reports the endpoint and the budget on one line rather than wedging. `--catalogue=<file>` never touches the network at all. Run it when touching either table, when changing a profile's model, and when a model-related failure is being diagnosed.

**This is a maintainer command, deliberately outside `pnpm build`, `pnpm test` and `pnpm lint`.** Nothing routine may depend on openrouter.ai being reachable: a vendor outage must not be able to fail a build, and the shipped defaults must stay readable in the repo rather than being generated by a network fetch. The cost of that choice is that the check only detects drift when someone runs it, which is the reason it is named in the Verification Checklist's neighbourhood and in the table's own maintenance path rather than left to be remembered.

The parsing half is covered offline by `test/tooling/model-catalogue-check.test.ts`, which pins the two behaviours that make the check trustworthy: a row is read whether its delimiters are box-drawing characters or ASCII pipes, and a provider routing slug (`deepinfra/fp8` and friends) is never mistaken for a model id. Only the Model column of a table that also prices its models is treated as a model reference, which is what keeps the routing-slug columns and the prose allowlist examples out.

### Issue Tracking

Contributors work from [GitHub Issues](https://github.com/scotthamilton77/claude-code-sidekick/issues) and pull requests. All work happens on **branches** — never commit directly to `main`:

```bash
git checkout -b feat/short-description # Branch from main

# ... do the work ...

git push -u origin feat/short-description
gh pr create                          # Open a PR against main, referencing the issue
```

**Maintainer note**: the maintainer tracks internal work with [beads](https://github.com/steveyegge/beads) (`bd`). Its Dolt database is not part of the git checkout; it syncs with `bd dolt pull` / `bd dolt push`. Day-to-day: `bd ready`, `bd show <id>`, `bd update <id> --claim`, `bd close <id>`.

### Useful CLI Commands

```bash
# Session management
pnpm sidekick sessions --format=table

# Daemon lifecycle
pnpm sidekick daemon status
pnpm sidekick daemon start
pnpm sidekick daemon stop
pnpm sidekick daemon kill

# Dev-mode management
pnpm sidekick dev-mode status
pnpm sidekick dev-mode enable
pnpm sidekick dev-mode disable
pnpm sidekick dev-mode clean       # Truncate logs, kill daemon
pnpm sidekick dev-mode clean-all   # Full cleanup including sessions

# Personas
pnpm sidekick persona list --format=table
pnpm sidekick persona test marvin --session-id=abc --type=snarky

# Monitoring UI
pnpm sidekick ui
```

### Logs

Sidekick writes structured logs (pino JSON) outside the repo, to
`<stateRoot>/logs/` — `sidekick.<n>.log` from the CLI, `sidekickd.<n>.log` from the daemon. The `<n>`
is a rotation counter written by pino-roll (`sidekick.1.log`, `sidekick.2.log`, …); this directory holds
no file at the bare `sidekick.log`. (Per-session logs under
`<stateRoot>/sessions/<id>/logs/` are a separate unrotated sink and *do* use bare filenames.)

State is keyed per project path, so **a linked git worktree gets its own `<stateRoot>`** — and any hook
or CLI call firing there creates it. Its existence therefore tells you nothing about whether the logs you
want are inside it; in a worktree they are usually still under the main checkout's state root. Let the
CLI resolve which directory actually holds them rather than composing the path yourself.

Ask the CLI for the directory instead of deriving it. `--field=effectiveLogsDir` resolves straight to the
logs directory that actually holds rotated logs, so you never append `/logs` to a root or decide which
root is live. Two notes: `pnpm --silent` is required, because pnpm's banner goes to **stdout** and would
corrupt the captured value; and to inspect a *different* project than the current one, add
`--project-dir=/abs/path`. Run `pnpm --silent sidekick paths` bare to see every resolved path plus a
guide to the keys.

```bash
LOGS_DIR=$(pnpm --silent sidekick paths --field=effectiveLogsDir)

# Tail the newest log file. Rotation (2MB, 2 files kept) renames the target, so a long-running
# tail goes silent once the log rolls — re-run this command to follow the new file.
tail -f "$(ls -t "$LOGS_DIR"/sidekick.*.log | head -1)"

# Enable debug logging
# Option 1: Environment variable
SIDEKICK_LOG_LEVEL=debug pnpm sidekick daemon start

# Option 2: YAML config (.sidekick/core.local.yaml)
# logging:
#   level: debug
```

---

## Testing Strategy

### Test Framework

All packages use **Vitest**. Each package runs its own `vitest.config.ts` through its `test` script, and `pnpm test` runs them all via `pnpm -r test` (plus the root tooling tests in `test/tooling/`). Most packages enable coverage by default (v8 provider). Each package writes text, HTML, and LCOV coverage reports to its own `packages/<name>/coverage/` directory (gitignored).

### Running Tests

```bash
# All tests (default -- mocked LLM, zero API costs)
pnpm test

# Single package
pnpm --filter @sidekick/core test

# Single test file
pnpm --filter @sidekick/core test -- src/__tests__/config-service.test.ts

# With coverage report
pnpm test:coverage
```

### IPC Test Exclusions (Sandbox)

IPC tests use Unix domain sockets, which fail inside the Claude Code sandbox (`EPERM` on socket operations). When running tests from within a Claude Code session:

```bash
# Exclude IPC-related test files
pnpm --filter @sidekick/core test -- --exclude '**/{ipc,ipc-service,daemon-client}.test.ts'
```

IPC tests are not gated by any flag: they run in every default `pnpm test`. Outside the sandbox (normal terminal), all tests pass without exclusions.

### Integration Tests

Tests that spawn the real Claude CLI and make paid API calls (`packages/shared-providers/src/__tests__/claude-cli-integration.test.ts`) are **skipped in default runs** to prevent charges. Enable them explicitly:

```bash
INTEGRATION_TESTS=1 pnpm test
```

### Test Infrastructure

The `@sidekick/testing-fixtures` package provides shared test utilities:

- **Mock services**: `MockLLMService`, `MockLogger`, `MockTelemetry`, `MockConfigService`, `MockAssetResolver`, `MockHandlerRegistry`, `MockStagingService`, `MockTranscriptService`, `MockStateService`, `MockDaemonClient`, `MockProfileProviderFactory`
- **Context factories**: `createMockDaemonContext`, `createMockCLIContext`
- **Other factories**: `createTestConfig`, `createTestFeature` / `createRecordingFeature`, `createFakeLogger`, `createDefaultMetrics`, `createDefaultTokenUsage`

Import test utilities from the fixtures package:

```typescript
import { createMockDaemonContext, MockLLMService } from '@sidekick/testing-fixtures';
```

---

## Configuration System

Sidekick uses **YAML-based configuration** with a cascade that merges settings from multiple layers. Later layers override earlier ones.

### Cascade Order (lowest to highest priority)

1. **External YAML defaults**: `assets/sidekick/defaults/*.yaml`
2. **Internal defaults**: Zod schema defaults (hardcoded fallbacks)
3. **Environment variables**: `SIDEKICK_*` prefixed + `.env` files
4. **User domain YAML**: `~/.sidekick/*.yaml`
5. **Project domain YAML**: `.sidekick/*.yaml`
6. **Project-local overrides**: `.sidekick/*.local.yaml` (untracked)

### Configuration Domains

| File | Contents |
|------|----------|
| `core.yaml` | Logging level, paths, daemon settings |
| `llm.yaml` | LLM profiles: provider (`openrouter`, `openai`, `claude-cli`, `emulator`), model name, API key reference |
| `transcript.yaml` | Transcript processing thresholds |
| `features.yaml` | Feature flags and tuning parameters |

### Local Overrides

Use `.local.yaml` files for untracked per-developer overrides:

```yaml
# .sidekick/core.local.yaml
logging:
  level: debug
```

Access configuration programmatically via `ConfigService` from `@sidekick/core`. Never import `dotenv` directly.

---

## Cross-Package Conventions

These patterns are enforced by code review and documented in `packages/AGENTS.md`:

| Concern | Convention |
|---------|-----------|
| **Logging** | Always via `pino` from `@sidekick/core`. Never `console.log`. |
| **Configuration** | Via `ConfigService` from `@sidekick/core`. Never import `dotenv` directly. |
| **Types** | Shared interfaces live in `@sidekick/types`. |
| **Testing** | Use mocks/factories from `@sidekick/testing-fixtures`. |
| **LLM calls** | Always via `@sidekick/shared-providers`. Never call LLM SDKs directly. |
| **File size** | Guideline: under 500 lines per file and 20 lines per method; some existing files exceed it. |
| **Module format** | CommonJS (`"type": "commonjs"`) for runtime packages; `sidekick-ui` is ESM (`"type": "module"`). |
| **Build** | `tsc -b` (project references) for each package. |
| **Exports** | From `src/index.ts` with explicit type exports. |

---

## Adding a New Package

1. Create a directory under `packages/` (e.g., `packages/feature-foo/`).

2. Create `package.json` with the `@sidekick/` scope:
   ```json
   {
     "name": "@sidekick/feature-foo",
     "version": "0.1.0",
     "type": "commonjs",
     "main": "dist/index.js",
     "types": "dist/index.d.ts",
     "scripts": {
       "build": "tsc -b",
       "test": "vitest run"
     },
     "dependencies": {
       "@sidekick/types": "workspace:*",
       "@sidekick/core": "workspace:*"
     },
     "devDependencies": {
       "@sidekick/testing-fixtures": "workspace:*",
       "typescript": "^5.9.3",
       "vitest": "^4.1.5"
     }
   }
   ```

3. The package is auto-discovered by `pnpm-workspace.yaml` (which includes `packages/*`).

4. If it has tests, add a `vitest.config.ts` (copy a sibling package's, which resolves `@sidekick/*` to source via `vitest.workspace-aliases.ts`). The `test` script picks it up and `pnpm test` reaches it through `pnpm -r test`.

5. Create `tsconfig.json` with project references to dependencies.

6. Export from `src/index.ts` with explicit type exports.

7. Run `pnpm install` to link the workspace dependency, then `pnpm build` to verify.

---

## Distribution and Publishing

> **Maintainer only**: publishing needs npm publish rights to `@scotthamilton77/sidekick`. Contributors do not need this section; use [dev-mode](#getting-started-with-dev-mode) to test changes.

### Publishing with publish-dist (Preferred)

The `publish-dist` script handles version bumping, building, publishing, committing, and tagging in one step:

```bash
pnpm run publish:dist            # Bump patch (0.1.0 -> 0.1.1) and publish
pnpm run publish:dist minor      # Bump minor (0.1.1 -> 0.2.0) and publish
pnpm run publish:dist major      # Bump major (0.2.0 -> 1.0.0) and publish
pnpm run publish:dist --no-bump  # Publish current version as-is
```

The script will:
1. Check for uncommitted changes (fail if dirty)
2. Bump version in `packages/sidekick-dist/package.json` and sync to plugin metadata
3. Build all packages
4. Publish to npm
5. Commit the version bump and create a `v{version}` git tag

After publishing, push the commit and tag: `git push && git push --tags`

### How the npm Package is Built

The `sidekick-dist` package uses **esbuild** to bundle the entire CLI into a single file (`dist/bin.js`). This is what gets published to npm as `@scotthamilton77/sidekick`.

```bash
# Build the monorepo first
pnpm build

# Bundle for distribution (runs automatically on publish via prepublishOnly)
cd packages/sidekick-dist
pnpm run bundle
```

### Publishing to npm

```bash
# 1. Verify you are logged in
npm whoami

# 2. Check current published versions
npm view @scotthamilton77/sidekick versions

# 3. Bump version in packages/sidekick-dist/package.json

# 4. Publish (prepublishOnly triggers the bundle)
cd packages/sidekick-dist
npm publish --access public --tag latest

# 5. Verify
npm view @scotthamilton77/sidekick dist-tags
```

### Testing the Published Package in Another Project

```bash
cd /path/to/other/project
claude --plugin-dir=/path/to/claude-code-sidekick/packages/sidekick-plugin
```

The plugin's `hooks.json` calls `npx @scotthamilton77/sidekick`, which fetches from npm (not the local build).

### Dev-Mode vs Plugin Testing

| Aspect | Dev-Mode | Plugin Testing |
|--------|----------|----------------|
| **Where** | This project only | Any project |
| **CLI source** | Local build (`packages/sidekick-cli/dist/`) | npm (`npx @scotthamilton77/sidekick`) |
| **Setup** | `pnpm sidekick dev-mode enable` | `npm publish` + `--plugin-dir` |
| **Hook scripts** | `scripts/dev-sidekick/*` | `packages/sidekick-plugin/hooks/hooks.json` |
| **Use case** | Rapid iteration | End-to-end / integration testing |

---

## Further Reading

- [ARCHITECTURE.md](./ARCHITECTURE.md) -- Executive architectural overview and LLD reference index
- [docs/design/flow.md](./design/flow.md) -- Event model, hook flows, handler registration
- [docs/design/CORE-RUNTIME.md](./design/CORE-RUNTIME.md) -- RuntimeContext, services, bootstrap
- [docs/design/CLI.md](./design/CLI.md) -- CLI framework and hook dispatcher
- [docs/design/DAEMON.md](./design/DAEMON.md) -- Background daemon, IPC, state management
- [docs/design/CONFIG-SYSTEM.md](./design/CONFIG-SYSTEM.md) -- Configuration cascade details
- [docs/design/LLM-PROVIDERS.md](./design/LLM-PROVIDERS.md) -- Provider adapters and retry logic
- [docs/design/TEST-FIXTURES.md](./design/TEST-FIXTURES.md) -- Test mocks, factories, harnesses
- [packages/AGENTS.md](../packages/AGENTS.md) -- Monorepo conventions and cross-package patterns
