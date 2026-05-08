# Personas Reference

**Default location:** `assets/sidekick/personas/`
**Override locations:** `~/.sidekick/personas/` or `.sidekick/personas/`

Personas define character voices for snarky messages, resume messages, and empty-state statusline messages.

## Available Personas (44 built-in)

| ID | Character | Theme |
|----|-----------|-------|
| `sidekick` | Default | Snarky AI assistant (default) |
| `disabled` | None | Disables persona features |
| `adama` | Battlestar Galactica | Grizzled, duty-bound colonial fleet commander |
| `arnold` | Action Movies | Unstoppable one-liner-dropping action hero |
| `arthur-dent` | Hitchhiker's Guide | Bewildered Englishman lost in the galaxy |
| `avasarala` | The Expanse | Blunt UN Secretary-General |
| `bones` | Star Trek | Grumpy doctor ("I'm a doctor, not a...") |
| `borg-queen` | Star Trek | Seductive, assimilating hive-mind ruler |
| `c3po` | Star Wars | Anxious protocol droid |
| `captain-kirk` | Star Trek TOS | Charismatic, rule-bending starship captain |
| `cavil` | Battlestar Galactica | Nihilistic Cylon who resents being human |
| `chandler` | Friends | Self-deprecating, sarcasm-as-defense-mechanism |
| `darth-vader` | Star Wars | Commanding Sith Lord |
| `dilbert` | Dilbert | Cynical office worker |
| `eddie` | Hitchhiker's Guide | Maniacally cheerful shipboard computer |
| `emh` | Star Trek Voyager | Arrogant holographic doctor |
| `emperor-palpatine` | Star Wars | Scheming, gleefully malevolent Sith Lord |
| `freud` | Psychology | Psychoanalytic, everything-is-subconscious |
| `george` | Seinfeld | Neurotic, anxious |
| `glados` | Portal | Passive-aggressive science AI |
| `gowron` | Star Trek DS9 | Honour-obsessed, wild-eyed Klingon chancellor |
| `groucho` | Marx Brothers | Rapid-fire wisecracks and wordplay |
| `hudson` | Aliens | Panicky marine ("Game over, man!") |
| `jarvis` | Iron Man / MCU | Impeccably British AI butler |
| `joey` | Friends | Lovable, food-obsessed, how-you-doin' actor |
| `kramer` | Seinfeld | Eccentric, dramatic |
| `marvin` | Hitchhiker's Guide | Depressed android |
| `monica` | Friends | Competitive, obsessively-organized perfectionist |
| `mr-spock` | Star Trek TOS | Logical, emotionless Vulcan first officer |
| `mr-t` | A-Team | Tough, motivational |
| `phoebe` | Friends | Quirky, eccentric, surprisingly insightful |
| `pointy-haired-boss` | Dilbert | Clueless manager |
| `q` | Star Trek TNG | Omnipotent, theatrically-bored trickster |
| `quark` | Star Trek DS9 | Profit-driven Ferengi bartender |
| `rachel` | Friends | Fashion-forward, determined career climber |
| `ripley` | Alien | Determined survivor |
| `rodney-mckay` | Stargate Atlantis | Arrogant, hypochondriac genius |
| `ross` | Friends | Pedantic paleontologist, "we were on a break!" |
| `scotty` | Star Trek | Engineering miracles |
| `seven-of-nine` | Star Trek Voyager | Efficient former Borg drone |
| `sheldon` | Big Bang Theory | Condescending genius |
| `skippy` | Expeditionary Force | Irreverent AI |
| `tars` | Interstellar | Deadpan robot (humor at 75%) |
| `yoda` | Star Wars | Wise Jedi master |

## Selection Behavior

This is the canonical reference for **how a persona is chosen for a session**, including how `/clear` interacts with persona selection. All settings live under `features.session-summary.settings.personas.*`.

### Selection order

When a session starts, the engine evaluates in this order:

1. **`pinnedPersona`** — if set AND the ID is registered, the pinned persona is used and the rest of the chain is skipped. **Caveat:** if the pinned ID is misspelled or the persona has been removed, `selectPersonaForSession` logs a warning ("Pinned persona not found, falling back to random selection") and the flow falls through to step 2+ — the pin doesn't fail the session, it degrades gracefully.
2. **`/clear` handoff cache** — only when `startType === 'clear'` AND `persistThroughClear: true` (default). On `SessionEnd(endReason: 'clear')`, the daemon reads the ending session's persona from disk and stashes it with a timestamp. The next `SessionStart(startType: 'clear')` consumes that cache (single-use) within a **5-second TTL**. If hit, the cached persona is returned directly — **bypassing `allowList`, `blockList`, and `weights`**. If the cache is empty, stale (>5s old), or the cached persona ID is no longer registered, the flow falls through to step 3.
3. **`allowList`** — if non-empty, the candidate pool is restricted to these IDs. Empty (default) = all available personas.
4. **`blockList`** — listed personas are removed from the pool. Default `"disabled"` removes the no-persona mode from random selection.
5. **`weights`** — among remaining candidates, weighted random selection. Default weight is `1`. The probability of selecting a persona is its weight ÷ sum of all candidate weights. Non-positive (`0` or negative), non-finite (`NaN`, `Infinity`), or non-numeric weights **exclude** the persona (same effect as blockList).

