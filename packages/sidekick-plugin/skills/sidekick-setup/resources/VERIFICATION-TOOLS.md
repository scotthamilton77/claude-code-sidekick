# Verification Tools Reference

**Default file:** `assets/sidekick/defaults/features/reminders.defaults.yaml`
**Override locations:** `~/.sidekick/features.yaml` or `.sidekick/features.yaml` under `reminders.settings`

The reminders feature includes a per-tool **verification engine** that tracks whether build / typecheck / test / lint commands have been run since the last source-code edit. This file is the full reference for that engine. For the surrounding reminders feature (pause-and-reflect, completion detection, etc.) see [REMINDERS.md](REMINDERS.md) and the settings table in [FEATURES.md](FEATURES.md).

## How It Works

Each verification category (`build`, `typecheck`, `test`, `lint`) tracks a state machine:

```
                  source-code edit
       VERIFIED ──────────────────► STAGED
          ▲                            │
          │   tool command observed    │
          └────────────────────────────┘
```

1. Initially: each category is **VERIFIED** (assumed clean).
2. When a file matching the category's `clearing_patterns` is edited `clearing_threshold` times → category transitions to **STAGED** (needs re-run).
3. When a Bash command matching one of the category's `patterns` runs → category transitions back to **VERIFIED**.
4. While any category is STAGED, `verify-completion` is eligible to fire when the assistant claims completion.

`max_verification_cycles` (in `reminders.settings`) caps how many times we'll re-stage and re-evaluate before giving up. Default `-1` = unlimited; `0` = disabled (verify-completion never re-stages); positive = exact limit.

## Top-Level Reminder Settings

| Setting | Type | Default | Description |
|---------|------|---------|-------------|
| `pause_and_reflect_threshold` | number | 60 | Tool calls per turn before pause-and-reflect fires (counts `toolsThisTurn` since last user prompt) |
| `reminder_thresholds.<id>` | number | varies | Throttle (in conversation **turns** — one user prompt each, not transcript messages) between injections of a given reminder. Sets the interval only — which reminders are throttled is registered in code via `registerThrottledReminder()`, not by any YAML field. An entry for a reminder that never registers is ignored. Built-in defaults: `user-prompt-submit: 5`, `remember-your-persona: 8`, `caveman-mode: 8` |
| `command_runners[].prefix` | array of `{ prefix }` | (full default list) | Bash prefixes that switch tool-pattern matching from anchored (first token) to unanchored (anywhere). E.g. with prefix `uv run`, the command `uv run mypy` matches the `mypy` pattern even though `uv` is the first token. **Array merge: replace** — your override fully replaces defaults |
| `source_code_patterns` | array of glob | (full default list) | Glob patterns (picomatch) — edits to matching files stage the verify-completion reminder. Documentation files (`*.md`) are excluded by default. Prefix an entry with `!` to exclude; exclusions win over positive patterns regardless of order. Defaults exclude YAML/TOML under `assets/` and `content/` (prose and data, not build-affecting config) |
| `max_verification_cycles` | number | -1 | Re-eval limit (`-1`=unlimited, `0`=disabled, positive=exact limit) |

### Default `command_runners` prefixes

Python: `uv run`, `poetry run`, `pipx run`, `pdm run`, `hatch run`, `conda run`. Node: `npx`, `pnpx`, `bunx`, `pnpm dlx`, `pnpm exec`, `bun run`, `yarn dlx`, `yarn exec`, `npm exec`. Ruby: `bundle exec`. .NET: `dotnet tool run`.

If you need additional runners (e.g. a project-specific wrapper), provide the full list — the array is replaced, not merged.

## `verification_tools.<category>` Structure

```yaml
verification_tools:
  <category>:           # build | typecheck | test | lint
    enabled: <boolean>
    patterns:
      - tool_id: <stable-key>
        tool: <token-pattern-or-null>
        scope: <project|package|file>
    clearing_threshold: <number>
    clearing_patterns:
      - <glob>
```

### Per-category fields

