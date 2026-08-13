# LLM Configuration Reference

**Default file:** `assets/sidekick/defaults/llm.defaults.yaml`
**Override locations:** `~/.sidekick/llm.yaml` or `.sidekick/llm.yaml`

## Structure

```yaml
defaultProfile: <profile-id>    # Which profile to use by default

profiles:                        # Primary profiles (referenced by features)
  <profile-id>:
    provider: <provider>
    model: <model-id>
    temperature: <0-2>
    maxTokens: <number>
    timeout: <1-300>             # Seconds
    timeoutMaxRetries: <0-10>
    providerAllowlist: [...]     # OpenRouter only
    providerBlocklist: [...]     # OpenRouter only

defaultFallbackProfileId: <id>   # Default fallback when none specified

fallbackProfiles:                # Used when primary fails
  <profile-id>:
    # Same structure as profiles

global:
  debugDumpEnabled: <boolean>    # Log LLM requests/responses
  emulatedProvider: <string>     # For testing
```

## Providers

| Provider | Description | API Key Required |
|----------|-------------|------------------|
| `openrouter` | Multi-model gateway | `OPENROUTER_API_KEY` |
| `claude-cli` | Use Claude Code's own models | None (uses current session) |
| `openai` | OpenAI API direct | `OPENAI_API_KEY` |
| `custom` | Custom endpoint | Varies |
| `emulator` | Testing/mocking | None |

**Setting up API keys:** See [CREDENTIALS.md](CREDENTIALS.md) for where to put keys and security best practices.

## Available Models (OpenRouter)

| Model | Input $/M | Output $/M | Context | Notes |
|-------|-----------|------------|---------|-------|
| `google/gemma-3-4b-it` | $0.05 | $0.10 | 131k | Cheapest |
| `google/gemini-2.5-flash-lite` | $0.10 | $0.40 | 1049k | Fast, large context |
| `mistralai/mistral-small-2603` | $0.15 | $0.60 | 262k | Reasoning off by default |
| `deepseek/deepseek-v3.2` | $0.27 | $0.40 | 164k | |
| `qwen/qwen3-235b-a22b-2507` | $0.09 | $0.55 | 262k | Long-form content |

## Default Profiles

| Profile | Purpose | Model |
|---------|---------|-------|
| `fast-lite` | Quick classification, summaries | gemini-2.5-flash-lite |
| `creative` | Snarky messages (short) | gemini-2.5-flash-lite (same model as `fast-lite`, higher temperature for variety) |
| `creative-long` | Resume messages (longer) | qwen3-235b |
| `cheap-fallback` | Fallback when primary fails | mistral-small-2603 (reasoning off by default) |

## Settings

| Setting | Type | Default | Description |
|---------|------|---------|-------------|
| `defaultProfile` | string | `fast-lite` | Profile used when no specific profile is requested |
| `defaultFallbackProfileId` | string | `cheap-fallback` | Fallback when a primary profile fails and no profile-specific `fallbackProfileId` is set |
| `temperature` | number | 0 | Randomness (0=deterministic, 2=maximum) |
| `maxTokens` | number | varies | Maximum output tokens |
| `timeout` | number | 15 | Request timeout in seconds |
| `timeoutMaxRetries` | number | 2 | Retry attempts on timeout |
| `reasoning` | boolean | (model default) | Toggle reasoning/thinking on supported OpenRouter models — maps to the API's `reasoning.enabled` flag. Whether reasoning is on by default varies per model (check a model's `reasoning.default_enabled` field via `GET https://openrouter.ai/api/v1/models`); none of the shipped profiles set this field because `mistral-small-2603` (used by `cheap-fallback`) already defaults reasoning off |
| `providerAllowlist` | string[] | (none) | OpenRouter only — `provider.only` allowlist (see [OpenRouter Provider Routing](#openrouter-provider-routing)) |
| `providerBlocklist` | string[] | (none) | OpenRouter only — `provider.ignore` blocklist |
| `global.debugDumpEnabled` | boolean | false | Log all LLM requests/responses |

## Fallback Resolution

When a feature requests an LLM call, the resolution order is:

1. **Primary profile** — the profile referenced by the feature (e.g. `features.session-summary.settings.llm.snarkyComment.profile`)
2. **Per-feature fallback** — if the feature defines one (e.g. `llm.snarkyComment.fallbackProfile`)
3. **Profile-specific `fallbackProfileId`** — if set on the primary profile entry
4. **`llm.defaultFallbackProfileId`** — global fallback (default: `cheap-fallback`)
5. **`llm.fallbackProfiles.<id>`** — the actual fallback profile definitions (separate map from `profiles:` so a fallback can't itself trigger another fallback)

Fallback profiles live in their own `fallbackProfiles:` map (NOT under `profiles:`) for two reasons: they have separate-vendor diversity requirements (the bundled `cheap-fallback` uses `mistralai/mistral-small-2603` instead of the Gemini family used by primary `fast-lite`), and they should not themselves be selectable as primaries.

## OpenRouter Provider Routing

OpenRouter dispatches each model to one of multiple backend providers. Use `providerAllowlist` / `providerBlocklist` (per profile) to control which:

| Field | Maps to | Behavior |
|-------|---------|----------|
| `providerAllowlist` | OpenRouter `provider.only` | Restrict to listed providers — fail if none available |
| `providerBlocklist` | OpenRouter `provider.ignore` | Skip listed providers — pick any other |

Reference: <https://openrouter.ai/docs/guides/routing/provider-selection>

```yaml
# .sidekick/llm.yaml
profiles:
  example-with-routing:
    provider: openrouter
    model: openai/gpt-oss-20b
    temperature: 0.7
    maxTokens: 1000
    providerAllowlist:        # Only use these providers
      - deepinfra/fp4
      - groq
    providerBlocklist:        # Never use these providers
      - azure
```

Common model-specific allowlists (legacy reference):

| Model | Suggested allowlist |
|-------|---------------------|
| `google/gemma-3-12b-it` | `deepinfra/bf16` |
| `google/gemma-3-27b-it` | `nebius/fp8`, `deepinfra/fp8` |
| `openai/gpt-oss-20b` | `deepinfra/fp4`, `groq` |

## Local Overrides (llm.local.yaml)

For local-only changes that are not tracked in git, create `.sidekick/llm.local.yaml`:

```yaml
# .sidekick/llm.local.yaml
defaultProfile: creative

global:
  debugDumpEnabled: true
```

## Full Override (llm.yaml)

Copy `assets/sidekick/defaults/llm.defaults.yaml` to `.sidekick/llm.yaml` and modify.
