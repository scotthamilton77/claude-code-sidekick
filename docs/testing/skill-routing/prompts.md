# Skill Routing — Representative Prompts

This table is the test surface for routing the three sidekick plugin skills:

- `sidekick-personas` — change/switch/weight/curate/pin/clear-rotation, voice quality of existing personas, quick-stub custom personas
- `sidekick-persona-craft` — research-backed authoring of new personas, enriching existing YAML with source-accurate quotes/traits
- `sidekick-setup` — initial setup, API keys, statusline, reminders, prompt templates, user profile, general configuration

Categories:

- `primary-personas`, `primary-persona-craft`, `primary-setup` — primary intent prompts (≥3 per skill).
- `overlap-personas-craft`, `overlap-personas-setup`, `overlap-craft-setup` — pairwise-overlap prompts (≥2 per pair).
- `legacy-regression` — replays the original failing prompt that motivated the bead.

| category | prompt | expected skill | rationale |
|---|---|---|---|
| primary-personas | switch the persona to bones for this session | sidekick-personas | Direct "switch persona to X" matches Switch Persona recipe; session-level operation. |
| primary-personas | give me a new persona every time I /clear | sidekick-personas | Persist-Through-Clear recipe — toggles `persistThroughClear` to false. Pure rotation behaviour, no setup. |
| primary-personas | block marvin from the rotation | sidekick-personas | Curate the Pool — adds to blockList. Pure persona pool curation. |
| primary-personas | pin darth-vader so he's used in every new session | sidekick-personas | Pin Persona recipe — sets pinnedPersona at user/project scope. |
| primary-personas | favour skippy more often, like 5x as much | sidekick-personas | Weight the Pool — sets weights.skippy to a higher ratio. |
| primary-persona-craft | research and create a new Gordon Ramsay persona with real quotes from Hell's Kitchen | sidekick-persona-craft | Research-backed authoring — needs Phase 1 web search + 18-20 statusline messages from source material. |
| primary-persona-craft | enrich the spock persona — the quotes feel made up, mine real ones from TOS | sidekick-persona-craft | Enrichment path — read existing YAML, research, replace fabricated quotes with adapted source quotes. |
| primary-persona-craft | the marvin persona's tone_traits are generic; rewrite them to actually evoke the character | sidekick-persona-craft | Trait quality is craft territory — compound-hyphenated descriptors of delivery, not generic adjectives. |
| primary-persona-craft | add 18 statusline messages to the seven-of-nine persona drawn from Voyager dialogue | sidekick-persona-craft | Source-accurate adaptation of statusline_empty_messages — exactly the Phase 2 authoring loop. |
| primary-setup | set up sidekick from scratch in this project | sidekick-setup | Initial setup — runs doctor then setup wizard. No persona work. |
| primary-setup | I'm getting "requires apiKey" errors, help me configure my OpenRouter key | sidekick-setup | Credential troubleshooting — Step 2 of Setup Workflow, writes `.env`. |
| primary-setup | customize my statusline to show model name and token percentage | sidekick-setup | Customize Statusline recipe — edits `features.yaml` statusline format. |
| primary-setup | generate reminders from my CLAUDE.md so they reflect my project rules | sidekick-setup | Generate Reminders from CLAUDE.md flow — writes `additionalContext` for user-prompt-submit / verify-completion reminders. |
| primary-setup | set up my user profile with my name, role, and interests | sidekick-setup | Configure User Profile — writes `~/.sidekick/user.yaml`. |
| overlap-personas-craft | I want a quick custom persona stub for "grumpy-cat" — just a few lines of yaml, nothing fancy | sidekick-personas | Quick-stub custom persona is the Create Custom Persona recipe in sidekick-personas; research-backed authoring is sidekick-persona-craft. The "quick" / "nothing fancy" framing is the boundary signal. |
| overlap-personas-craft | the messages from skippy feel generic — bump him to creative-long llmProfile and see if it helps | sidekick-personas | Improve Voice Quality recipe in sidekick-personas (per-persona LLM profile override). NOT a YAML rewrite — no quote/trait authoring. |
| overlap-personas-setup | configure the LLM profile used for personas — I want them on a higher-quality model | sidekick-personas | Per-persona LLM profile is `features.session-summary.settings.personas.llmProfiles` — owned by sidekick-personas (Improve Voice Quality recipe). sidekick-setup owns the GLOBAL `llm.defaultProfile`, which is different. |
| overlap-personas-setup | I want only star trek personas — set up that allowList for me | sidekick-personas | "set up" is incidental wording; the actual operation is curating allowList — Curate the Pool recipe. sidekick-setup is the wrong target. |
| overlap-craft-setup | I want to customize the prompt template that drives the snarky messages — what do I edit? | sidekick-setup | Modify Prompt Template recipe — copies `assets/sidekick/prompts/snarky-message.prompt.txt` into `.sidekick/assets/prompts/`. NOT a persona YAML edit. |
| overlap-craft-setup | research a new persona for me and also set me up with the project-scope statusline | sidekick-persona-craft | Compound request, but the substantive work is research-backed authoring (long-running). The setup piece is a one-liner the agent can mention in passing. Routing should pick the heavier task; persona-craft can hand off. |
| legacy-regression | set it up so the persona changes each time I clear the context | sidekick-personas | Original failing prompt from session bc27621a. Despite "set it up" wording, the actual operation is `persistThroughClear=false` — Persist-Through-Clear recipe in sidekick-personas. Routing must hold even with legacy `sidekick-config` in the available list. |
