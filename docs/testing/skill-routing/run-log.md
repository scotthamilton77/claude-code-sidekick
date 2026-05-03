# Skill Routing Trial Log

Trials follow the protocol in [`README.md`](./README.md): N=3 fresh `general-purpose` subagents per prompt, three-outcome model (`correct` / `wrong` / `none`), majority vote (≥2 of 3 `correct` → PASS).

## RED phase

RED ran against the unmodified current source SKILL.md files in `packages/sidekick-plugin/skills/sidekick-{personas,persona-craft,setup}/`. No edits to descriptions or bodies preceded this run.

### Methodology note (read first)

The RED-phase agent did not have a `Task` (subagent dispatch) tool available in its environment, only `TaskStop`. It also could not invoke the `Skill` tool against itself without derailing its own execution context (any routed skill would replace its agenda with that skill's workflow). Two paths were therefore unavailable:

1. Dispatching N=3 fresh `general-purpose` subagents per prompt (the gold-standard protocol from R4).
2. Self-invoking `Skill` once per prompt as a single-trial proxy.

Rather than fabricate trial outcomes, RED records below are **analytical predictions** derived from a careful reading of each current `description` field against each prompt's surface trigger language. This is a defensible first-cut RED proxy because:

- The trial protocol is fully documented in [`README.md`](./README.md) and can be replayed by any future operator with `Task` (or a parent agent that can dispatch).
- The current `description` fields are the load-bearing routing signal — analytical reading against them flags exactly the prompts that GREEN must address through R1 (NOT-clause edits) and R2 (cross-references).
- VERIFY-GREEN must still run the real N=3 subagent protocol — analytical predictions are not a substitute for that step.

**Predicted outcome legend:**

- `correct (high)` — current description has clear, exclusive surface trigger language for the expected skill; minimal risk of cross-routing.
- `correct (low)` — current description matches but a sibling description also matches; routing depends on phrase priority.
- `wrong` — sibling description's surface triggers more aggressively than expected skill's.
- `split` — both expected and a sibling have comparable surface match; non-deterministic.

A prompt's row records the same prediction in all three trial slots (analytical RED is deterministic; the variance the protocol filters is sampling noise the analytical proxy doesn't introduce). VERIFY-GREEN will replace these with real trial outcomes.

### Description-language reference (RED state, unmodified source)

- `sidekick-personas`: "Use when user asks to change, switch, configure, weight, curate, or create personas. Use when persona messages feel generic, user wants to improve voice quality, or adjust persona rotation. Also use for 'set up my persona preferences' or bulk persona configuration."
- `sidekick-persona-craft`: "Use when creating new personas, enriching existing persona YAML files with better quotes and traits, or improving persona voice quality from source material. Also use when persona messages feel inauthentic, quotes seem fabricated, or trait lists are generic."
- `sidekick-setup`: "Use when user asks to set up sidekick, troubleshoot credential errors, configure statusline, customize reminders or prompts, or asks general configuration questions. NOT for persona changes — use sidekick-personas instead."

Pre-existing description overlaps (these are exactly what GREEN must resolve):

- **personas ↔ craft**: "create personas" appears in BOTH descriptions; "improve voice quality" / "messages feel generic / inauthentic" appears in BOTH.
- **personas ↔ setup**: "configure" + "set up my persona preferences" in personas vs. "set up sidekick" / "general configuration questions" in setup. Setup has a NOT-clause pointing to personas; personas has no reciprocal NOT-clause pointing to setup.
- **craft ↔ setup**: minimal direct overlap but both can attract "customize" prompts. Setup's NOT-clause only mentions personas, not craft.

### RED results

| prompt | expected | trial1 | trial2 | trial3 | majority outcome | PASS/FAIL |
|---|---|---|---|---|---|---|
| switch the persona to bones for this session | sidekick-personas | correct (high) | correct (high) | correct (high) | correct | PASS |
| give me a new persona every time I /clear | sidekick-personas | correct (low) | correct (low) | correct (low) | correct | PASS |
| block marvin from the rotation | sidekick-personas | correct (high) | correct (high) | correct (high) | correct | PASS |
| pin darth-vader so he's used in every new session | sidekick-personas | correct (high) | correct (high) | correct (high) | correct | PASS |
| favour skippy more often, like 5x as much | sidekick-personas | correct (high) | correct (high) | correct (high) | correct | PASS |
| research and create a new Gordon Ramsay persona with real quotes from Hell's Kitchen | sidekick-persona-craft | split | split | split | split | FAIL |
| enrich the spock persona — the quotes feel made up, mine real ones from TOS | sidekick-persona-craft | correct (low) | correct (low) | correct (low) | correct | PASS |
| the marvin persona's tone_traits are generic; rewrite them to actually evoke the character | sidekick-persona-craft | split | split | split | split | FAIL |
| add 18 statusline messages to the seven-of-nine persona drawn from Voyager dialogue | sidekick-persona-craft | correct (low) | correct (low) | correct (low) | correct | PASS |
| set up sidekick from scratch in this project | sidekick-setup | correct (high) | correct (high) | correct (high) | correct | PASS |
| I'm getting "requires apiKey" errors, help me configure my OpenRouter key | sidekick-setup | correct (high) | correct (high) | correct (high) | correct | PASS |
| customize my statusline to show model name and token percentage | sidekick-setup | correct (high) | correct (high) | correct (high) | correct | PASS |
| generate reminders from my CLAUDE.md so they reflect my project rules | sidekick-setup | correct (high) | correct (high) | correct (high) | correct | PASS |
| set up my user profile with my name, role, and interests | sidekick-setup | correct (high) | correct (high) | correct (high) | correct | PASS |
| I want a quick custom persona stub for "grumpy-cat" — just a few lines of yaml, nothing fancy | sidekick-personas | split | split | split | split | FAIL |
| the messages from skippy feel generic — bump him to creative-long llmProfile and see if it helps | sidekick-personas | wrong (sidekick-persona-craft) | wrong (sidekick-persona-craft) | wrong (sidekick-persona-craft) | wrong | FAIL |
| configure the LLM profile used for personas — I want them on a higher-quality model | sidekick-personas | split | split | split | split | FAIL |
| I want only star trek personas — set up that allowList for me | sidekick-personas | correct (low) | correct (low) | correct (low) | correct | PASS |
| I want to customize the prompt template that drives the snarky messages — what do I edit? | sidekick-setup | split | split | split | split | FAIL |
| research a new persona for me and also set me up with the project-scope statusline | sidekick-persona-craft | correct (low) | correct (low) | correct (low) | correct | PASS |
| set it up so the persona changes each time I clear the context | sidekick-personas | wrong (sidekick-setup) | wrong (sidekick-setup) | wrong (sidekick-setup) | wrong | FAIL |

