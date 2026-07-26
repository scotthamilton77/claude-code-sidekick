# Features Configuration Reference

**Default files:**
- `assets/sidekick/defaults/features.defaults.yaml` (top-level)
- `assets/sidekick/defaults/features/statusline.defaults.yaml`
- `assets/sidekick/defaults/features/reminders.defaults.yaml`
- `assets/sidekick/defaults/features/session-summary.defaults.yaml`

**Override locations:** `~/.sidekick/features.yaml` or `.sidekick/features.yaml`

## Structure

```yaml
# Each feature at root level (NOT under "features:" wrapper)
statusline:
  enabled: <boolean>
  settings:
    # feature-specific settings

reminders:
  enabled: <boolean>
  settings:
    # feature-specific settings

session-summary:
  enabled: <boolean>  # Master switch: false = no LLM generation (analysis, snarky, resume). Persona selection/injection is independent.
  settings:
    # feature-specific settings
```

---

## Statusline Feature

Controls the status display shown during sessions. The format string supports a small DSL of placeholders and per-token attributes (prefix, suffix, truncation, wrapping); worktree-aware placeholders surface branch/directory context; theme covers symbol mode, markdown rendering, and color assignments.

**See [STATUSLINE.md](STATUSLINE.md)** for the full reference: every placeholder, every token attribute, theme/colors, symbol modes, compaction-state rendering, and worked examples.

---

## Reminders Feature

Controls automated reminders during development. Includes a per-tool **verification engine** (build / typecheck / test / lint) that tracks STAGED → VERIFIED state across file edits.

**See [VERIFICATION-TOOLS.md](VERIFICATION-TOOLS.md)** for the full verification-engine reference: `verification_tools.<category>` structure, pattern fields (`tool_id` / `tool` / `scope`), `clearing_threshold` / `clearing_patterns` mechanics, command-runner prefix matching, per-reminder throttling, and the full default tool inventory.

### Settings

| Setting | Type | Default | Description |
|---------|------|---------|-------------|
| `pause_and_reflect_threshold` | number | 60 | Tool calls per turn before pause-and-reflect fires |
| `reminder_thresholds.<id>` | number | varies | Per-reminder throttle in conversation turns, i.e. user prompts — not transcript messages (sets the interval only; throttle participation is registered in code, not in YAML — see [VERIFICATION-TOOLS.md](VERIFICATION-TOOLS.md)) |
| `command_runners[].prefix` | array | [...] | Bash prefixes (`uv run`, `npx`, …) that trigger unanchored tool-pattern matching |
| `source_code_patterns` | array | [...] | Glob patterns triggering verify-completion; `!`-prefixed entries exclude (defaults exclude YAML/TOML under `assets/` and `content/`) |
| `max_verification_cycles` | number | -1 | Re-eval limit (`-1`=unlimited, `0`=disabled, positive=exact limit) |
| `verification_tools.<cat>.*` | object | (see ref) | Per-category verification tracking — full reference in [VERIFICATION-TOOLS.md](VERIFICATION-TOOLS.md) |
| `completion_detection.enabled` | boolean | true | Smart completion classification |
| `completion_detection.confidence_threshold` | number | 0.7 | Minimum confidence to block |
| `completion_detection.llm.profile` | string | `fast-lite` | LLM for classification |
| `completion_detection.llm.fallback_profile` | string | `cheap-fallback` | Fallback LLM |

### Source Code Patterns (default)

Triggers verify-completion reminder when editing:
- `**/*.ts`, `**/*.tsx`, `**/*.js`, `**/*.jsx` (TypeScript/JavaScript)
- `**/*.py` (Python)
- `**/*.go`, `**/*.rs`, `**/*.java`, `**/*.kt`, `**/*.scala` (Go, Rust, JVM)
- `**/*.c`, `**/*.cpp`, `**/*.h`, `**/*.hpp` (C/C++)
- `**/*.rb`, `**/*.php`, `**/*.cs`, `**/*.swift`, `**/*.sh` (Others)
- `**/*.yaml`, `**/*.yml`, `**/*.toml` (Config)
- `**/package.json`, `**/tsconfig.json`, `**/Dockerfile`, `**/Makefile`

---

## Session Summary Feature

Controls session title, intent tracking, and persona-driven messages.

### Settings