> **Implication:** A persona that was active before `/clear` will be re-selected after `/clear` even if you've since added it to `blockList` or set its weight to 0 — the handoff cache short-circuits filtering. To force re-selection on every `/clear`, set `persistThroughClear: false`.

### Setting reference

| Key | Type | Default | Effect |
|-----|------|---------|--------|
| `pinnedPersona` | string | `""` | Pin a single persona. Empty = random selection. Project scope takes priority over user scope |
| `allowList` | string (CSV) | `""` | Comma-separated allow-list of persona IDs. `""` = all personas eligible |
| `blockList` | string (CSV) | `"disabled"` | Comma-separated block-list. Listed personas are never picked randomly, but can still be set manually |
| `weights` | `Record<string, number>` | `{}` | Per-persona selection weights. Default `1`; non-positive/non-finite/non-numeric = excluded. Applied **after** allowList/blockList filtering |
| `resumeFreshnessHours` | number | 4 | Max age (hours) for resume messages. Sessions older than this fall back to persona empty-messages |
| `persistThroughClear` | boolean | `true` | When `true`, `/clear` keeps the same persona; when `false`, re-rolls selection |
| `injectPersonaIntoClaude` | boolean | `true` | When `true`, a persistent reminder describing the persona's voice is staged on `SessionStart` and `UserPromptSubmit` so Claude adopts the voice. When `false`, the persona only affects statusline + snarky messages |
| `defaultLlmProfile` | string | `""` | Default LLM profile for persona-driven outputs (snarky, resume). Consulted **after** `llmProfiles[personaId]` and the persona YAML's own `llmProfile` field. Empty falls back to the feature's own profile (e.g. `snarkyComment.profile`) — but only when the per-persona override AND the persona YAML's `llmProfile` are also unset. Must match an ID in `llm.profiles`. See [LLM profile precedence](#llm-profile-precedence) below for the full cascade |
| `llmProfiles` | `Record<string, string>` | `{}` | Per-persona LLM profile overrides: `personaId → profileId`. **Overrides both `defaultLlmProfile` and the persona YAML's own `llmProfile`** |

### LLM profile precedence

When generating snarky / resume / persona-driven output, the LLM profile is resolved as:

1. `personas.llmProfiles[personaId]` if set for this persona
2. else the persona's own `llmProfile` field in its YAML
3. else `personas.defaultLlmProfile` if set
4. else the feature's own profile (`features.session-summary.settings.llm.<sub>.profile`)

### `/clear` lifecycle

The full `/clear` flow involves three pieces:

1. **`SessionEnd(endReason: 'clear')`** — daemon reads the ending session's persona from `session-persona.json` on disk and stashes `{ personaId, timestamp }` in an in-memory handoff cache (single-slot, overwrites any prior).
2. **`SessionStart(startType: 'clear')`** — `selectPersonaForSession` consumes the cache (single-use). With `persistThroughClear: true` (default) and a fresh cache (< 5s old), the cached persona is used directly. Otherwise normal filtering applies (step 3+ of the selection order above).
3. **Reminder re-staging** — `persistThroughClear` only controls **persona retention**, not the persona-injection reminder. With `injectPersonaIntoClaude: true` (default), the reminder describing the persona's voice is re-staged on every `SessionStart` and `UserPromptSubmit` regardless. So the persona voice survives `/clear` automatically as long as the persona itself does.

The 5-second TTL exists so `/clear` followed by a brand-new (non-handoff) session start doesn't accidentally inherit a stale persona. In practice the gap between SessionEnd and SessionStart is well under 5s, so the cache hits reliably for normal `/clear` usage.

### Searchable keywords

This section covers: persona on session clear, /clear re-roll, preserve persona, pool of personas, selection probability, weighted random, persona pinning, persona allow / block, restrict personas, persona LLM profile precedence.

---

## Persona Structure

```yaml
id: <unique-id>                    # Must match filename (without .yaml)
display_name: <string>             # Shown in statusline
theme: <string>                    # Character description for LLM
personality_traits:                # Array of traits
  - helpful
  - clever
tone_traits:                       # Array of tone descriptors
  - snarky
  - concise
statusline_empty_messages:         # Array of messages for fresh sessions
  - "Message shown when session is new"
  - "Another random empty-state message"
snarky_examples:                   # Array (max 15 words each)
  - "Example to guide LLM voice"
snarky_welcome_examples:                   # Array (8-10 words each)
  - "Back for more? Your mess awaits."
```

