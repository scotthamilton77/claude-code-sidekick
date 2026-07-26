---
name: sidekick-setup
description: Use when setting up sidekick, troubleshooting credentials, configuring statusline, customizing reminders or prompt templates, changing default LLM profiles, or any general (non-persona) sidekick configuration. NOT for changing, switching, weighting, curating, pinning, or quick-stubbing personas — use sidekick-personas instead. NOT for authoring or enriching persona YAML files with researched quotes — use sidekick-persona-craft instead.
---

# Sidekick Setup & Configuration

## Overview

Configure sidekick by first running diagnostics, then executing setup with appropriate parameters.

**Key principle:** Always run `doctor` first to understand current state before making changes.

**For persona configuration** (change, switch, weight, curate, pin, or quick-stub a persona): use the `sidekick-personas` skill instead.

**For authoring a persona** with researched quotes from source material, or enriching an existing persona YAML: use the `sidekick-persona-craft` skill instead.

## When to Use

- User mentions "configure sidekick", "customize sidekick", "set up sidekick"
- User wants to set up or troubleshoot API keys (OpenRouter, OpenAI)
- User gets "requires apiKey" or credential errors
- User wants to change LLM models/profiles
- User wants to customize the statusline format
- User wants to adjust reminders or other features
- User wants to modify prompt templates
- User asks about sidekick configuration options
- User wants to set up or update their user profile (name, role, interests)

## Quick Dispatch

**If the user asks for a specific feature, go directly to its section — skip the full wizard.**