| Field | Type | Description |
|-------|------|-------------|
| `enabled` | boolean | Toggle the category. Disabled categories never STAGE and never fire verify-completion |
| `patterns[]` | array | Tool patterns. A Bash command matching ANY listed pattern marks the category VERIFIED |
| `clearing_threshold` | number | Number of file edits (matching `clearing_patterns`) that re-STAGE the category after VERIFIED. Defaults: 3 for build/typecheck/test, 5 for lint |
| `clearing_patterns[]` | array of glob | Globs that count toward `clearing_threshold`. Edits to other files don't tick the counter |

### Pattern fields

| Field | Type | Description |
|-------|------|-------------|
| `tool_id` | string | Stable identifier for override / removal (e.g. `tsc-noEmit`, `pnpm-test`). Use this when overriding by ID |
| `tool` | string \| null | Token pattern matched against Bash commands. Supports `*` for wildcards (e.g. `pnpm --filter * build`). **`null` disables the pattern** without removing the entry |
| `scope` | string | Pure record/log label: `project`, `package`, or `file`. Validated and surfaced in match-state logs (`lastMatchedScope`, `matchedScope` at `track-verification-tools.ts:348,388`) but **not** consulted by the verification engine — there's no branching on `project` vs `package` vs `file` today. Set it to whatever describes the command honestly; the value affects logs, not coverage |

## Disabling, Overriding, and Adding Patterns

> ⚠️ **Array merge note (footgun):** `patterns` arrays are **replaced**, not merged. The cascade uses `deepMerge` (`packages/sidekick-core/src/config.ts:313`) which only deep-merges objects; arrays at any level are wholly replaced by the higher-priority layer. **A one-line `patterns: [...]` override in your `features.yaml` drops the entire bundled default list** for that category. Same applies to `clearing_patterns`, `command_runners`, and `source_code_patterns` — all arrays. The recipes below assume you want this replacement semantic explicitly.

### Disable a single tool by ID

There is no surgical "delete one entry" idiom. You have two practical paths:

1. **Disable the whole category** (preferred when the category isn't relevant to your project — see below).
2. **Copy + edit:** copy the full default `patterns` array from `assets/sidekick/defaults/features/reminders.defaults.yaml` into your `features.yaml` and either omit the entry or set its `tool: null`. Verbose but explicit.

```yaml
# .sidekick/features.yaml — example: disable docker-build, keep everything else
reminders:
  settings:
    verification_tools:
      build:
        patterns:
          - { tool_id: tsc, tool: tsc, scope: project }
          - { tool_id: esbuild, tool: esbuild, scope: file }
          # ... copy ALL other built-in entries here ...
          - { tool_id: docker-build, tool: null, scope: project }   # disabled
```

### Add project-specific tools (replacing the default set)

Same caveat: this replaces the whole `patterns` array. Include the defaults you want plus your additions.

```yaml
# .sidekick/features.yaml
reminders:
  settings:
    verification_tools:
      test:
        patterns:
          # ... copy bundled defaults you want to keep ...
          - { tool_id: vitest, tool: vitest, scope: project }
          - { tool_id: pnpm-test, tool: "pnpm test", scope: project }
          # ... plus your project-specific tool:
          - { tool_id: my-custom-test, tool: "scripts/run-integration-tests.sh", scope: project }
```

### Disable a whole category

```yaml
reminders:
  settings:
    verification_tools:
      lint:
        enabled: false
```

### Adjust clearing threshold

```yaml
reminders:
  settings:
    verification_tools:
      build:
        clearing_threshold: 1   # Re-stage after every source edit
      typecheck:
        clearing_threshold: 10  # Stay VERIFIED longer
```

## Default Tool Inventory

### `build`  (clearing_threshold: 3)

| tool_id | tool | scope |
|---------|------|-------|
| `tsc` | `tsc` | project |
| `esbuild` | `esbuild` | file |
| `pnpm-filter-build` | `pnpm --filter * build` | package |
| `pnpm-build` | `pnpm build` | project |
| `npm-build` | `npm run build` | project |
| `yarn-workspace-build` | `yarn workspace * build` | package |
| `yarn-build` | `yarn build` | project |
| `python-setup-build` | `python setup.py build` | project |
| `pip-install` | `pip install` | project |
| `poetry-build` | `poetry build` | project |
| `mvn-compile` | `mvn compile` | project |
| `mvn-package` | `mvn package` | project |
| `gradle-build` | `gradle build` | project |
| `gradlew-build` | `./gradlew build` | project |
| `go-build` | `go build` | project |
| `cargo-build` | `cargo build` | project |
| `make-build` | `make build` | project |
| `make-default` | `make` | project |
| `cmake-build` | `cmake --build` | project |
| `docker-build` | `docker build` | project |

Clearing patterns: `**/*.{ts,tsx,js,jsx,py,java,kt,go,rs,c,cpp,cs}`

### `typecheck`  (clearing_threshold: 3)

| tool_id | tool | scope |
|---------|------|-------|
| `tsc-noEmit` | `tsc --noEmit` | project |
| `pnpm-filter-typecheck` | `pnpm --filter * typecheck` | package |
| `pnpm-typecheck` | `pnpm typecheck` | project |
| `npm-typecheck` | `npm run typecheck` | project |
| `yarn-workspace-typecheck` | `yarn workspace * typecheck` | package |
| `yarn-typecheck` | `yarn typecheck` | project |
| `mypy` | `mypy` | project |
| `pyright` | `pyright` | project |
| `pytype` | `pytype` | project |
| `go-vet` | `go vet` | project |

Clearing patterns: `**/*.{ts,tsx,py,go}`

### `test`  (clearing_threshold: 3)

| tool_id | tool | scope |
|---------|------|-------|
| `vitest` | `vitest` | project |
| `jest` | `jest` | project |
| `pnpm-filter-test` | `pnpm --filter * test` | package |
| `pnpm-test` | `pnpm test` | project |
| `npm-test` | `npm test` | project |
| `yarn-workspace-test` | `yarn workspace * test` | package |
| `yarn-test` | `yarn test` | project |
| `pytest` | `pytest` | project |
| `python-pytest` | `python -m pytest` | project |
| `python-unittest` | `python -m unittest` | project |
| `mvn-test` | `mvn test` | project |
| `gradle-test` | `gradle test` | project |
| `gradlew-test` | `./gradlew test` | project |
| `go-test` | `go test` | project |
| `cargo-test` | `cargo test` | project |
| `dotnet-test` | `dotnet test` | project |
| `make-test` | `make test` | project |

Clearing patterns: `**/*.{ts,tsx,js,jsx,py,java,kt,go,rs}`, plus `**/*.test.*`, `**/*.spec.*`, `**/test_*`

### `lint`  (clearing_threshold: 5)

| tool_id | tool | scope |
|---------|------|-------|
| `eslint` | `eslint` | project |
| `pnpm-filter-lint` | `pnpm --filter * lint` | package |
| `pnpm-lint` | `pnpm lint` | project |
| `npm-lint` | `npm run lint` | project |
| `yarn-workspace-lint` | `yarn workspace * lint` | package |
| `yarn-lint` | `yarn lint` | project |
| `ruff` | `ruff` | project |
| `flake8` | `flake8` | project |
| `pylint` | `pylint` | project |
| `golangci-lint` | `golangci-lint` | project |
| `cargo-clippy` | `cargo clippy` | project |
| `ktlint` | `ktlint` | project |
| `dotnet-format` | `dotnet format` | project |

Clearing patterns: `**/*.{ts,tsx,js,jsx,py,java,kt,go,rs}`

## Completion Detection

When verify-completion is staged AND the assistant claims completion, the engine optionally classifies the claim before blocking. Tunable settings:

| Setting | Type | Default | Description |
|---------|------|---------|-------------|
| `completion_detection.enabled` | boolean | true | Smart classifier on. If `false`, verify-completion always blocks when staged |
| `completion_detection.confidence_threshold` | number | 0.7 | Minimum classifier confidence to treat output as a completion claim. Higher = blocks less often |
| `completion_detection.llm.profile` | string | `fast-lite` | LLM for classification |
| `completion_detection.llm.fallback_profile` | string | `cheap-fallback` | Fallback LLM |

## See Also

- [REMINDERS.md](REMINDERS.md) — full reminders feature reference (pause-and-reflect, verify-completion content, asset cascade)
- [FEATURES.md](FEATURES.md) — top-level reminders settings table
