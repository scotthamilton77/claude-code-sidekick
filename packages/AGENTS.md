# AGENTS.md — packages/

## Role

Node/TypeScript pnpm workspace for the Sidekick runtime: CLI, daemon, feature packages, monitoring UI, and npm distribution bundle.

## Constraints

- **Zero `node_modules` edits**: pnpm workspace—never edit lockfile manually
- **File limits**: aim for under 500 lines/file and 20 lines/method (a guideline; several large files exceed it)
- **Import order**: `@sidekick/types` → `@sidekick/core` → feature packages (prevents circular deps)
- **CommonJS output**: Packages use `"type": "commonjs"` (Claude Code hook compat); `sidekick-daemon` and `sidekick-dist` set no `type` (Node's CommonJS default); `sidekick-ui` is `"type": "module"` (Vite)
- **Dual verification**: Run `pnpm build && pnpm typecheck`—build excludes test files

## Cross-Package Patterns

| Pattern | Implementation |
|---------|---------------|
| Logging | Always via `pino` from `@sidekick/core` |
| Config | Never import `dotenv` directly—use `ConfigService` |
| Types | Shared interfaces live in `@sidekick/types` |
| Testing | Use mocks/factories from `@sidekick/testing-fixtures` |
| LLM calls | Always via `@sidekick/shared-providers` (never raw SDK) |

## New Package Checklist

1. Set `"type": "commonjs"` in `package.json` (`pnpm-workspace.yaml` already globs `packages/*`)
2. Use `tsc -b` (project references) for build
3. Export from `src/index.ts` with explicit type exports

## Package Dependency Graph

Runtime `dependencies` (A → B means A depends on B):

```
types                    (leaf)
shared-providers         → types
core                     → types, shared-providers
testing-fixtures         → types                (core as devDependency)
feature-session-summary  → types, core, shared-providers
feature-reminders        → types, core, feature-session-summary
feature-statusline       → types, core, feature-session-summary
daemon                   → types, core, shared-providers, feature-reminders, feature-session-summary
                           (orchestration, context metrics)
cli                      → types, core, feature-reminders, feature-session-summary, feature-statusline
                           (hook dispatcher; core's daemon client spawns daemon at runtime)
ui                       → types, core
sidekick-dist            no workspace deps; esbuild bundles cli + daemon dist → @scotthamilton77/sidekick on npm
```

## Feature Packages

| Package | Purpose |
|---------|---------|
| `feature-reminders` | Reminder staging/consumption, ReminderOrchestrator for cross-reminder coordination |
| `feature-session-summary` | LLM-based analysis, persona selection, snarky/resume message generation |
| `feature-statusline` | Token tracking, context bar, git branch, persona display |

## Commands

All from workspace root:

```bash
pnpm build          # Build all packages (project refs)
pnpm typecheck      # Type-check including test files
pnpm test           # Run all tests (excludes LLM provider tests)
pnpm lint           # ESLint all packages
```
