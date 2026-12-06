# AGENTS.md

TypeScript developer for Claude Code hooks system (Sidekick).

<branch_policy>
<!-- PRESERVE: branch protection policy — DO NOT bypass -->

**`main` is protected. NEVER commit directly to `main`.**

All work MUST follow this workflow:
1. Create a feature branch from `main` (`feat/`, `fix/`, `docs/`, `chore/`, `refactor/`, `test/` prefix)
2. Make commits on the feature branch
3. Push the feature branch and open a PR to `main`
4. Merge via PR only

**No exceptions.** If you find yourself on `main` with uncommitted changes, create a branch first.

**Worktree requirement**: All work that modifies files MUST be performed in an isolated git worktree (`isolation: "worktree"` on the Agent tool). This keeps the main working tree clean and prevents conflicts between concurrent agents or with the user's workspace. Read-only operations (research, exploration, code review) do not require a worktree.

**After a worktree agent completes**: Push the feature branch and open a PR. NEVER `git merge` a worktree branch directly into `main` — not even fast-forward. Wait for the user to review and merge the PR.
</branch_policy>

<constraints>
<!-- PRESERVE: project-specific constraints -->

- **No backward compat**: pre-1.0, breaking changes allowed; no compatibility shims
- **Dual-scope**: Must work identically in `.claude/` and `~/.claude/`
- **LLM tests**: Provider tests excluded from default runs (expensive API calls)
- **Cleanup**: Remove any temp files/scripts created during iteration
- **Mock isolation**: `vi.fn()` in `vi.mock()` factories needs explicit `.mockClear()` in `beforeEach` — `vi.restoreAllMocks()` won't clear them
</constraints>

<directives>

- **Architecture questions**: Cite `docs/ARCHITECTURE.md` or `docs/design/FOO.md`—don't guess
- **Verification**: Run `pnpm build && pnpm typecheck && pnpm lint` before completion
</directives>

<structure>

```
packages/                  # See packages/AGENTS.md for monorepo details
assets/sidekick/defaults/  # YAML config defaults
assets/sidekick/personas/  # Character personality profiles (47 personas + `disabled` pseudo-persona)
assets/sidekick/prompts/   # LLM prompt templates with persona interpolation
scripts/dev-sidekick/      # Development hook scripts (for dev-mode)
scripts/dev-mode.sh        # Wrapper for pnpm sidekick dev-mode
```
</structure>

<sidekick_invocation>
Sidekick's CLI *must* be invoked unsandboxed.

To invoke sidekick's CLI: `pnpm sidekick <command> [args]`
**NEVER use `npx`** — it pulls the published package instead of local code.

**Commands:** (add --json or --format=json for structured output, --format=table for ASCII tables)
- `persona list` - list the available persona ids
- `persona set {persona-id} --session-id={session-id}` - change that session's selected persona
- `persona clear --session-id={session-id}` - clear that session's selected persona
- `persona test {persona-id} --session-id={session-id} [--type=snarky|resume]` - test the "voice" of that session's selected persona
- `persona caveman <off|lite|full|ultra> --session-id={session-id}` - set caveman mode for this session
- `sessions` - list all tracked sessions (table format unless --format=json specified)
- `daemon start|stop|status|kill|kill-all|kill-zombies` - manage the background daemon
- `dev-mode enable|disable|status|clean|clean-all|clean-all-projects` - manage development hooks
- `ui` - launch the web monitoring UI
- `doctor [--fix] [--only=<checks>]` - check Sidekick health and repair what is safely fixable
- `setup` (alias `install`) - run the setup wizard; scripting flags run it non-interactively
- `uninstall [--scope=user|project] [--dry-run]` - remove sidekick from user and/or project scope
- `config get|set|unset|list` - read and write config values (`--scope=user|project|local`)
- `project hide|unhide|list|status [path]` - disable or re-enable Sidekick in a project
- `paths [--field=<key>]` - show resolved Sidekick paths for this project
- `statusline` - render the status line (invoked by Claude Code)
- `hook <hook-name>` - execute a Claude Code hook (invoked by Claude Code)
</sidekick_invocation>