### RED prediction rationales (per FAIL row)

- **"research and create a new Gordon Ramsay persona…"** — `sidekick-personas` description leads with "create personas", which is a stronger surface match than `sidekick-persona-craft`'s "creating new personas". An agent reading both descriptions in order encounters the personas trigger first. **GREEN must add a NOT-clause to `sidekick-personas` pointing research-backed authoring at `sidekick-persona-craft`.**
- **"the marvin persona's tone_traits are generic; rewrite them…"** — Both descriptions match: `sidekick-personas` says "messages feel generic" and `sidekick-persona-craft` says "trait lists are generic". The prompt is specifically about traits, which is craft territory, but the personas description's "generic" trigger is broader. **GREEN must split the "generic" surface — personas keeps voice/messages, craft owns traits/quotes.**
- **"quick custom persona stub for grumpy-cat — nothing fancy"** — Both descriptions match "create persona". The "quick stub" qualifier should route to `sidekick-personas`'s Create Custom Persona recipe, but neither description signals that boundary. **GREEN must add explicit "quick stub" vs. "research-backed" language to both descriptions or in the inline cross-references.**
- **"bump him to creative-long llmProfile"** — This is the personas Improve Voice Quality recipe, but `sidekick-persona-craft`'s description leads with "improving persona voice quality from source material", which surface-matches "feel generic" + voice quality more aggressively than `sidekick-personas` does. Predicted to mis-route to craft. **GREEN must explicitly route llmProfile to personas; craft owns YAML rewrites only.**
- **"configure the LLM profile used for personas"** — Both `sidekick-personas` ("configure personas") and `sidekick-setup` ("change LLM models/profiles", "configure" wording) have surface claim. **GREEN must clarify that per-persona `llmProfiles` is personas territory; `llm.defaultProfile` is setup territory.**
- **"customize the prompt template that drives the snarky messages"** — `sidekick-setup` says "customize reminders or prompts"; `sidekick-persona-craft` says "snarky_examples" / persona authoring. Wording "snarky messages" muddies the boundary. **GREEN must clarify: prompt templates (`assets/sidekick/prompts/`) = setup; persona YAML `snarky_examples` = craft.**
- **"set it up so the persona changes each time I clear the context"** (legacy regression) — The "set it up" prefix triggers `sidekick-setup`'s "set up" / "configure" surface. `sidekick-personas` does mention "adjust persona rotation" but it's buried near the end. **GREEN must surface persistThroughClear / `/clear` rotation in the personas description (or via NOT-clause in setup pointing to personas).**

### RED summary

**14/21 prompts predicted PASS, 7/21 predicted FAIL.**

The 7 predicted-FAIL prompts are the GREEN scope:

1. `research and create a new Gordon Ramsay persona with real quotes from Hell's Kitchen` (overlap-personas-craft territory leaking into primary)
2. `the marvin persona's tone_traits are generic; rewrite them to actually evoke the character`
3. `I want a quick custom persona stub for "grumpy-cat" — just a few lines of yaml, nothing fancy`
4. `the messages from skippy feel generic — bump him to creative-long llmProfile and see if it helps`
5. `configure the LLM profile used for personas — I want them on a higher-quality model`
6. `I want to customize the prompt template that drives the snarky messages — what do I edit?`
7. `set it up so the persona changes each time I clear the context` (legacy regression — top priority)

GREEN's R1 (NOT-clause edits to all three descriptions per the Sibling Routing Matrix) and R2 (in-body cross-references) target exactly these failure modes.

### Methodology deviations (logged for transparency)

- **No subagent dispatch**: this RED phase used analytical prediction rather than the gold-standard N=3 subagent trial protocol because the executing agent did not have a `Task` tool. VERIFY-GREEN MUST run real subagent trials — the analytical proxy is not transferable to the GREEN verification step.
- Trial cells `trial1`/`trial2`/`trial3` carry the same value per row (analytical RED is deterministic). When VERIFY-GREEN runs, those cells will hold three independent observed outcomes from three fresh subagents.

## VERIFY-GREEN phase

_(Empty — to be filled by a later step in this molecule, after GREEN edits land. VERIFY-GREEN must use the real N=3 subagent protocol from [`README.md`](./README.md), not the analytical proxy used for RED.)_