| User Request | Go To |
|---|---|
| "set up my user profile" / "configure my profile" | [Configure User Profile](#configure-user-profile) |
| "change my LLM model" / "switch models" | [Change Default LLM Model](#change-default-llm-model) |
| "customize my statusline" | [Customize Statusline](#customize-statusline) |
| "set up reminders" / "customize reminders" | [Generate Reminders from CLAUDE.md](#generate-reminders-from-claudemd) |
| "configure sidekick" / general setup | Full Setup Workflow below |

Only run the full doctor → setup wizard when the user asks for general configuration or initial setup.

## Setup Workflow (Initial Configuration)

```dot
digraph setup_flow {
    rankdir=TB;
    node [shape=box];

    start [label="User wants to configure sidekick" shape=ellipse];
    run_doctor [label="Run: npx @scotthamilton77/sidekick doctor"];
    parse_output [label="Parse doctor output:\n- Statusline status\n- Gitignore status\n- API Key status\n- Overall status"];
    check_apikey [label="API Key missing?" shape=diamond];
    ask_apikey [label="Ask user to add API key manually\nto ~/.sidekick/.env or .sidekick/.env"];
    gather_params [label="Based on doctor output,\nask user about missing items:\n- Statusline scope (user/project)\n- Gitignore (yes/no)\n- Personas (yes/no)"];
    run_setup [label="Run: npx @scotthamilton77/sidekick setup\nwith appropriate flags"];
    done [label="Configuration complete" shape=ellipse];

    start -> run_doctor;
    run_doctor -> parse_output;
    parse_output -> check_apikey;
    check_apikey -> ask_apikey [label="yes"];
    check_apikey -> gather_params [label="no"];
    ask_apikey -> gather_params;
    gather_params -> run_setup;
    run_setup -> done;
}
```

### Step 1: Run Doctor

**Always start with diagnostics:**
```bash
npx @scotthamilton77/sidekick doctor
```

**Doctor output format:**
```
Sidekick Doctor
===============

Checking configuration...

[Cache corrections if any]

Checking live status of Sidekick... this may take a few moments.

✓ Plugin: installed            # or "✗ not installed" / "✓ dev-mode (local)" / "⚠ conflict (both)"
✓ Plugin Liveness: hooks responding  # or "✗ hooks not detected" / "⚠ check failed"
✓ Statusline: user             # or "⚠ none" / "✓ project"
✓ Gitignore: installed         # or "⚠ not-installed"
✓ OpenRouter API Key: healthy [project ✓ user ✓ env ✗]  # per-scope breakdown
✓ Overall: healthy             # or "⚠ needs attention"
```

### Step 2: Handle API Key (If Missing or Invalid)

**CRITICAL:** The setup CLI cannot accept API keys directly. The doctor shows per-scope status:
- `healthy` — key found and validated
- `invalid` — key found but validation failed
- `missing` / `not found` — no key at that scope

If no scope has a healthy key, instruct the user:

```
Your OpenRouter API key is not configured (or invalid). Please add it manually:

1. Get a key at https://openrouter.ai → Keys → Create Key
2. Add to your config (choose one):

   User-wide (all projects):
   mkdir -p ~/.sidekick && echo 'OPENROUTER_API_KEY=sk-or-v1-your-key' >> ~/.sidekick/.env

   Project-only:
   mkdir -p .sidekick && echo 'OPENROUTER_API_KEY=sk-or-v1-your-key' >> .sidekick/.env

Then re-run this configuration.
```

### Step 3: Gather Setup Parameters

Based on doctor output, ask about unconfigured items:

| Doctor Shows | Ask User |
|--------------|----------|
| Statusline: none | "Configure statusline? (user-level or project-level?)" |
| Gitignore: not-installed | "Update .gitignore to exclude sidekick files?" |
| (always ask if not using --force) | "Enable persona features?" |

**Dev-mode note:** If doctor shows `Plugin: dev-mode (local)`, the setup command will automatically skip overwriting a dev-mode statusline at that scope and print `⚠ Statusline managed by dev-mode (skipped)`.

### Step 4: Run Setup with Flags

```bash
npx @scotthamilton77/sidekick setup [options]

Options:
  --statusline-scope=<user|project|local>  Configure statusline scope
  --statusline                             Write Sidekick statusline entry at chosen scope
  --no-statusline                          Remove Sidekick statusline entry + disable session insights
  --session-summary                        Enable session-summary LLM generation
  --no-session-summary                     Disable session-summary LLM generation (reminders-only mode)
  --gitignore                              Update .gitignore
  --no-gitignore                           Skip .gitignore
  --personas                               Enable personas
  --no-personas                            Disable personas
  --user-profile-name=<name>              Set user profile name
  --user-profile-role=<role>              Set user profile role
  --user-profile-interests=<list>         Set interests (comma-separated)
  --force                                  Apply all defaults non-interactively
```

**Reminders-only / bring-your-own-statusline:** pass `--no-statusline` to remove Sidekick's statusline entry and disable session insights in one step. Pass `--no-session-summary` to keep the statusline but stop LLM generation. See [resources/STATUSLINE.md](resources/STATUSLINE.md) for scope behavior and the bring-your-own recipe.

**Examples:**
```bash
# User wants statusline at user level, gitignore, and personas
npx @scotthamilton77/sidekick setup --statusline-scope=user --gitignore --personas

# User wants project-level statusline, no gitignore changes
npx @scotthamilton77/sidekick setup --statusline-scope=project --no-gitignore --personas

# Apply all defaults without prompting
npx @scotthamilton77/sidekick setup --force
```

## Config CLI

Read or write any configuration value using dot-path notation:

```bash
# Read (cascade-resolved value — what's actually in effect)
npx @scotthamilton77/sidekick config get <dot.path> [--scope=user|project|local] [--format=json]

# Write (requires scope question first)
npx @scotthamilton77/sidekick config set <dot.path> <value> [--scope=user|project|local]

# Remove an override (fall back to next cascade level)
npx @scotthamilton77/sidekick config unset <dot.path> [--scope=user|project|local]
```

**Dot-path examples:**

| Dot Path | Domain File | YAML Key |
|----------|-------------|----------|
| `llm.defaultProfile` | `llm.yaml` | `defaultProfile:` |
| `features.statusline.settings.format` | `features.yaml` | `statusline: settings: format:` |
| `core.logging.level` | `core.yaml` | `logging: level:` |

## Advanced Configuration (Post-Setup)

### Choosing Configuration Method

| Method | When to Use | Example |
|--------|-------------|---------|
| **Config CLI** | Single values, validated changes | `config set llm.defaultProfile my-profile` |
| **YAML file** | Complex objects, multiple settings | Custom LLM profile with all fields |
| **`.local.yaml` file** | Local-only overrides (untracked) | Debug logging, dev settings |
| **Asset override** | Modify prompts, reminders | Custom prompt template |

### YAML Files

Best for complex objects or multiple related settings. Copy the default file and modify:

1. Find default: `assets/sidekick/defaults/{domain}.defaults.yaml`
2. Copy to: `.sidekick/{domain}.yaml` or `~/.sidekick/{domain}.yaml`
3. Modify as needed

## Configuration Scopes

| Scope | Location | Use When | Persists |
|-------|----------|----------|----------|
| **User** | `~/.sidekick/` | Personal defaults across all projects | Yes |
| **Project** | `.sidekick/` | Project-specific, shared with team | Yes (git) |
| **Local** | `.sidekick/{domain}.local.yaml` | Personal overrides, untracked | No |

**Override order (highest to lowest):**
1. `.sidekick/{domain}.local.yaml` - Project local (untracked)
2. `.sidekick/{domain}.yaml` - Project (tracked)
3. `~/.sidekick/{domain}.yaml` - User
4. `assets/sidekick/defaults/` - Bundled defaults

## Detailed Reference Documentation

| Topic | Reference File | Default Location |
|-------|----------------|------------------|
| **API keys & credentials** | [resources/CREDENTIALS.md](resources/CREDENTIALS.md) | `~/.sidekick/.env` |
| LLM models, profiles, fallbacks, OpenRouter routing | [resources/LLM.md](resources/LLM.md) | `assets/sidekick/defaults/llm.defaults.yaml` |
| Features overview (statusline, reminders, session-summary) | [resources/FEATURES.md](resources/FEATURES.md) | `assets/sidekick/defaults/features/*.defaults.yaml` |
| **Statusline format DSL, placeholders, theme** | [resources/STATUSLINE.md](resources/STATUSLINE.md) | `assets/sidekick/defaults/features/statusline.defaults.yaml` |
| **Verification engine (build/typecheck/test/lint)** | [resources/VERIFICATION-TOOLS.md](resources/VERIFICATION-TOOLS.md) | `assets/sidekick/defaults/features/reminders.defaults.yaml` |
| Reminders feature (pause-and-reflect, verify-completion content, asset cascade) | [resources/REMINDERS.md](resources/REMINDERS.md) | `assets/sidekick/reminders/` |
| Core (logging, rotation, per-component overrides, paths, daemon, IPC) | [resources/CORE.md](resources/CORE.md) | `assets/sidekick/defaults/core.defaults.yaml` |
| Transcript pipeline tuning | [resources/TRANSCRIPT.md](resources/TRANSCRIPT.md) | `assets/sidekick/defaults/transcript.defaults.yaml` |
| Prompt templates | [resources/PROMPTS.md](resources/PROMPTS.md) | `assets/sidekick/prompts/` |
| Personas (catalog & structure) | [resources/PERSONAS.md](resources/PERSONAS.md) | `assets/sidekick/personas/` |
| **Persona selection mechanics** (pin, allow/block, weights, `/clear`) | sidekick-personas skill → [resources/PERSONAS.md](../sidekick-personas/resources/PERSONAS.md) §Selection Behavior | — |

## Quick Examples

### Change Default LLM Model

```yaml
# .sidekick/llm.yaml
defaultProfile: my-cheap-profile

profiles:
  my-cheap-profile:
    provider: openrouter
    model: google/gemma-3-4b-it
    temperature: 0
    maxTokens: 500
    timeout: 10
```

### Customize Statusline

```yaml
# .sidekick/features.yaml
statusline:
  enabled: true
  settings:
    format: "{model} | {tokenPercentageActual}"
    theme:
      useNerdFonts: ascii
```

### Modify Prompt Template

Copy and customize:
```bash
cp assets/sidekick/prompts/snarky-message.prompt.txt .sidekick/assets/prompts/
# Then edit .sidekick/assets/prompts/snarky-message.prompt.txt
```

### Configure User Profile

The user profile (`~/.sidekick/user.yaml`) lets personas personalize messages with the user's name, role, and interests.

**Agent workflow (preferred for targeted requests):**
1. Check if `~/.sidekick/user.yaml` exists
2. If it exists, show current values and ask if the user wants to keep or change them
3. If missing or changing, ask for: **name**, **role**, **interests** (comma-separated)
4. Write `~/.sidekick/user.yaml`

**Via CLI wizard** (Step 8 in the full wizard):
```bash
npx @scotthamilton77/sidekick setup
```

**Non-interactive** (scripting flags):
```bash
npx @scotthamilton77/sidekick setup \
  --user-profile-name="Scott" \
  --user-profile-role="Software Architect" \
  --user-profile-interests="Sci-Fi,hiking"
```

**Manual file format:**
```yaml
# ~/.sidekick/user.yaml
name: "Your Name"
role: "Your Role"
interests:
  - "Interest 1"
  - "Interest 2"
```

### Generate Reminders from CLAUDE.md

When user asks to "generate reminders", "customize reminders from my rules", or "infuse my CLAUDE.md into reminders":

**Interactive Flow:**
1. Ask: Which reminder types? (user-prompt-submit, verify-completion, or both)
2. Ask: User-scope (~/.sidekick/) or project-scope (.sidekick/)?
3. Read the user's CLAUDE.md and AGENTS.md files
4. Show current defaults alongside suggested customizations
5. Let user review and refine before writing

**Reminder Type Purposes:**

| Type | When It Fires | Purpose |
|------|---------------|---------|
| `user-prompt-submit` | Every user message | Input processing discipline |
| `verify-completion` | Before claiming "done" | Output verification |

**Writing the Reminder:**

**CRITICAL:** Only customize `additionalContext`. Copy all other fields exactly from the source.

```yaml
# .sidekick/assets/reminders/user-prompt-submit.yaml
# Copy these fields EXACTLY from assets/sidekick/reminders/user-prompt-submit.yaml
id: user-prompt-submit
blocking: false
priority: 10
persistent: true

# THIS is what you customize:
additionalContext: |
  [Generated content based on CLAUDE.md analysis]
```

**Location:** `.sidekick/assets/reminders/` or `~/.sidekick/assets/reminders/`

## Asset Override Cascade

For prompts, reminders, and other assets:

1. `.sidekick/assets.local/` - Untracked project overrides
2. `.sidekick/assets/` - Tracked project overrides
3. `~/.sidekick/assets/` - User overrides
4. `assets/sidekick/` - Bundled defaults

## Hot-Reloading

**Most settings apply immediately.** Daemon/IPC connection settings may require a daemon restart (`npx @scotthamilton77/sidekick daemon kill && npx @scotthamilton77/sidekick daemon start`).

## Common Mistakes

| Mistake | Correct Approach |
|---------|-----------------|
| Wrap features.yaml content under `features:` | Feature names at root: `statusline:`, not `features: statusline:` |
| Assume project scope | Ask user: user-level or project-level? |
| Say "restart required" | Most changes hot-reload automatically |
| Edit YAML directly for simple changes | Use `config set` CLI — it validates inputs |

## Debugging

```bash
# View loaded config
cat ~/.sidekick/llm.yaml
cat .sidekick/features.yaml

# Enable debug logging (use .local.yaml for local overrides)
# .sidekick/core.local.yaml:
#   logging:
#     level: debug
# .sidekick/llm.local.yaml:
#   global:
#     debugDumpEnabled: true

# Check daemon logs (runtime state lives outside the repo).
# Resolves the directory that actually holds the logs, from any subdirectory.
# Run `sidekick paths` on its own to see every resolved path plus a guide to the keys.
LOGS_DIR=$(sidekick paths --field=effectiveLogsDir)

# Tail the newest log file. Logs rotate (2MB, 2 files kept) and rotation renames the
# target, so a long-running tail goes silent after a roll — re-run it to follow the new file.
tail -f "$(ls -t "$LOGS_DIR"/sidekickd.*.log | head -1)"
```

## Related skills

- **sidekick-personas** — use when changing, switching, weighting, curating, pinning, or quick-stubbing a persona, or configuring persona-specific settings.
- **sidekick-persona-craft** — use when authoring a new persona with researched quotes from source material, or enriching an existing persona YAML.