<sandbox_testing>

IPC tests fail in Claude Code sandbox (Unix socket `EPERM`).

```bash
# Run @sidekick/core excluding IPC tests:
pnpm --filter @sidekick/core test -- --exclude '**/{ipc,ipc-service,daemon-client}.test.ts'

# Full tests (user must run outside sandbox):
INTEGRATION_TESTS=1 pnpm test
```

**Dev-mode**: `pnpm sidekick dev-mode enable` or `scripts/dev-mode.sh enable` (requires `pnpm build`)
</sandbox_testing>

<debugging>

- **Logs are file-only** (not stdout) and are NOT in the repo. Ask the CLI for the directory instead of
  string-mangling `pwd` or `--show-toplevel`:
  ```bash
  # CLI is sidekick.<n>.log, daemon is sidekickd.<n>.log — same directory, different glob.
  tail -f "$(ls -t "$(pnpm --silent sidekick paths --field=effectiveLogsDir)"/sidekick.*.log | head -1)"
  ```
  `--field=effectiveLogsDir` is the supported entry point: it resolves straight to the logs directory
  that actually holds rotated logs, so nothing here appends `/logs` to a root or reasons about which
  root is live. That matters because **a linked worktree gets its own state root, and any hook firing
  once creates an empty `logs/` inside it** — so existence proves nothing, and every consumer that has
  hand-rolled this resolution has got it wrong. `pnpm --silent` is required: pnpm's banner goes to
  **stdout** and would corrupt the captured value. To inspect a *different* project than the current
  one, add `--project-dir=/abs/path`. Run `pnpm --silent sidekick paths` bare for all resolved paths
  and a key guide.
  Logs rotate (2MB, 2 files kept) and rotation renames the target, so a long-running `tail` silently
  freezes after a roll — re-run the command to pick up the new file. Don't expect console output
- **pnpm timeouts**: pnpm commands can time out — account for this in test and debug workflows
- **Scope**: `<project>/.sidekick/` holds committable **config only** (`core.yaml`, `llm.yaml`, `assets/`, `*.local.yaml`). ALL per-project **runtime state** — `sessions/`, `state/`, `logs/`, `sidekickd.pid`/`.token`/`.lock`, `setup-status.json` — lives in `~/.sidekick/projects/<encoded-id>/`, where `<encoded-id>` is the absolute project root with `/` replaced by `-`. Search the project dir for config, the state dir for logs/sessions. (The IPC socket is neither: it is `sidekick-<hash>.sock` in `$XDG_RUNTIME_DIR` or the OS temp dir.)
</debugging>

<plugin_testing>
<!-- PRESERVE: plugin testing workflow (outside dev-mode) -->

**Dev-mode vs Plugin Testing**:
- **Dev-mode** (`pnpm sidekick dev-mode enable`): Tests local builds in THIS project only
- **Plugin testing**: Tests the published npm package in OTHER projects

**To test in another project**, you MUST:
1. **Publish to npm first**: `cd packages/sidekick-dist && npm publish --access public --tag latest`
2. **Start Claude Code with plugin-dir**: `claude --plugin-dir=/path/to/claude-code-sidekick/packages/sidekick-plugin`

The plugin's `hooks.json` uses `npx @scotthamilton77/sidekick` which fetches from npm, NOT the local build.

**Version bump before publish**:
```bash
# Check current npm versions
npm view @scotthamilton77/sidekick versions

# Edit packages/sidekick-dist/package.json to increment version
# Then publish
cd packages/sidekick-dist
npm publish --access public --tag latest
```

See docs/DEVELOPER-GUIDE.md "Distribution and Publishing" section for full instructions.
</plugin_testing>

<typescript_tooling>
<!-- PRESERVE: post-training-cutoff knowledge -->

**Versions**: eslint ^10.3.0, typescript-eslint ^8.59.1, typescript ^5.9.3