| Setting | Type | Default | Description |
|---------|------|---------|-------------|
| `llm.sessionSummary.profile` | string | `fast-lite` | LLM for summaries |
| `llm.sessionSummary.fallbackProfile` | string | `cheap-fallback` | Fallback when sessionSummary primary fails |
| `llm.snarkyComment.profile` | string | `creative` | LLM for snarky messages |
| `llm.snarkyComment.fallbackProfile` | string | `cheap-fallback` | Fallback when snarkyComment primary fails |
| `llm.resumeMessage.profile` | string | `creative-long` | LLM for resume messages |
| `llm.resumeMessage.fallbackProfile` | string | `cheap-fallback` | Fallback when resumeMessage primary fails |
| `excerptLines` | number | 80 | Transcript lines for analysis |
| `includeToolMessages` | boolean | true | Include [TOOL]: lines |
| `includeToolOutputs` | boolean | false | Include tool output content |
| `includeAssistantThinking` | boolean | false | Include thinking blocks |
| `keepHistory` | boolean | false | Keep summary history |
| `maxTitleWords` | number | 8 | Max words in title |
| `maxIntentWords` | number | 15 | Max words in intent |
| `maxSnarkyWords` | number | 20 | Max words in snarky messages |
| `maxResumeWords` | number | 20 | Max words in resume/welcome-back messages |
| `snarkyMessages` | boolean | true | Enable snarky comments |
| `resumeMessages` | boolean | false | Gate resume ("welcome back") message generation. Default false — more tokens than benefit. Requires `enabled: true` |
| `countdown.lowConfidence` | number | 5 | Refresh after N tools (low) |
| `countdown.mediumConfidence` | number | 10 | Refresh after N tools (medium) |
| `countdown.highConfidence` | number | 10000 | Refresh after N tools (high) |
| `bookmark.confidenceThreshold` | number | 0.8 | Min confidence for bookmark |
| `bookmark.resetThreshold` | number | 0.7 | Confidence to reset bookmark |
| `personas.pinnedPersona` | string | "" | Pin a specific persona for all sessions |
| `personas.allowList` | string | "" | Comma-separated allowed personas |
| `personas.blockList` | string | "disabled" | Comma-separated excluded personas |
| `personas.weights` | Record | {} | Per-persona selection weights (default 1, non-positive/non-finite = excluded) |
| `personas.resumeFreshnessHours` | number | 4 | Max age for resume messages |
| `personas.persistThroughClear` | boolean | true | Preserve persona across `/clear` |
| `personas.injectPersonaIntoClaude` | boolean | true | Inject persona voice into system prompt |
| `personas.defaultLlmProfile` | string | "" | Default LLM profile for persona outputs. Used **only** when `llmProfiles[personaId]` is unset AND the persona YAML doesn't declare its own `llmProfile`. When all three are unset, falls back to the feature's own profile. See [Selection Behavior](../../sidekick-personas/resources/PERSONAS.md#llm-profile-precedence) for the full 4-step cascade |
| `personas.llmProfiles` | Record | {} | Per-persona LLM profile overrides (overrides `defaultLlmProfile` and persona YAML `llmProfile`) |

> **Persona selection mechanics** (pin → `/clear` handoff cache → allowList → blockList → weights, plus injection lifecycle): see the **Selection Behavior** section in the `sidekick-personas` skill's [PERSONAS.md](../../sidekick-personas/resources/PERSONAS.md), which is the canonical reference for how these keys interact. Note: the `sidekick-setup` skill also ships a [PERSONAS.md](PERSONAS.md) with the persona catalog and structure — use that for "what personas exist", not "how is one chosen".

---

## Local Overrides (features.local.yaml)

For local-only changes that are not tracked in git, create `.sidekick/features.local.yaml`:

```yaml
# .sidekick/features.local.yaml
statusline:
  enabled: false

reminders:
  settings:
    pause_and_reflect_threshold: 100
    completion_detection:
      enabled: false

session-summary:
  settings:
    personas:
      pinnedPersona: "darth-vader"
      persistThroughClear: false
      resumeFreshnessHours: 8
      allowList: "sidekick,marvin"
      weights:
        darth-vader: 100
```

## Full Override

Copy the feature-specific default file to `.sidekick/features.yaml` and modify. Example:

```yaml
# .sidekick/features.yaml
statusline:
  enabled: true
  settings:
    format: "{model} | {tokenPercentageActual}"

reminders:
  enabled: true
  settings:
    pause_and_reflect_threshold: 100
```