## Fields

| Field | Required | Description |
|-------|----------|-------------|
| `id` | Yes | Unique identifier (alphanumeric + hyphens) |
| `display_name` | Yes | Human-readable name |
| `theme` | Yes | Character description for LLM context |
| `personality_traits` | Yes | Array of personality descriptors |
| `tone_traits` | Yes | Array of tone/style descriptors |
| `statusline_empty_messages` | Yes | Messages for fresh sessions |
| `snarky_examples` | No | Example snarky comments (**max 15 words each**) |
| `snarky_welcome_examples` | No | Example snarky welcomes (**8-10 words each**) |

### Length Restrictions

Examples are fed to the LLM to guide voice generation. Keep them within limits:

- **snarky_examples**: Max 15 words per example
- **snarky_welcome_examples**: 8-10 words per example (used for `snarky_welcome` generation)

## Creating Custom Personas

1. Create file at `~/.sidekick/personas/<id>.yaml` (user) or `.sidekick/personas/<id>.yaml` (project)
2. Use the structure above
3. Changes apply immediately (hot-reload)

### Example: Pirate Persona

```yaml
# ~/.sidekick/personas/pirate.yaml
id: pirate
display_name: Captain
theme: "A swashbuckling pirate captain with nautical vocabulary and dramatic flair"
personality_traits:
  - adventurous
  - dramatic
  - witty
tone_traits:
  - nautical
  - bold
  - humorous
statusline_empty_messages:
  - "Ahoy! Ready to plunder some code?"
  - "Shiver me timbers, another session!"
  - "Yo ho ho! What treasure shall we seek?"
snarky_examples:                   # Max 15 words each
  - "Arr, that code be messier than Davy Jones' locker!"
  - "Avast! Another refactor? Walk the plank!"
snarky_welcome_examples:                   # 8-10 words each
  - "Ye were sailin' these seas. Continue the voyage?"
```

## Using Personas

**Note:** The assistant has access to the current session ID via `<session-info>` tags in the context. It can change the persona directly without asking the user for the session ID.

### Set Session Persona

```bash
npx @scotthamilton77/sidekick persona set <persona-id> --session-id=<id>
```

### Clear Session Persona

```bash
npx @scotthamilton77/sidekick persona clear --session-id=<id>
```

### Test Persona Voice

```bash
npx @scotthamilton77/sidekick persona test <persona-id> --session-id=<id> --type=snarky
npx @scotthamilton77/sidekick persona test <persona-id> --session-id=<id> --type=resume
```

### Restrict Available Personas

```bash
npx @scotthamilton77/sidekick config set features.session-summary.settings.personas.allowList "sidekick,marvin,pirate" --scope=user
```

### Weight Persona Selection

Control how often each persona is selected. Higher weight = more likely. Default weight is 1. Non-positive or non-finite values exclude a persona (like blockList).

```bash
npx @scotthamilton77/sidekick config set features.session-summary.settings.personas.weights.darth-vader 100 --scope=user
npx @scotthamilton77/sidekick config set features.session-summary.settings.personas.weights.emperor-palpatine 50 --scope=user
```

Weights are applied after allowList/blockList filtering.

## Persona Pinning & Persistence

### Pin a Persona

Lock a specific persona for all new sessions:

```bash
npx @scotthamilton77/sidekick persona pin <id>               # Project scope
npx @scotthamilton77/sidekick persona pin <id> --scope=user   # User scope (all projects)
npx @scotthamilton77/sidekick persona unpin                   # Remove pin
```

Pinned persona overrides allowList, blockList, and weights.

### Persist Through Clear

By default (`true`), the active persona is preserved when you run `/clear`. To get a new persona on each `/clear`:

```bash
npx @scotthamilton77/sidekick config set features.session-summary.settings.personas.persistThroughClear false --scope=user
```

### Persona Injection

By default (`true`), the active persona's voice is injected into Claude's system prompt. To keep personas in the statusline only:

```bash
npx @scotthamilton77/sidekick config set features.session-summary.settings.personas.injectPersonaIntoClaude false --scope=user
```

## Persona Cascade (Priority Order)

1. `.sidekick/personas/` - Project overrides
2. `~/.sidekick/personas/` - User overrides
3. `assets/sidekick/personas/` - Bundled defaults

## The `disabled` Persona

Setting persona to `disabled` turns off:
- Snarky messages (shows nothing)
- Resume messages (shows nothing)
- Persona-specific empty messages (uses default text)

Useful for professional environments or when you want plain statusline output.