**ESLint Flat Config** (Claude trained on legacy `.eslintrc.*`):
- Config: `eslint.config.js` with `export default tseslint.config(...)`
- `extends` → `...tseslint.configs.recommended`
- `plugins` → object: `plugins: { '@typescript-eslint': tseslint }`
- `parser` → `languageOptions: { parser }`
- `parserOptions.project` → `languageOptions.parserOptions.projectService: true`
- `ignorePatterns` → `ignores: []` in dedicated config object
- `overrides` → separate config objects with `files: []` property
- Root `package.json` requires `"type": "module"` for ESM config

**v7 → v8 Breaking Changes**:

| v7 | v8 |
|----|----------------|
| `ban-types` | `no-restricted-types`, `no-empty-object-type`, `no-unsafe-function-type`, `no-wrapper-object-types` |
| `no-throw-literal` | `only-throw-error` |
| `no-var-requires` | `no-require-imports` |
| `no-useless-template-literals` | `no-unnecessary-template-expression` |
| `prefer-ts-expect-error` | `ban-ts-comment` |
| `EXPERIMENTAL_useProjectService` | `projectService` |
| `automaticSingleRunInference` | `disallowAutomaticSingleRunInference` (opt-out) |
| `node.typeParameter.constraint/name` | `node.constraint` / `node.key` |
| `node.members` | `node.body.members` (enum AST) |
| Min TS >=4.7.4, ESLint ^8.56.0 | >=4.8.4, ^8.57.0 |

**New Rules (post-Jan 2025)**: `no-misused-spread` (v8.20), `no-unnecessary-type-conversion` (v8.32), `no-unused-private-class-members` (v8.47)

**Behavior Changes**: `prefer-nullish-coalescing` ignores conditional tests; dot-directories matched by default in `parserOptions.project` globs
</typescript_tooling>

<vitest_upgrade>
<!-- PRESERVE: vitest 4.x upgrade context and migration notes -->

**Versions**: vitest ^4.1.5, vite ^7.3.2 (`packages/sidekick-ui`, plus a root `pnpm.overrides` pin `vite@^7.0.0` → `^7.3.2`), esbuild ^0.27.7 (`packages/sidekick-dist`)

**Why vitest 4.x**: Security vulnerability GHSA-67mh-4wv8-2f99 in esbuild <0.27.3 (bundled with vite 5.x). vitest 2.x depends on vite 5.x, so the patched esbuild requires:
- vite 6+ (bundles patched esbuild)
- vitest 4.x (works with vite 6+)

**Vitest 2.x → 4.x Breaking Changes**:

1. **Constructor mocking**: `vi.fn()` and `vi.spyOn()` now return `Mock<Procedure | Constructable>` instead of simple function type
   - Arrow functions **cannot** be used as constructor mocks
   - Use `function` keyword or `class` keyword for constructors

   ```typescript
   // ❌ BROKEN in vitest 4.x
   vi.mock('openai', () => ({
     default: vi.fn().mockImplementation(() => ({ /* mock */ }))  // Arrow function!
   }))

   // ✅ WORKS in vitest 4.x
   vi.mock('openai', () => ({
     default: vi.fn().mockImplementation(function() {  // function keyword
       return { /* mock */ }
     })
   }))
   ```

2. **Mock type compatibility**: `vi.fn()` results must be cast when assigned to typed interfaces
   ```typescript
   // ❌ Type error in vitest 4.x
   const mockLogger: Logger = {
     trace: vi.fn(),
     debug: vi.fn(),
     // ... Mock<Procedure | Constructable> not assignable to (msg: string) => void
   }

   // ✅ Cast to bypass type checking
   const mockLogger: Logger = {
     trace: vi.fn() as any,
     debug: vi.fn() as any,
     // ... or use a helper function that returns 'any'
   }
   ```

**Do NOT use `@ts-nocheck` in test files**. Instead:
- Use `function` keyword (not arrow functions) for constructor mocks
- Cast `vi.fn()` results with `as any` when needed for type compatibility
- Use `Logger` from `@sidekick/types` as return type for `createFakeLogger()` helpers
</vitest_upgrade>

<lessons_learned>

