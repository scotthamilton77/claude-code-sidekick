# Sidekick User Guide

Sidekick is a Claude Code hooks companion that adds session summaries, reminders, a statusline, personas, and a monitoring UI to your Claude Code sessions. It runs as a background daemon, processing hook events asynchronously without blocking your conversation.

---

## Table of Contents

- [Installation](#installation)
- [Setup Wizard](#setup-wizard)
- [Configuration](#configuration)
- [CLI Commands](#cli-commands)
- [Features](#features)
- [Hiding Sidekick in a Project](#hiding-sidekick-in-a-project)
- [Personas](#personas)
- [Troubleshooting](#troubleshooting)

---

## Installation

### Prerequisites

| Tool | Version | Install (macOS) |
|------|---------|-----------------|
| [Claude Code CLI](https://docs.claude.com/en/docs/claude-code) | Latest | [Install guide](https://docs.claude.com/en/docs/claude-code) |
| [Node.js](https://nodejs.org/) | >=20.x | [nodejs.org](https://nodejs.org/) |

Sidekick also requires an **OpenRouter API key** for LLM-powered features (session titles, topic classification, completion detection, and persona messages). Get one at [openrouter.ai](https://openrouter.ai/).

### Run the Setup Wizard

The setup wizard handles everything -- plugin installation, statusline, gitignore, personas, and API keys:

```bash
npx -y @scotthamilton77/sidekick setup
```

The wizard walks through seven steps:

1. **Plugin installation** -- installs the marketplace and plugin (offers scope selection: user, project, or local).
2. **Statusline** -- configures the Claude Code status bar (user or project scope).
3. **Git configuration** -- writes a managed `.sidekick/.gitignore` that ignores secrets, machine-local overrides, and itself (`.env`, `.env.local`, `*.local.yaml`, `assets.local/`, `/.gitignore`). The rest of `.sidekick/` is committable config; runtime state lives outside the repo, so it needs no ignore rules.
4. **API key configuration** -- configures your OpenRouter API key for all LLM features.
5. **Persona features** -- enable/disable AI personas (Marvin, Skippy, etc.).
6. **Auto-configuration** -- whether Sidekick should auto-configure when you enter a new project.
7. **Shell alias** -- optionally adds a `sidekick` shell alias to your `.zshrc` or `.bashrc` so you can type `sidekick` instead of `npx @scotthamilton77/sidekick`.

After setup completes, you should see the Sidekick statusline and persona greeting in your Claude Code session.

### What If Setup Is Incomplete?

Sidekick detects incomplete or unhealthy configurations and notifies you automatically:

- **Statusline warning** -- shows a setup message instead of the normal status bar.
- **Session messages** -- at session start and after submitting prompts, Sidekick tells Claude Code that setup is incomplete and suggests running setup.
- **In-session fix** -- use the `/sidekick-setup` skill inside Claude Code to diagnose and resolve issues without leaving your session.

You can also run the doctor command from the terminal:

```bash
npx -y @scotthamilton77/sidekick doctor
```

For contributing to the Sidekick codebase, see the [Developer Guide](DEVELOPER-GUIDE.md).

---

## Setup Wizard

The setup wizard configures plugin installation, statusline, gitignore, personas, and API keys.

### Interactive Mode

```bash
npx -y @scotthamilton77/sidekick setup
```

The wizard walks through seven steps:

1. **Plugin Installation** -- verifies the marketplace and plugin are installed; offers to install if missing.
2. **Statusline Configuration** -- user-level (`~/.claude/settings.json`, works everywhere) or project-level (`.claude/settings.local.json`, this project only).
3. **Git Configuration** -- writes a managed `.sidekick/.gitignore` containing exactly `.env`, `.env.local`, `*.local.yaml`, `assets.local/`, and `/.gitignore` (it ignores itself). Everything else in `.sidekick/` is committable configuration and is meant to be shared with your team. If a pre-split `# >>> sidekick` section is still present in the project root `.gitignore`, it is detected as legacy and removed.
4. **API Key Configuration** -- configures your OpenRouter API key for all LLM features (session titles, topic classification, completion detection, and persona messages).
5. **Persona Features** -- enable/disable AI personas (Marvin, Skippy, etc.).
6. **Auto-Configuration** -- whether Sidekick should auto-configure when you enter a new project. Only available when the plugin is installed at user scope, since auto-configure relies on hooks firing globally.
7. **Shell Alias** -- optionally adds a `sidekick` shell alias to your `.zshrc` or `.bashrc` so you can type `sidekick` instead of `npx @scotthamilton77/sidekick`. Supported on zsh and bash only.

`install` is an alias for `setup` -- both run the same wizard.

### Non-Interactive Mode

For scripting or CI, pass flags directly:

```bash
npx -y @scotthamilton77/sidekick setup --statusline-scope=user --gitignore --personas
npx -y @scotthamilton77/sidekick setup --force   # Apply all defaults non-interactively
```

Available scripting flags:

| Flag | Description |
|------|-------------|
| `--marketplace-scope=user\|project\|local` | Install marketplace at scope |
| `--plugin-scope=user\|project\|local` | Install plugin at scope |
| `--statusline-scope=user\|project\|local` | Configure statusline scope |
| `--no-statusline` | Remove Sidekick's statusline and disable session insights (scope from `--statusline-scope`, default user) |
| `--session-summary` / `--no-session-summary` | Enable or disable session insights (LLM titles, snarky and resume messages) |
| `--gitignore` / `--no-gitignore` | Update or skip .gitignore |
| `--personas` / `--no-personas` | Enable or disable personas |
| `--api-key-scope=user\|project` | Save API key from `OPENROUTER_API_KEY` env var |
| `--auto-config=auto\|manual` | Auto-configure preference (requires `--plugin-scope=user`) |
| `--alias` / `--no-alias` | Add or remove `sidekick` shell alias (zsh/bash) |
| `--user-profile-name=<name>` | Set your name in the user profile (`~/.sidekick/user.yaml`) |
| `--user-profile-role=<role>` | Set your role in the user profile |
| `--user-profile-interests=<list>` | Set your interests in the user profile (comma-separated) |
| `--write-status` | Detect the current state and write status files only (no config changes) |
| `--check` | Check configuration status (equivalent to `sidekick doctor`) |
| `--force` | Apply all defaults without prompting |

---

## Configuration

### Cascade System

Configuration loads from multiple layers. Later layers override earlier ones:

1. **External YAML Defaults** -- `assets/sidekick/defaults/*.yaml` (shipped with Sidekick)
2. **Internal Defaults** -- Zod schema defaults (hardcoded fallbacks)
3. **Environment Variables** -- `SIDEKICK_*` prefixed vars + `.env` files
4. **User Domain YAML** -- `~/.sidekick/*.yaml`
5. **Project Domain YAML** -- `.sidekick/*.yaml`
6. **Project-Local Overrides** -- `.sidekick/*.local.yaml` (untracked)

### Configuration Domains

Each domain is a separate YAML file:

| Domain | File | What It Controls |
|--------|------|------------------|
| Core | `core.yaml` | Logging, paths, daemon, IPC settings |
| LLM | `llm.yaml` | LLM provider, model profiles, routing |
| Transcript | `transcript.yaml` | Transcript watch debounce, metrics persistence |
| Features | `features.yaml` | Feature flags and per-feature settings |

Place overrides in `~/.sidekick/` (user-level) or `.sidekick/` (project-level).

### Core Configuration (`core.yaml`)

```yaml
logging:
  level: info              # trace, debug, info, warn, error, fatal
  format: json             # json (structured) or pretty (human-readable)
  consoleEnabled: false    # Also log to console (in addition to file)
  # Per-component overrides:
  # components:
  #   reminders: debug
  #   statusline: trace

paths:
  state: .sidekick         # DEAD KEY -- has no effect, see note below

daemon:
  idleTimeoutMs: 300000    # Idle shutdown: 5 minutes
  shutdownTimeoutMs: 30000 # Graceful shutdown timeout: 30 seconds

ipc:
  connectTimeoutMs: 5000
  requestTimeoutMs: 30000
  maxRetries: 3
  retryDelayMs: 100
```

> **`paths.state` is inert.** It is still required by the schema and still shipped as a default, but no
> code reads it. The runtime-state location is derived, not configured: it is always
> `~/.sidekick/projects/<encoded-id>/` for project scope and `~/.sidekick/` for user scope. Setting it
> (or `SIDEKICK_STATE_PATH`) changes nothing. Tracked as a defect; do not rely on it.

### LLM Configuration (`llm.yaml`)

Sidekick uses named LLM profiles that features reference. The default profile is `fast-lite`.

```yaml
defaultProfile: fast-lite

profiles:
  fast-lite:
    provider: openrouter
    model: google/gemini-2.5-flash-lite
    temperature: 0
    maxTokens: 1000
    timeout: 15
    timeoutMaxRetries: 2

  creative:
    provider: openrouter
    model: google/gemini-2.5-flash-lite
    temperature: 1.2
    maxTokens: 100
    timeout: 10
    timeoutMaxRetries: 2

  creative-long:
    provider: openrouter
    model: qwen/qwen3-235b-a22b-2507
    temperature: 1.2
    maxTokens: 500
    timeout: 20
    timeoutMaxRetries: 2

defaultFallbackProfileId: cheap-fallback

fallbackProfiles:
  cheap-fallback:
    provider: openrouter
    model: mistralai/mistral-small-2603
    temperature: 0
    maxTokens: 1000
    timeout: 30
    timeoutMaxRetries: 3
```

To change the default LLM or add your own profile, create `~/.sidekick/llm.yaml`:

```yaml
defaultProfile: my-custom
profiles:
  my-custom:
    provider: openrouter
    model: openai/gpt-5-nano
    temperature: 0.3
    maxTokens: 1000
    timeout: 15
```

**Provider routing** -- control which backend providers OpenRouter uses:

```yaml
profiles:
  routed-example:
    provider: openrouter
    model: openai/gpt-oss-20b
    providerAllowlist:       # Only use these (maps to provider.only)
      - deepinfra/fp4
      - groq
    providerBlocklist:       # Never use these (maps to provider.ignore)
      - azure
```

### API Key Storage

API keys can be stored in four locations (checked in this order):

1. **Project-local** -- `.sidekick/.env.local` (`OPENROUTER_API_KEY=sk-or-v1-...`, untracked)
2. **Project** -- `.sidekick/.env` (`OPENROUTER_API_KEY=sk-or-v1-...`)
3. **User** -- `~/.sidekick/.env` (`OPENROUTER_API_KEY=sk-or-v1-...`)
4. **Environment** -- `OPENROUTER_API_KEY` shell variable

The setup wizard handles API key configuration. You can also set it manually:

```bash
# User-level (recommended)
mkdir -p ~/.sidekick
echo "OPENROUTER_API_KEY=sk-or-v1-your-key-here" >> ~/.sidekick/.env
```

### Feature Configuration (`features.yaml`)

Each feature has an `enabled` flag and a `settings` block. Override in `~/.sidekick/features.yaml` or `.sidekick/features.yaml`:

#### Statusline

An example override. The shipped default `format` is longer (it adds `{hidden}`, `{devMode}`, `{effort}`,
`{cost}`, rate limits, and project/worktree tokens); see
[`statusline.defaults.yaml`](../assets/sidekick/defaults/features/statusline.defaults.yaml) for it and
for every theme and threshold key.

```yaml
statusline:
  enabled: true
  settings:
    format: "{personaName,prefix='[',suffix='] | '}{model,prefix='[',suffix='] | '}{contextBar} {tokenPercentageActual} | {logs} | {cwd}{branch}\n{title} | {summary}"
    thresholds:
      tokens:
        warning: 100000
        critical: 160000
      cost:
        warning: 0.5
        critical: 1.0
    theme:
      useNerdFonts: full    # "full" (default), "safe" (BMP-only), or "ascii"
      colors:
        model: blue
        tokens: green
        title: cyan
        summary: magenta
```

Available statusline placeholders:

| Placeholder | Description | Example |
|-------------|-------------|---------|
| `{model}` | Current model name | `Opus` |
| `{effort}` | Model reasoning effort level; empty when unsupported | `high` |
| `{contextBar}` | Visual context usage graph | `[##.\|...]` |
| `{contextWindow}` | Total context window | `200k` |
| `{tokenUsageActual}` | Current token count | `45k` |
| `{tokenPercentageActual}` | Usage as % of context | `22%` |
| `{tokenUsageEffective}` | Tokens + compaction buffer | `90k` |
| `{tokenPercentageEffective}` | Effective usage % | `45%` |
| `{logs}` | Warning/error counts | `W:0 E:0` |
| `{cost}` | Session cost | `$0.15` |
| `{duration}` | Session duration | `12m` |
| `{cwd}` | Working directory | |
| `{branch}` | Git branch | `main` |
| `{branchWT}` | Git branch plus a `[wt]` marker inside a worktree | `feat/auth [wt]` |
| `{projectDirShort}` | Project directory basename | `my-app` |
| `{projectDirFull}` | Project directory full path (home-shortened) | `~/src/my-app` |
| `{worktreeName}` | Worktree name; empty outside a worktree | |
| `{title}` | Session title | |
| `{summary}` | Session intent summary | |
| `{personaName}` | Active persona name | `Marvin` |
| `{devMode}` | Dev-build indicator label; empty when running the published package | `🛠 dev` |
| `{hidden}` | Reads `hidden` when Sidekick is hidden in this project | `hidden` |
| `{rateLimitFiveHourPercentage}` | 5-hour rate-limit usage; empty below the show threshold (Pro/Max only) | `62%` |
| `{rateLimitFiveHourResetsAt}` | 5-hour window reset time, local timezone | `09 Aug 1:30p` |
| `{rateLimitWeekPercentage}` | 7-day rate-limit usage; empty below the show threshold (Pro/Max only) | `82%` |
| `{rateLimitWeekResetsAt}` | 7-day window reset time, local timezone | `12 Aug 9:00a` |

Conditional prefix/suffix: `{token,prefix='[',suffix='] '}` renders prefix and suffix only when the token value is non-empty.

#### Reminders

```yaml
reminders:
  enabled: true
  settings:
    pause_and_reflect_threshold: 60    # Tool calls before checkpoint
    max_verification_cycles: -1        # -1 = unlimited, 0 = disabled
    source_code_patterns:              # Globs that trigger verify-completion
      - "**/*.ts"
      - "**/*.py"
      - "!**/assets/**/*.yaml"         # "!" excludes; exclusions always win
      # ... (see defaults for full list)
    verification_tools:                # Categories: build, typecheck, test, lint
      lint:
        enabled: false                 # Stop tracking a step the project doesn't have
    completion_detection:
      enabled: true
      confidence_threshold: 0.7
      llm:
        profile: fast-lite
        fallback_profile: cheap-fallback
```

#### Session Summary

```yaml
session-summary:
  enabled: true
  settings:
    excerptLines: 80
    includeToolMessages: true
    includeToolOutputs: false
    includeAssistantThinking: false
    keepHistory: false                 # Keep summary history across compactions
    maxTitleWords: 8
    maxIntentWords: 15
    snarkyMessages: true
    resumeMessages: false              # Generate "welcome back" messages
    gateMessagesOnStatusline: true     # Skip snarky/resume LLM calls when no Sidekick statusline renders them
    maxSnarkyWords: 20
    maxResumeWords: 20
    countdown:
      lowConfidence: 5
      mediumConfidence: 10
      highConfidence: 10000
    bookmark:
      confidenceThreshold: 0.8         # Minimum confidence to create a progress bookmark
      resetThreshold: 0.7              # Confidence below which the bookmark resets
    personas:
      pinnedPersona: ""                # Persona ID for every new session; empty = random
      allowList: ""                    # Empty = all personas available
      blockList: "disabled"            # Never picked at random (can still be set manually)
      resumeFreshnessHours: 4
      injectPersonaIntoClaude: true    # Inject the persona voice into Claude's system prompt
      defaultLlmProfile: ""            # LLM profile for persona outputs; empty = feature's own profile
      llmProfiles: {}                  # Per-persona LLM profile overrides: personaId -> profileId
      weights: {}                      # Per-persona selection weights (see below)
      persistThroughClear: true        # Keep the persona across /clear
      cavemanMode: "off"               # off | lite | full | ultra
      injectPersonaIntoNonInteractiveSessions: false  # Persona voice in `claude -p` sessions
      injectCavemanIntoNonInteractiveSessions: false  # Caveman directive in `claude -p` sessions
    llm:
      sessionSummary:
        profile: fast-lite
        fallbackProfile: cheap-fallback
      snarkyComment:
        profile: creative
        fallbackProfile: cheap-fallback
      resumeMessage:
        profile: creative-long
        fallbackProfile: cheap-fallback
```

### Customizing Reminders

Reminders are YAML templates resolved through the asset cascade, so project overrides go in
`.sidekick/assets/reminders/` (committable) or `.sidekick/assets.local/reminders/` (untracked):

```bash
mkdir -p .sidekick/assets/reminders
cp assets/sidekick/reminders/pause-and-reflect.yaml .sidekick/assets/reminders/
# Edit .sidekick/assets/reminders/pause-and-reflect.yaml
```

Available reminders:

| Reminder | When It Fires | Blocking? |
|----------|---------------|-----------|
| `user-prompt-submit.yaml` | Every user prompt | No |
| `pause-and-reflect.yaml` | Tool usage hits threshold (default: 60) | Yes |
| `verify-completion.yaml` | Agent stops after modifying source files; wraps the `vc-*` reminders below | Yes |
| `vc-build.yaml` | Source changed with no build run since | Yes |
| `vc-typecheck.yaml` | Source changed with no type check run since | Yes |
| `vc-test.yaml` | Source changed with no test run since | Yes |
| `vc-lint.yaml` | Source changed with no lint run since | Yes |
| `safe-word-liveness.yaml` | Session start (one-shot liveness probe) | No |
| `remember-your-persona.yaml` | Session start, then periodically on prompts, to keep Claude in the persona's voice | No |
| `persona-changed.yaml` | Persona changes mid-session (one-shot) | No |
| `caveman-mode.yaml` | Replaces `remember-your-persona` while caveman mode is on | No |
| `user-profile.yaml` | Session start, when `~/.sidekick/user.yaml` exists | No |

---

## CLI Commands

All commands support `--format=json` for structured output. Invoke commands via `npx @scotthamilton77/sidekick <command>` or just `sidekick <command>` if you have the package installed globally.

### `project` -- Hide/Unhide Projects

Disable Sidekick entirely in a given project. See
[Hiding Sidekick in a Project](#hiding-sidekick-in-a-project) for the full behaviour.

```bash
sidekick project hide                # Hide the current project
sidekick project hide <path>         # Hide a specific project
sidekick project unhide [path]       # Re-enable
sidekick project list                # List hidden projects
sidekick project status              # Is this project hidden, and why
```

### `sessions` -- List Tracked Sessions

```bash
sidekick sessions                    # Default: table format
sidekick sessions --format=json      # JSON output
sidekick sessions --width=120        # Wider table
```

Shows session ID, title, intent, persona, and last modified time.

### `daemon` -- Manage Background Daemon

The daemon runs as a background process per project, handling hook events and managing session state.

```bash
sidekick daemon start                # Start project-local daemon
sidekick daemon stop                 # Graceful stop (fire-and-forget)
sidekick daemon stop --wait          # Stop and wait for termination
sidekick daemon status               # Check status (JSON output)
sidekick daemon kill                 # Force kill (SIGKILL)
sidekick daemon kill-all             # Kill all daemons across all projects
```

The daemon auto-starts when hooks fire. It shuts down after 5 minutes of idle time (configurable via `core.daemon.idleTimeoutMs`).

### `persona` -- Manage Session Personas

```bash
sidekick persona list                                 # List all persona IDs
sidekick persona list --format=table                  # Table with display names
sidekick persona set marvin --session-id=ID           # Set persona for session
sidekick persona clear --session-id=ID                # Clear (use default)
sidekick persona test skippy --session-id=ID          # Generate test message
sidekick persona test skippy --session-id=ID --type=resume
sidekick persona caveman ultra --session-id=ID        # Set caveman mode (off|lite|full|ultra)
```

The `set`, `clear`, and `caveman` commands write directly to state files (no daemon IPC required). The `test` command requires the daemon because it triggers LLM generation.

### `setup` / `install` -- Run Setup Wizard

```bash
sidekick setup                       # Interactive wizard
sidekick install                     # Alias for setup
sidekick setup --force               # Apply defaults non-interactively
sidekick setup --check               # Check status (equivalent to doctor)
sidekick setup --help                # Show all scripting flags
```

See [Setup Wizard](#setup-wizard) above for detailed flag documentation.

### `doctor` -- Health Check and Auto-Fix

Checks the health of your Sidekick installation across all scopes (project, user, environment).

```bash
sidekick doctor                          # Full health check
sidekick doctor --fix                    # Auto-fix detected issues
sidekick doctor --only=plugin,liveness   # Check specific areas only
```

**Checks performed:**

| Check | What It Verifies |
|-------|-----------------|
| `api-keys` | OpenRouter API key across project `.env.local`/`.env`, user `.env`, and environment |
| `statusline` | Statusline configured in Claude Code settings |
| `gitignore` | Managed `.sidekick/.gitignore` is present and complete; a legacy `# >>> sidekick` section in the root `.gitignore` is reported for migration |
| `plugin` | Claude Code plugin is installed |
| `liveness` | Hooks are actually responding (requires plugin) |
| `zombies` | No untracked Sidekick daemon processes are running |
| `auto-config` | Auto-configure is enabled only with the plugin installed at user scope |
| `shell-alias` | Shell alias in `.zshrc` / `.bashrc` (informational, does not affect health) |
| `llm-config` | Your `llm.yaml` overrides do not pin deprecated models (warning only) |
| `legacy-config` | No config files under names Sidekick ignores (`sidekick.config`, `config.yaml`, `config.local.yaml`) |
| `legacy-state` | No pre-split runtime state left under the project's `.sidekick/` |
| `build-identity` | Dev-mode hooks and the dev-mode flag agree with the running build |
| `session-summary` | Whether session insights (analysis, snarky, resume) are enabled |
| `hidden` | Whether this project is hidden, and by which entry |

**Auto-fixable issues** (`--fix`):

- Missing statusline configuration (installs at user scope)
- Missing or incomplete `.sidekick/.gitignore`, and migration of a legacy root `.gitignore` section
- Missing plugin (installs marketplace at user scope)
- Missing user setup-status file

**Requires manual action:**

- API key issues (run `sidekick setup` interactively)
- Plugin liveness issues (use `/sidekick-setup` skill in Claude Code, or run `sidekick setup`)

### `uninstall` -- Remove Sidekick

Removes the Sidekick plugin, daemon, configuration, and session data.

```bash
sidekick uninstall                    # Interactive with confirmation
sidekick uninstall --force            # No confirmation prompts
sidekick uninstall --dry-run          # Show what would be removed
sidekick uninstall --scope=project    # Only project scope
sidekick uninstall --scope=user       # Only user scope
```

**What gets removed:**

- Claude Code plugin registration
- Background daemon (graceful shutdown, then force kill)
- Statusline and hook entries from settings files
- Configuration files (`setup-status.json`, `features.yaml`)
- API key `.env` files (prompts for confirmation unless `--force`)
- Transient data (logs, sessions, state, PID files)
- `.gitignore` sidekick section
- Shell alias from `.zshrc` / `.bashrc` (if installed)

### `ui` -- Launch Monitoring UI

The monitoring UI runs from a clone of the repository, not from the npm package, which does not ship
the UI. Clone [the repository](https://github.com/scotthamilton77/claude-code-sidekick), then from its
root:

```bash
pnpm install && pnpm build
pnpm sidekick ui                     # Launch at http://localhost:3000
pnpm sidekick ui --port=8080         # Custom port
pnpm sidekick ui --no-open           # Don't auto-open browser
```

The UI is a React SPA showing session state, metrics, and daemon status. Press Ctrl+C to stop.

### `statusline` -- Render Statusline

This command is called automatically by Claude Code's hooks. You generally do not invoke it directly:

```bash
sidekick statusline --project-dir=$CLAUDE_PROJECT_DIR
```

---

## Features

### Session Summary

Provides LLM-generated session titles, intent summaries, and topic classification. Uses adaptive polling -- frequency decreases as classification confidence increases.

Session data is stored outside the repo, in
`~/.sidekick/projects/<encoded-id>/sessions/<session-id>/state/session-summary.json`.

### Statusline

Displays a real-time status bar in the Claude Code terminal showing model, token usage, cost, git branch, session title, and persona. Configurable format string with conditional rendering.

### Reminders-Only / Bring-Your-Own Statusline

If you already use a custom statusline from another tool, or simply want Sidekick's reminders and persona injections without the LLM-generated session insights, you can run Sidekick in reminders-only mode.

**Option A: disable statusline + session insights together (non-interactive)**

```bash
# Removes Sidekick's statusline entry from settings.json and disables session insights.
# Scope controls which settings.json is modified; defaults to user.
npx @scotthamilton77/sidekick setup --no-statusline --statusline-scope=user
```

**Option B: keep the statusline but stop session-summary LLM generation**

```bash
npx @scotthamilton77/sidekick setup --no-session-summary --statusline-scope=user
```

**Option C: use `config set` directly (no wizard)**

```bash
# Disable session insights at user scope (affects all projects)
npx @scotthamilton77/sidekick config set features.session-summary.enabled false --scope=user

# Or scope it to a single project
npx @scotthamilton77/sidekick config set features.session-summary.enabled false --scope=project
```

**What reminders-only mode does:**

- Skips all LLM generation: session title/intent analysis, snarky comments, resume ("welcome back") messages.
- Continues to inject reminders (pause-and-reflect, verify-completion) and persona voice into the system prompt as normal.
- Persona selection and recovery are independent of session-summary and remain active.
- `sidekick doctor` reports "Session insights: disabled (reminders-only)" when this mode is active.

**Scope notes:**

| Scope | Where it applies | Flag |
|-------|-----------------|------|
| `user` | All projects (`~/.sidekick/features.yaml`) | `--scope=user` |
| `project` | This project only (`.sidekick/features.yaml`) | `--scope=project` |
| `local` | This project, untracked (`.sidekick/features.local.yaml`) | `--scope=local` |

Project scope overrides user scope; local scope overrides both. A project can override a user-level reminders-only setting by setting `session-summary.enabled: true` in `.sidekick/features.yaml`.

### Reminders

A two-tier system:

- **Pause-and-reflect**: When tool usage exceeds the threshold (default: 60 tools per turn), injects a checkpoint asking the agent to report on progress.
- **Verify-completion**: When the agent stops after modifying source code files, injects a verification checklist requiring the agent to run tests and checks before claiming completion.

### Personas

47 personas that add flavor to snarky messages and resume greetings. Each persona has its own personality traits, tone, and curated message sets.

### Caveman Mode

Replaces the persona-voice reminder injected into Claude's system prompt with a terse, article-dropping directive. Code, error strings, and irreversible-action steps stay in full prose. Snarky comments, resume messages, and the statusline keep the normal persona voice.

**Levels:** `off` (default), `lite`, `full`, `ultra`

**Statusline tags:** `[PersonaName (caveman-lite)]`, `[PersonaName (caveman)]` (for `full`), `[PersonaName (caveman-ultra)]`. With no persona: `[caveman-lite]`, `[caveman]`, `[caveman-ultra]`.

---

## Hiding Sidekick in a Project

Some repos should not have Sidekick running in them at all — a client repo, a
repo you don't own, or anywhere an unexplained statusline token would need
justifying. Hiding turns Sidekick off for that project without uninstalling it
and **without putting a single file inside the repo**.

### Commands

```bash
sidekick project hide              # hide the current project
sidekick project hide ~/src/work/client-repo
sidekick project unhide            # re-enable the current project
sidekick project list              # all hidden projects + this project's status
sidekick project status            # is this project hidden, and why
```

All accept `--format=json`.

### What changes when a project is hidden

| | Behaviour |
|---|---|
| Daemon | Never started or contacted. One already running is shut down. |
| Hooks | Return immediately with "nothing to say". No LLM calls, no session state. |
| Statusline | **Still renders**, minus the tokens only Sidekick can produce. |
| Explicit CLI commands | Work normally. |

The statusline keeps everything it can compute locally — model, context bar,
token percentages, cost, session duration, working directory, git branch,
worktree, and rate limits. It drops the session title, the summary/snark line,
the persona name, and the log counters, because those come from the daemon or
an LLM.

A dim `hidden` marker appears at the front of the statusline so you can tell
"deliberately quiet" from "broken" at a glance. It comes from the `{hidden}`
token, which is in the default format. If you've customised
`features.statusline.settings.format` and left `{hidden}` out, those four
tokens go blank with nothing on screen to explain it — Sidekick logs a note
saying so rather than editing your format string. Add
`{hidden,suffix=' | '}` to the front to get the marker back.

### Hiding from inside a git worktree

Worktree matching runs one way: hiding a repository also hides its linked
worktrees, but hiding a worktree hides neither the main checkout nor the
sibling worktrees. So if you run `sidekick project hide` from inside a linked
worktree, Sidekick records the **main repository** instead — which covers all
of them — and tells you it did. `unhide` from the same directory removes the
same entry, so the two stay inverses.

### Where it's stored

In one **user-scope** file of its own — `~/.sidekick/hidden-projects.yaml`:

```yaml
hidden:
  - /Users/me/src/work/client-repo
```

Not in `core.yaml`, and not in any project's config. Two reasons. A per-project
setting would mean committing Sidekick config into the very repo you're trying
to keep it out of, wouldn't work at all for a repo you can't write to, and
would let a project un-hide itself. And keeping the list out of the config
cascade means a typo in it can never break config loading for every other
project on your machine.

Prefer the `sidekick project` commands over editing it by hand; they write the
file atomically and keep its explanatory header.

### Path matching

- Hiding a directory also hides **everything under it**, so launching Claude
  from a subdirectory doesn't accidentally re-enable Sidekick.
- **Linked git worktrees** of a hidden repository are hidden too.
- **Submodules are not.** A submodule is a different repository that happens to
  live inside another checkout; hide it separately if you want it hidden.
- `~` is expanded, symlinks are resolved, and trailing slashes are ignored.
- Case is ignored on macOS and Windows, respected on Linux — matching how those
  filesystems actually behave.
- Similar names do **not** collide: hiding `/src/client` leaves
  `/src/client-archive` completely alone.

Because the list is a list of roots, `sidekick project unhide` on a
subdirectory of a hidden repo doesn't punch a hole in it — the command tells
you which entry is still hiding you and how to remove that one instead.

### `sidekick doctor` in a hidden project

`doctor` always runs — it's the tool you reach for when Sidekick looks dead, so
refusing to run it would hide the one message that explains the silence. The
report opens with a banner naming the entry that matched and the command that
undoes it, the overall verdict reads `hidden (Sidekick disabled here)` rather
than `needs attention`, and the exit code is 0. Use `--only=hidden` for just
that one line.

`doctor --fix` runs the fixes that don't touch the repository — zombie daemons,
shell alias, plugin, user-scope statusline — and **skips** the ones that would
write inside it: `gitignore`, `legacy-state`, `legacy-config`. Each skip is
named as it happens, so you can see exactly what was left undone and why. The
billed plugin-liveness probe is skipped too; it would spend money to confirm
that a deliberately-disabled hook is inactive.

### If something looks wrong

**If the whole file is unreadable or malformed** — bad YAML, or `hidden:` set to
something that isn't a list — Sidekick treats **every** project as *not* hidden
and complains loudly, in the log, in `sidekick doctor`, and in
`sidekick project list`. A broken file must not silently disable Sidekick
everywhere, because that produces a bug report nobody can diagnose. For the
same reason `hide` and `unhide` **refuse to run** against a file they couldn't
read: rewriting it would drop every entry it contains.

**If one entry is bad** — a number, a blank line — only that entry is dropped.
Every other entry still applies, and `sidekick project list` says so.

**If Sidekick can't run `git`** in a project while you have something hidden, it
errs the other way and treats that project as hidden, logging why each time.
The asymmetry is deliberate: a bad file affects your whole machine, so it fails
towards "keep working"; an unanswerable question about one project only affects
that project, and guessing "visible" would run Sidekick — daemon, state, billed
LLM calls — in a repo you explicitly opted out of. Quiet is recoverable; that
isn't.

---

## Personas

### Available Personas

Run `sidekick persona list --format=table` for the authoritative list. Current set (47 personas, plus `disabled` for none):

| ID | Display Name | Theme |
|----|-------------|-------|
| `adama` | Commander Adama | Commander William Adama from Battlestar Galactica |
| `arnold` | Arnold | Arnold Schwarzenegger's 80s action movie persona |
| `arthur-dent` | Arthur Dent | Bewildered Englishman from Hitchhiker's Guide to the Galaxy |
| `avasarala` | Avasarala | Chrisjen Avasarala from The Expanse |
| `bones` | Bones | Dr. McCoy from Star Trek TOS |
| `borg-queen` | Borg Queen | The Borg Queen from Star Trek: First Contact and Voyager |
| `c3po` | C-3PO | Protocol droid from Star Wars |
| `captain-janeway` | Captain Janeway | Captain Kathryn Janeway from Star Trek: Voyager |
| `captain-kirk` | Captain Kirk | Capt. James T. Kirk from Star Trek TOS |
| `cavil` | Cavil | Number One/Cavil from Battlestar Galactica |
| `chandler` | Chandler | Chandler Bing from Friends |
| `darth-vader` | Darth Vader | Sith Lord from Star Wars |
| `dilbert` | Dilbert | Office worker from Dilbert comics |
| `disabled` | (disabled) | No persona output |
| `eddie` | Eddie | Shipboard computer from Hitchhiker's Guide |
| `emh` | The Doctor | Emergency Medical Hologram from Voyager |
| `emperor-palpatine` | Emperor Palpatine | Sith Lord from Star Wars: Return of the Jedi |
| `estelle` | Estelle | Estelle Costanza from Seinfeld |
| `frank` | Frank | Frank Costanza from Seinfeld |
| `freud` | Sigmund Freud | The father of psychoanalysis |
| `garak` | Garak | Elim Garak from Star Trek: Deep Space Nine |
| `george` | George | George Costanza from Seinfeld |
| `glados` | GLaDOS | AI antagonist from Portal |
| `gowron` | Gowron | Chancellor of the Klingon High Council from Star Trek |
| `groucho` | Groucho Marx | Groucho Marx, king of the one-liner |
| `hudson` | Hudson | Private Hudson from Aliens |
| `jarvis` | J.A.R.V.I.S. | Tony Stark's AI from Iron Man / MCU |
| `joey` | Joey | Joey Tribbiani from Friends |
| `kramer` | Kramer | Cosmo Kramer from Seinfeld |
| `marvin` | Marvin | Paranoid Android from Hitchhiker's Guide |
| `monica` | Monica | Monica Geller from Friends |
| `mr-spock` | Mr. Spock | Vulcan first officer from Star Trek TOS |
| `mr-t` | Mr. T | B.A. Baracus from The A-Team |
| `phoebe` | Phoebe | Phoebe Buffay from Friends |
| `pointy-haired-boss` | PHB | Pointy-Haired Boss from Dilbert |
| `q` | Q | Q from Star Trek: The Next Generation |
| `quark` | Quark | Ferengi bartender from Deep Space Nine |
| `rachel` | Rachel | Rachel Green from Friends |
| `ripley` | Ripley | Ellen Ripley from Alien |
| `rodney-mckay` | Rodney McKay | Dr. McKay from Stargate Atlantis |
| `ross` | Ross | Ross Geller, Ph.D., from Friends |
| `scotty` | Scotty | Montgomery Scott from Star Trek |
| `seven-of-nine` | Seven of Nine | Former Borg drone from Star Trek Voyager |
| `sheldon` | Sheldon | Sheldon Cooper from The Big Bang Theory |
| `sidekick` | Sidekick | Default snarky assistant |
| `skippy` | Skippy | The Magnificent from Expeditionary Force |
| `tars` | TARS | Robot from Interstellar (humor at 75%) |
| `yoda` | Yoda | Jedi Master from Star Wars |

### Restricting Available Personas

In `features.yaml`, use `allowList` to limit which personas are available:

```yaml
session-summary:
  settings:
    personas:
      allowList: "sidekick,marvin,skippy"
```

An empty `allowList` (default) means all personas are available.

### Weighting Persona Selection

Control how often each persona is selected with `weights`. Higher weight = more likely. Default weight is 1 for any persona not listed. Non-positive or non-finite values exclude a persona.

```yaml
session-summary:
  settings:
    personas:
      weights:
        darth-vader: 100
        emperor-palpatine: 50
```

Weights are applied after allowList/blockList filtering.

### Caveman Mode

Replaces the persona-voice reminder injected into Claude's system prompt with a terse, article-dropping directive that cuts token usage. Code blocks, error strings, and steps for irreversible actions stay in full prose. Snarky comments, resume messages, and the statusline keep the normal persona voice.

**Levels:**

| Level | Effect |
|-------|--------|
| `off` | Default — normal persona voice injection |
| `lite` | Mildly terse, still complete sentences |
| `full` | Article-dropping caveman prose (`Use grep. Fix bug.`) |
| `ultra` | Maximum compression (`grep. fix.`) |

**Session-only (ephemeral):**

```bash
sidekick persona caveman ultra --session-id=<session-id>
sidekick persona caveman off --session-id=<session-id>
```

**Persistent default for all new sessions:**

```yaml
# In features.yaml (or via config set)
session-summary:
  settings:
    personas:
      cavemanMode: full
```

```bash
sidekick config set features.session-summary.settings.personas.cavemanMode full --scope=user
```

**Automatic detection:** Sidekick detects the external `caveman` skill. When you invoke `/caveman <level>` or Claude invokes the Skill tool with it, the session level updates automatically. Prose changes like "make caveman ultra" are detected only when caveman is already active; use `/caveman` or the CLI to activate it initially.

**Statusline tags:** `[Marvin (caveman)]`, `[Marvin (caveman-lite)]`, `[Marvin (caveman-ultra)]`. With no persona: `[caveman]`, `[caveman-lite]`, `[caveman-ultra]`.

### Custom Personas

Place a YAML file in `.sidekick/personas/` (project-level) or `~/.sidekick/personas/` (user-level). Required fields:

```yaml
id: my-persona
display_name: My Persona
theme: "Short description of the personality."
personality_traits:
  - witty
  - knowledgeable
tone_traits:
  - sarcastic
  - concise
statusline_empty_messages:
  - "Waiting for something to happen..."
snarky_examples:
  - "Oh look, another refactor. How original."
snarky_welcome_examples:
  - "Back again? Let's see what breaks this time."
```

---

## Troubleshooting

### Logs

Logs are **not** written into your repo. Each project logs to `<stateRoot>/logs/`. CLI logs are
`sidekick.<n>.log` and daemon logs are `sidekickd.<n>.log`, where `<n>` is a rotation counter — that
directory holds no file at the bare `sidekick.log`. (Per-session logs under
`<stateRoot>/sessions/<id>/logs/` are a separate unrotated sink and do use bare filenames.)

State is keyed per project path, so **a linked git worktree gets its own `<stateRoot>`** — and any hook
or CLI call firing there creates it. Its existence therefore tells you nothing about whether the logs you
want are inside it; in a worktree they are usually still under the main checkout's state root. Let the
CLI resolve which directory actually holds them rather than composing the path yourself.

```bash
# Resolve the directory that actually holds this project's logs, from any subdirectory.
# Run `sidekick paths` on its own to see every resolved path plus a guide to the keys.
LOGS_DIR=$(sidekick paths --field=effectiveLogsDir)

# Tail the newest log file in real time. Logs rotate (2MB, 2 files kept), and rotation renames
# the target, so a long-running tail goes silent after a roll — re-run this to follow the new file.
tail -f "$(ls -t "$LOGS_DIR"/sidekick.*.log | head -1)"

# Enable debug logging via YAML config
# Add to .sidekick/core.yaml or .sidekick/core.local.yaml:
#   logging:
#     level: debug

# Or via environment variable
SIDEKICK_LOG_LEVEL=debug
```

Per-component log levels can be set in `core.yaml`:

```yaml
logging:
  level: info
  components:
    reminders: debug
    statusline: trace
```

### Daemon Is Not Running

```bash
# Check status
sidekick daemon status

# Start it manually
sidekick daemon start

# If stuck, kill and restart
sidekick daemon kill
sidekick daemon start
```

The daemon auto-starts when hooks fire. If it keeps dying, check the daemon log
(`~/.sidekick/projects/<encoded-id>/logs/sidekickd.*.log`) for errors.

### Statusline Not Showing

1. **Run doctor**: `sidekick doctor` checks statusline configuration.
2. **Auto-fix**: `sidekick doctor --fix` can install the statusline configuration automatically.
3. **Check settings.json**: The statusline must be configured in `~/.claude/settings.json` (user-level) or `.claude/settings.json` (project-level) or `.claude/settings.local.json` (project-local):
   ```json
   {
     "statusLine": {
       "type": "command",
       "command": "npx @scotthamilton77/sidekick statusline --project-dir=$CLAUDE_PROJECT_DIR"
     }
   }
   ```
4. **In-session fix**: Use the `/sidekick-setup` skill inside Claude Code to diagnose and resolve setup issues.

### Personas Not Working

1. **Run doctor**: `sidekick doctor --only=api-keys` checks API key health.
2. **API key missing**: LLM features (including personas) require an OpenRouter API key. Run `sidekick setup` to configure one, or set `OPENROUTER_API_KEY` in your environment.
3. **API key invalid**: The doctor check validates keys. Look for `invalid` status in the scopes output.

### Plugin Not Detected

```bash
# Run doctor to check plugin status
sidekick doctor --only=plugin,liveness

# Auto-fix: installs the marketplace and plugin at user scope
sidekick doctor --fix
```

The doctor check reports plugin installation status (`plugin`, `dev-mode`, `both`, or `none`) and liveness (whether hooks are responding).

### Full Reset

```bash
# Uninstall everything (with confirmation)
sidekick uninstall

# Preview what would be removed
sidekick uninstall --dry-run

# Uninstall without confirmation
sidekick uninstall --force

# Kill all daemons across all projects
sidekick daemon kill-all
```

### Common Error: IPC Timeout

If commands hang or return timeout errors, the daemon may be in a bad state:

```bash
sidekick daemon kill
sidekick daemon start
```

Check for stale socket files named `sidekick-*.sock`. They live in `$XDG_RUNTIME_DIR` on Linux and in
the OS temp directory everywhere else — on macOS that is a per-user path under `/var/folders/.../T`, not
`/tmp`. Run `echo $TMPDIR` to find it. The `uninstall` command removes these.

### Directory Layout

Sidekick splits storage in two. **Configuration** is committable and stays in your repo; **runtime state**
is per-machine and lives outside it.

**Project config** -- `<project-root>/.sidekick/`, safe to commit and share:

```
.sidekick/
  .gitignore                # Managed by Sidekick: .env, .env.local, *.local.yaml, assets.local/, /.gitignore
  core.yaml                 # Config overrides (also llm/transcript/features.yaml)
  core.local.yaml           # Machine-local overrides (untracked)
  assets/                   # Project asset overrides: reminders/, prompts/, personas/
  assets.local/             # Machine-local asset overrides (untracked)
  .env                      # API keys, project-level (untracked)
```

**Project runtime state** -- `~/.sidekick/projects/<encoded-id>/`, outside the repo. `<encoded-id>` is the
absolute project root with `/` replaced by `-`, so `/Users/you/code/app` becomes
`-Users-you-code-app`. This resembles Claude Code's `~/.claude/projects/` encoding but is not identical:
Claude Code also replaces `.`, Sidekick replaces only `/`. Run `sidekick paths` to see the resolved value
rather than deriving it by hand:

```
~/.sidekick/projects/<encoded-id>/
  registry.json             # Project registration for UI discovery
  setup-status.json         # Setup wizard state
  sidekickd.pid             # Daemon PID (plain file, not a lock)
  sidekickd.token           # IPC auth token (mode 0600)
  sidekickd.lock            # Daemon startup serialization (the actual mutual-exclusion lock)
  logs/                     # sidekick.<n>.log (CLI), sidekickd.<n>.log (daemon)
  state/                    # Project-global state: daemon-health.json, daemon-status.json, ...
  sessions/
    <session-id>/
      state/
        session-summary.json    # Title, intent, classification
        session-persona.json    # Active persona selection
        snarky-message.json     # Latest snarky comment
        resume-message.json     # Welcome-back message
      stage/<HookName>/         # Staged reminders awaiting delivery
      logs/                     # Per-session logs
```

The IPC socket is in neither location: it is `sidekick-<hash>.sock` in `$XDG_RUNTIME_DIR` (Linux) or your
OS temp dir, because Unix domain sockets are capped at 108 bytes.

User-level state is under `~/.sidekick/`:

```
~/.sidekick/
  .env                      # API keys (user-level)
  setup-status.json         # User setup preferences
  state/                    # User-level state
  daemons/                  # PID files for all project daemons
  *.yaml                    # User config overrides
```
