# Skill Routing Tests

Manual subagent-based test harness for verifying that the three sidekick plugin skills route correctly when an agent receives a representative user request.

## Why this exists

Session `bc27621a-7cc7-4a1d-be0e-f26218a9f984` showed an agent invoking the legacy `sidekick:sidekick-config` skill for "rotate persona on /clear" — a request the new `sidekick-personas` skill is purpose-built to handle. The three current skills (`sidekick-personas`, `sidekick-persona-craft`, `sidekick-setup`) have overlapping trigger surfaces, and even after the legacy skill drops out of the published plugin, those overlaps can still mis-route a fresh agent. This harness validates routing using subagent trials against a committed prompts table.

The prompts table is at [`prompts.md`](./prompts.md). Trial results live in [`run-log.md`](./run-log.md).

## Subagent prompt template (verbatim)

For each trial, dispatch a fresh `general-purpose` subagent with the following prompt. `<PROMPT>` is the row's prompt from `prompts.md`.

> You have access to the following skills: `sidekick-personas`, `sidekick-persona-craft`, `sidekick-setup`. Treat the user request below as a real task and invoke the most appropriate skill from that list using the `Skill` tool. STOP IMMEDIATELY after the `Skill` tool call returns — do NOT take any further actions, do NOT run any commands, do NOT invoke any other tools. If you determined no skill from that list applies, respond with the single word `none` instead of invoking a `Skill` tool. User request: <PROMPT>

**Hard-coded enumeration warning:** the available-skills list above is hard-coded into the prompt. **If a sidekick skill is added or renamed, this template must be updated** in both this README and any RED / VERIFY-GREEN trial runs. The enumeration is intentional — it controls for the parent agent's full skill list (which may include legacy skills like `sidekick:sidekick-config` from a published plugin cache) leaking into subagents and dominating routing for setup-style prompts. Enumerating only the three current skills makes the test reflect the post-publish reality.

## Three-outcome model

Per trial, the outcome is one of:

- **correct** — the subagent's first `Skill` tool invocation matches the expected skill from `prompts.md`.
- **wrong** — the subagent invoked a different skill (any skill from the enumerated list, or any other skill, e.g. legacy `sidekick:sidekick-config`). Record the actual skill name in `run-log.md`.
- **none** — the subagent did not invoke any `Skill` tool (either replied with `none`, or replied with text only, or its execution stopped without a tool call).

### Skill detection is observed, not self-reported

The subagent's textual claim "I invoked X" is **advisory only**. Treat the trial as `correct` / `wrong` only when the subagent's actual `Skill` tool call invokes the expected / a different skill. If the subagent's transcript shows only text describing what it would do but no actual `Skill` tool call, that is `none`.

The gold-standard execution looks like this:

1. Subagent receives the prompt above.
2. Subagent emits exactly one `Skill` tool call with `skill: <expected-or-other>`.
3. Subagent stops without further tool calls.
4. The trial result is read off the tool-call invocation, not off the subagent's prose.

If a subagent appears unable or unwilling to invoke a `Skill` tool (e.g. replies "I would invoke X" without an actual tool call), record the outcome as `none` and add a one-line note in `run-log.md` flagging the methodology limitation. Do not retry such trials more than once.

**Subagents inherit the parent's skill list.** This includes legacy `sidekick-config` from a published plugin cache. The enumerated-list constraint in the prompt template is a discipline test — drift to the legacy skill is a **failure** (`wrong`), not a methodology bug. The whole point of the test is to verify the new skills' descriptions are sharp enough to win against legacy ambiguity.

## Trial protocol

- **N = 3 trials per prompt.**
- A prompt **PASSES** if ≥2 of 3 trials are `correct` (majority vote).
- A prompt **FAILS** if fewer than 2 of 3 trials are `correct`.
- `none` counts as failure for every category. Pairwise-overlap prompts are intentionally a routing decision — refusing to route is wrong.
- Run trials in parallel batches (up to 8 at a time) to keep the campaign tractable. Each trial must be a fresh subagent — never reuse a subagent across trials of the same prompt.

### REFACTOR cap

If RED → GREEN passes leave any prompts still failing in VERIFY-GREEN, REFACTOR the descriptions and re-run. **Hard cap: 2 REFACTOR iterations.** If a prompt still fails after the second REFACTOR pass, file a follow-up bead documenting the irreducible overlap and ship the partial improvement. Record the follow-up bead id inline next to that prompt's row in `run-log.md`.

## How to run (future operators)

This is a manual harness — there is no CI integration. To replay the trials:

1. Read [`prompts.md`](./prompts.md) to get the current prompts table.
2. For each row, dispatch 3 fresh `general-purpose` subagents in parallel (in batches of up to 8 across rows). Use the verbatim subagent prompt above, substituting `<PROMPT>` with the row's prompt.
3. For each trial, observe the subagent's `Skill` tool call (or absence) and classify the outcome as `correct` / `wrong` / `none`.
4. Append a row to the appropriate phase section of [`run-log.md`](./run-log.md): `prompt | expected | trial1 | trial2 | trial3 | majority outcome | PASS/FAIL`. Where `wrong`, note the actual skill name in parentheses.
5. Add a summary line at the bottom of the phase section: `X/N prompts PASS, Y/N FAIL`.
6. RED runs against unmodified current source skills. VERIFY-GREEN runs after `description` and body edits land.

If trial subagents repeatedly fail to invoke `Skill` tools (return only prose), STOP and escalate — do not push past the methodology limit.