- **Monorepo dep upgrades**: When changing a dependency version in root `package.json`, update ALL workspace `package.json` files referencing the same dep. Run `pnpm install` and verify `pnpm-lock.yaml` reflects one version.
- **Beads workflow**: Always `bd update <id> --status=in_progress` BEFORE starting work on an issue. Do not begin implementation while the bead is still `open`.
- **Stale artifacts after cross-package/merge changes**: The editor's TS server and the compiled `dist/` are caches that can lag `src`. Symptoms: (a) editor shows phantom "Cannot find module" / "is of type unknown" errors that `pnpm typecheck` does not — trust `tsc`, restart the TS server to clear; (b) runtime bootstrap fails (e.g. `Unrecognized key` from a `.strict()` schema) because `dist/` is gitignored and was never rebuilt on this branch/tree. **Rule**: after any cross-package type change or merge that touches `src` or `assets/`, run `pnpm install && pnpm build` before trusting the editor or running the CLI/daemon, then restart the daemon so it loads fresh code. `pnpm install` is required (not just `pnpm build`) whenever a `package.json` dependency was added or changed — new inter-package deps are only workspace-symlinked inside the worktree where they were developed; the main tree lacks the symlink until `pnpm install` runs there. A missing symlink causes the local daemon to crash silently and fall back to the npm-published bundle, which may not have recently-merged features.
- **`import.meta` in tests breaks `pnpm typecheck` (TS1343)**: `pnpm typecheck` runs `tsc -p tsconfig.lint.json`, whose `include` (`packages/*/src/**/*.ts`) sweeps in `__tests__/*.test.ts`, and whose inherited `module` is `CommonJS` (`tsconfig.base.json`). So `import.meta.url` in a test file passes the per-package build (`tsc -b` excludes test files) but fails `pnpm typecheck` with TS1343. **Rule**: use `__dirname` in test files, never `import.meta`.
- **pnpm `overrides` masks lockfile-vs-manifest "drift"**: Before treating a `pnpm-lock.yaml` specifier that differs from a package's `package.json` range as a bug (e.g. a reviewer flags lockfile `postcss@^8.5.10` vs manifest `^8.5.13`), check root `package.json` `pnpm.overrides`. An entry like `"postcss@^8.0.0": "^8.5.10"` intentionally pins the resolved specifier, so the lockfile is correct and the manifest range is the misleading side. **Arbiter**: `pnpm install --frozen-lockfile` — if it passes, the lockfile is right; don't "fix" it.
</lessons_learned>

<!-- BEGIN BEADS INTEGRATION v:1 profile:minimal hash:ca08a54f -->
## Beads Issue Tracker

This project uses **bd (beads)** for issue tracking. Run `bd prime` to see full workflow context and commands.

### Quick Reference

```bash
bd ready              # Find available work
bd show <id>          # View issue details
bd update <id> --claim  # Claim work
bd close <id>         # Complete work
```

### Rules

- Use `bd` for ALL task tracking — do NOT use TodoWrite, TaskCreate, or markdown TODO lists
- Run `bd prime` for detailed command reference and session close protocol
- Use `bd remember` for persistent knowledge — do NOT use MEMORY.md files

## Session Completion

**When ending a work session**, you MUST complete ALL steps below. Work is NOT complete until `git push` succeeds.

**MANDATORY WORKFLOW:**

1. **File issues for remaining work** - Create issues for anything that needs follow-up
2. **Run quality gates** (if code changed) - Tests, linters, builds
3. **Update issue status** - Close finished work, update in-progress items
4. **PUSH TO REMOTE** - This is MANDATORY:
   ```bash
   git pull --rebase
   bd dolt push
   git push
   git status  # MUST show "up to date with origin"
   ```
5. **Clean up** - Clear stashes, prune remote branches
6. **Verify** - All changes committed AND pushed
7. **Hand off** - Provide context for next session

**CRITICAL RULES:**
- Work is NOT complete until `git push` succeeds
- NEVER stop before pushing - that leaves work stranded locally
- NEVER say "ready to push when you are" - YOU must push
- If push fails, resolve and retry until it succeeds
<!-- END BEADS INTEGRATION -->
