# Statusline Configuration Reference

**Default file:** `assets/sidekick/defaults/features/statusline.defaults.yaml`
**Override locations:** `~/.sidekick/features.yaml` or `.sidekick/features.yaml` under `statusline.settings`

The statusline is rendered every time Claude Code emits a status update. The `format` string is parsed token-by-token; each token is a placeholder name optionally followed by attributes that control its rendering.

## Settings

| Setting | Type | Default | Description |
|---------|------|---------|-------------|
| `format` | string | (see [default](#default-format)) | Format string with placeholders |
| `thresholds.tokens.warning` | number | 100000 | Yellow at this token count |
| `thresholds.tokens.critical` | number | 160000 | Red at this token count |
| `thresholds.cost.warning` | number | 0.5 | Yellow at this cost ($) |
| `thresholds.cost.critical` | number | 1.0 | Red at this cost ($) |
| `thresholds.logs.warning` | number | 5 | Yellow at this warning count |
| `thresholds.logs.critical` | number | 1 | Red at any error |
| `theme.useNerdFonts` | mixed | `safe` | Symbol mode (see [Symbol Modes](#symbol-modes)) |
| `theme.supportedMarkdown.bold` | boolean | true | Convert `**text**` to ANSI bold |
| `theme.supportedMarkdown.italic` | boolean | true | Convert `*text*` / `_text_` to ANSI italic |
| `theme.supportedMarkdown.code` | boolean | true | Convert `` `text` `` to ANSI dim |
| `theme.colors.<element>` | string | varies | ANSI color assignments (see [Colors](#colors)) |

## Format DSL

### Token grammar

```
{name}
{name,attr=value}
{name,attr1='value 1',attr2='value 2'}
```

- Token names are placeholders from the [Placeholder Catalog](#placeholder-catalog).
- Attribute values are wrapped in single quotes when they contain spaces, separators, or special characters. Use a backslash to escape a single quote: `\'`.
- Separators between tokens are literal characters in the format string. The two recognized "smart" separators are `|` and `\n` — empty tokens between these separators are automatically cleaned up so you don't get dangling pipes.

### Token attributes

| Attribute | Effect |
|-----------|--------|
| `prefix='...'` | Renders before the token value, but **only when the token value is non-empty**. Eliminates the "empty pipe" problem |
| `suffix='...'` | Renders after the token value, but **only when the token value is non-empty** |
| `maxLength=N` | Maximum visible character width; values longer than `N` are truncated |
| `truncateStyle='suffix' \| 'prefix' \| 'path'` | Truncation strategy when `maxLength` triggers (default: `suffix`) |
| `wrapAt=N` | Line width threshold for responsive wrapping. When the *cumulative* line length exceeds `N`, this token uses `wrapPrefix` / `wrapSuffix` instead of `prefix` / `suffix` |
| `wrapPrefix='...'` | Alternative prefix when `wrapAt` triggers (default: same as `prefix`) |
| `wrapSuffix='...'` | Alternative suffix when `wrapAt` triggers (default: same as `suffix`) |

### Truncation styles

| Style | Behavior | Example (`maxLength=10`) |
|-------|----------|--------------------------|
| `suffix` (default) | Right-truncate with trailing ellipsis | `claude-co…` |
| `prefix` | Left-truncate with leading ellipsis | `…-sidekick` |
| `path` | Path-aware: keep first and last segments | `project/…/src` |

### Empty-suppression rule

`prefix` and `suffix` are conditional — they only render when the token has a non-empty value. This is what makes the format `"{personaName,prefix='[',suffix='] | '}{model,prefix='[',suffix='] | '}..."` produce a clean statusline whether or not a persona is active.

### Wrap example

```
{title,wrapAt=120,prefix=' | ',wrapPrefix='\n'}
```

If the cumulative line is ≤120 columns wide when this token renders, the title appears inline after ` | `. If wider, the title moves to a new line.

## Placeholder Catalog

| Placeholder | Example output | Description |
|-------------|----------------|-------------|
| `{personaName}` | `phoebe` | Active persona name (empty if disabled or no persona) |
| `{model}` | `Opus` | Current model name |
| `{contextBar}` | `🪙 ▓▓▒\|░░░` | Visual context-usage graph |
| `{contextWindow}` | `200k` | Total context window size |
| `{tokenUsageActual}` | `45k` | Current tokens (no compaction buffer) |
| `{tokenUsageEffective}` | `90k` | Current tokens **+** compaction buffer |
| `{tokenPercentageActual}` | `22%` | Actual usage as % of context window |
| `{tokenPercentageEffective}` | `45%` | Effective usage as % of context window |
| `{logs}` | `⚠0 ✗0` | Warning / error counts |
| `{cost}` | `$0.15` | Session cost |
| `{duration}` | `12m` | Session duration |
| `{cwd}` | `~/src/proj` | Current working directory (home-shortened) |
| `{branch}` | `main` | Git branch name (raw, no decoration) |
| `{branchWT}` | `feat/auth [wt]` | Branch name **plus** `[wt]` indicator when in a worktree |
| `{projectDirShort}` | `claude-code-sidekick` | Project directory basename |
| `{projectDirFull}` | `~/src/projects/claude-code-sidekick` | Project directory full path (home-shortened) |
| `{worktreeName}` | `docs-config-gaps` | Worktree name (empty if not in a worktree) |
| `{title}` | `Debug LLM…` | Session title |
| `{summary}` | `Fixing…` | Session summary / intent |

### Compaction state

After Claude Code compacts the context, token-related placeholders (`{tokenUsageActual}`, `{tokenUsageEffective}`, `{tokenPercentageActual}`, `{tokenPercentageEffective}`, `{contextBar}`) display `⟳ compacted` or `⟳` until fresh data arrives from the next status update. This is intentional — it tells you the displayed number is stale.

### Worktree-aware placeholders

The `{branchWT}`, `{worktreeName}`, `{projectDirShort}`, `{projectDirFull}` placeholders are aware of git worktrees. Use `{branchWT}` instead of `{branch}` if you want a visible `[wt]` marker when working in a worktree. `{worktreeName}` is empty in the main tree, useful for conditional prefixes:

```yaml
format: "{worktreeName,prefix='⟫ ',suffix=' '}{model}…"
# Main tree:    "Opus…"
# Worktree:     "⟫ docs-config-gaps Opus…"
```

## Symbol Modes (`useNerdFonts`)

| Value | Behavior |
|-------|----------|
| `true` or `"full"` | All Unicode including emojis (🪙 📁 ⚠ ✗ ⎇) |
| `"safe"` (default) | BMP-only symbols that avoid VS Code terminal width issues (△ × ∗) |
| `false` or `"ascii"` | ASCII-only for maximum compatibility (`[#.|...]`, `W:`, `E:`, `*`) |

If you see rendering artifacts in the VS Code integrated terminal — characters appearing twice as wide as expected, or cursor positioning bugs — drop from `full` to `safe`.

## Colors

Available color names: `black`, `red`, `green`, `yellow`, `blue`, `magenta`, `cyan`, `white`, plus emphasis variants `brightRed`, `brightGreen`, `brightYellow`. Style modifiers: `dim`.

| `theme.colors.<element>` | Default | Notes |
|--------------------------|---------|-------|
| `model` | `blue` | |
| `tokens` | `green` | Overridden by token threshold colors when `warning` / `critical` thresholds trip |
| `title` | `cyan` | |
| `summary` | `magenta` | |
| `cwd` | `white` | |
| `duration` | `white` | |
| `persona` | `cyan` | |
| `branch` | (pattern-based) | Only set explicitly to override the pattern-based default — see below |
| `worktreeIndicator` | `dim` | Color for the `[wt]` suffix in `{branchWT}` |

### Pattern-based branch coloring

If `theme.colors.branch` is **not** set, branches are colored by name pattern:

| Branch pattern | Color |
|----------------|-------|
| `main`, `master` | `green` |
| `feature/*`, `feat/*` | `blue` |
| `hotfix/*` | `red` |
| anything else | `magenta` |

Set `theme.colors.branch` explicitly to disable pattern-based coloring and force a single color.

## Default format

```
{personaName,prefix='[',suffix='] | '}{model,prefix='[',suffix='] | '}{contextBar} {tokenPercentageActual} | {logs} | {projectDirShort,maxLength=40}: {cwd,maxLength=40,truncateStyle='path'}{branchWT,prefix=' | ',maxLength=40}{title,wrapAt=120,prefix=' | ',wrapPrefix='\n'}{summary,wrapAt=120,prefix=' | ',wrapPrefix='\n'}
```

## Example Configurations

### Minimal — just the percentage

```yaml
statusline:
  settings:
    format: "{tokenPercentageActual}"
```

### Bar with percent

```yaml
statusline:
  settings:
    format: "{contextBar} {tokenPercentageActual}"
```

### Verbose with cost and worktree

```yaml
statusline:
  settings:
    format: "{model,suffix=' | '}{contextBar} {tokenUsageActual}/{contextWindow} ({tokenPercentageEffective}) | {cost} | {branchWT,prefix=' | '}"
```

### Wrap title to a new line on long sessions

```yaml
statusline:
  settings:
    format: "{model} | {tokenPercentageActual}{title,wrapAt=80,prefix=' | ',wrapPrefix='\n'}"
```

## Statusline Setup Flags

The `setup` command exposes four flags (two boolean pairs) that control the statusline entry and session-summary generation in `settings.json`:

| Flag | Effect |
|------|--------|
| `--statusline` | Write Sidekick's statusline entry at the chosen scope (default: user) |
| `--no-statusline` | Remove Sidekick's statusline entry and disable session insights |
| `--session-summary` | Enable session-summary LLM generation |
| `--no-session-summary` | Disable session-summary LLM generation (reminders-only mode) |

Scope is controlled by `--statusline-scope=<user|project|local>`. When not specified the default scope is `user`.

### Scope Behavior and Precedence

The statusline entry lives in a Claude Code `settings.json` file. Three scopes are recognised:

| Scope | File | Precedence |
|-------|------|------------|
| `user` | `~/.claude/settings.json` | Lowest — applies across all projects |
| `project` | `.claude/settings.json` | Overrides user |
| `local` | `.claude/settings.local.json` | Highest — overrides project and user |

When multiple scopes have a Sidekick statusline entry the most-local one wins. `sidekick doctor` reports a cross-scope advisory when more than one scope is active.

### Detection Rules

`setup` and `doctor` classify the existing `statusLine` entry before touching it:

- **none** — no `statusLine` key present; safe to write
- **sidekick** — Sidekick's own entry; will be updated or removed as requested
- **dev-mode** — controlled by `pnpm sidekick dev-mode`; setup skips it automatically
- **foreign** — belongs to another tool; setup will NOT overwrite it

### Bring-Your-Own Statusline Recipe

If you already use a custom statusline from another tool and want Sidekick's reminders and persona injections without the Sidekick statusline, disable it at setup time:

```bash
# Non-interactive: disable statusline + session insights at user scope
npx @scotthamilton77/sidekick setup --no-statusline --statusline-scope=user

# Or disable just session-summary generation (keeps statusline if you already have it)
npx @scotthamilton77/sidekick setup --no-session-summary --statusline-scope=user
```

Alternatively, use the `config` CLI directly (no `setup` required):

```bash
# Disable session insights at user scope
npx @scotthamilton77/sidekick config set features.session-summary.enabled false --scope=user

# Disable the statusline feature flag (does not remove settings.json entry)
npx @scotthamilton77/sidekick config set features.statusline.enabled false --scope=user
```

When `features.session-summary.enabled` is `false`, Sidekick skips all LLM generation (title analysis, snarky comments, resume messages) but still injects reminders and persona voice into the system prompt. Persona selection is independent and unaffected.

## See Also

- [FEATURES.md](FEATURES.md) — Statusline overview and cross-references
- `npx @scotthamilton77/sidekick config get features.statusline.settings.format` — read the cascade-resolved format string
