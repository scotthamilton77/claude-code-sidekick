# Hidden Projects

Status: implemented (bead `sidekick-hptm`)

A **hidden** project is one where the user has opted out of Sidekick. Sidekick
starts no daemon there, its hooks no-op, and its statusline drops everything it
cannot compute locally.

## 1. Why hiding exists

Two motivating cases, both real:

1. **"I don't want Sidekick artefacts in this repo."** A client repo, a shared
   repo with a strict review culture, a repo where an unexplained statusline
   token would need justifying.
2. **"This repo isn't mine."** A vendored dependency, a read-only checkout, a
   repo where you have no right to add config.

## 2. Configuration

User scope only, in `~/.sidekick/core.yaml`:

```yaml
projects:
  hidden:
    - /Users/me/src/work/client-repo
    - ~/src/vendor/thirdparty
```

Managed with `sidekick project hide|unhide|list|status` — see §7. Hand-editing
works but is not the intended path.

### 2.1 Why user scope, and *only* user scope

A project-level `hidden: true` flag would be self-defeating. To keep Sidekick
out of a repo you would have to create — and commit — Sidekick config *inside*
that repo. It also cannot work at all for a repo you cannot write to.

The stronger reason is trust direction. `isProjectHidden` deliberately does
**not** use the config cascade; it reads `~/.sidekick/core.yaml` directly via
`configGet(..., { scope: 'user' })`. If it used the cascade, a project could
ship a `.sidekick/core.yaml` that removes itself from the list and un-hide
itself. The thing being suppressed must not get a vote on its own suppression.

The key is still declared in `CoreConfigSchema`, because that schema is
`.strict()`: an undeclared key in `~/.sidekick/core.yaml` would fail cascade
validation and break config loading for every command. Declared in the schema,
read out of band, is intentional.

### 2.2 Why `core.projects`, not `core.daemon.projects`

`core.daemon.projects.retentionDays` already existed, but it configures the
daemon's project *registry pruning* — a daemon-internal concern. Hiding governs
the hook dispatcher and the statusline too. Neither should consult daemon
config to decide whether to render. `core.projects` is therefore a deliberate
sibling of `core.daemon.projects`, not a member of it.

## 3. Matching semantics

Implemented in `packages/sidekick-core/src/hidden-projects.ts`.

Both the candidate path and each configured entry are canonicalised before
comparison: `~` expansion → `path.resolve` (which collapses `.`/`..` and strips
trailing separators) → `realpathSync` when the path exists → case folding on
macOS/Windows only.

| Case | Hidden? | Why |
|---|---|---|
| Exact path | yes | — |
| Subdirectory of a hidden path | **yes** | see below |
| Parent of a hidden path | no | containment is one-directional |
| `/a/bc` when `/a/b` is hidden | **no** | separator boundary is required |
| Trailing slash, either side | yes | normalised away |
| Symlinked spelling of a hidden path | yes | `realpath` resolution |
| `~/x` vs `/Users/me/x` | yes | `~` expanded |
| Case-differing path | platform | macOS/Windows fold; Linux does not |
| Git worktree of a hidden repo | **yes** | see below |
| Path not on disk | yes, lexically | a repo can be hidden before it is cloned |

### 3.1 Subdirectory containment: yes

Claude Code reports whichever directory the session was launched from. Without
containment, `cd src && claude` would silently un-hide the project. A hiding
mechanism whose effect depends on your working directory is not a hiding
mechanism.

### 3.2 Git worktrees: yes

A linked worktree of a hidden repository is hidden. Worktrees are the same
codebase at a different path; the intent ("keep Sidekick out of this client's
code") does not stop at the checkout boundary. This repo mandates worktrees for
all agent work, so it is a routine case, not a hypothetical.

Resolution is cheap and does not shell out to git: in a linked worktree `.git`
is a *file* containing `gitdir: /path/to/main/.git/worktrees/<name>`, and the
main repository root is the prefix before `/.git/worktrees/`. Worktrees nested
*inside* the hidden root are already covered by containment; this handles the
out-of-tree case. Submodules also use a `.git` file but have no `/worktrees/`
segment, so they are correctly not treated as worktrees.

### 3.3 The near-miss guard

Matching requires a separator boundary, so a bare `startsWith` cannot make
`/a/bc` match a hidden `/a/b`. A near-miss that partially disabled Sidekick in
an unrelated project would be far worse than a miss.

## 4. Fail safe, never fail silent

The failure modes are wildly asymmetric:

- **Wrongly not hidden** — Sidekick runs where it wasn't wanted. Noisy,
  obvious, self-correcting.
- **Wrongly hidden** — Sidekick silently does nothing, everywhere, with no
  error. An unfalsifiable bug report.

So every error path — missing file, unreadable file, malformed YAML, wrong
type, unresolvable path — resolves to **not hidden**, and logs a warning.
`isProjectHidden` never throws. A hidden verdict is only ever returned on a
positive, confident match.

Individual non-string entries are dropped rather than poisoning the whole list:
one typo should not silently re-enable Sidekick in every *other* hidden project.

The warning is surfaced in three places so it cannot be missed: the log, the
`sidekick doctor` banner, and `sidekick project list`.

## 5. What hiding suppresses

### 5.1 Daemon: the chokepoint

`handleUnifiedHookCommand` (`packages/sidekick-cli/src/commands/hook-command.ts`)
is the single chokepoint. The guard sits immediately after the
`SIDEKICK_SUBPROCESS` recursion guard, before anything with a side effect.

This is sufficient because every *automatic* daemon interaction funnels through
that one function:

- `ensureDaemonForHook` is the only daemon spawn outside an explicit
  `sidekick daemon|persona|dev-mode|uninstall` command.
- All IPC happens downstream of it, inside `handleHookCommand`.
- Both plugin hooks and dev-mode wrapper scripts invoke `sidekick hook <name>`,
  so there is no second entrance.
- `sidekick statusline` never constructs a `DaemonClient` at all.

Returning at the guard means a hidden project pays nothing: no auto-configure,
no spawn, no socket, no `sidekickd.pid`, no `sidekickd.lock`, no
`~/.sidekick/daemons/<hash>.pid`, no LLM call, and no bytes written into the
repo. Asserted directly in
`packages/sidekick-cli/src/__tests__/commands/hidden-project-hook.test.ts`.

Session analysis, persona selection, snark and resume are all driven by events
that arrive through hooks (`update-summary.ts` dispatches `performAnalysis`
only from `bulk_replay_complete`, `user_prompt_forced`, and
`countdown_reached`, all event-borne). With hooks suppressed the daemon never
learns the session exists, so the whole LLM pipeline is starved rather than
individually gated.

Hooks return `{}` — the Claude Code "nothing to say" response. Never an error,
never a stall.

### 5.2 Statusline: reduced, not removed

The statusline is the one automatic surface that survives hiding. It still
renders; it just stops having opinions.

The line is drawn at **"is the daemon or an LLM the *only* source for this
value?"** — not "does the daemon touch it at all".

| Suppressed | Source |
|---|---|
| `{title}` | LLM (`session-summary.json`) |
| `{summary}` | LLM (summary / snark / resume) |
| `{personaName}` | daemon-written `session-persona.json` + persona YAML |
| `{logs}` | two of its three counter files are daemon-written |

| Retained | Source |
|---|---|
| `{model}`, `{effort}` | Claude Code statusline stdin |
| `{contextBar}`, `{tokenUsage*}`, `{tokenPercentage*}`, `{contextWindow}` | Claude Code stdin |
| `{cost}`, `{duration}` | Claude Code stdin |
| `{rateLimit*}` | Claude Code stdin |
| `{cwd}`, `{projectDirShort}`, `{projectDirFull}` | local paths |
| `{branch}`, `{branchWT}`, `{worktreeName}` | local git |
| `{devMode}` | local build identity |

Token metrics deserve the explicit note: the daemon *can* refine them, but the
primary source is Claude Code's own statusline stdin and they degrade
gracefully without it. Suppressing the context bar — the single most valuable
token — would gut the readout for no gain.

`{logs}` is suppressed because its counts come largely from daemon-written
files. In a hidden project those files stop being updated, so the number would
freeze at whatever it was when the project was hidden. A permanently stale
error count is worse than no error count.

Also suppressed in the statusline path:

- The **setup-status** and **daemon-health** warning short-circuits. Both are
  nags to go configure a project the user has opted out of, neither can ever
  clear, and each replaces the *entire* statusline with itself.
- The **persona-file poll** — 1 s per render, waiting for a file `SessionStart`
  will never write.
- **Persona discovery** (walks every persona YAML) and **resume discovery**
  (scans the sessions directory).

Blanking happens in the view model, not by relying on the artifact files being
absent — a project hidden *after* use still has `session-summary.json` and
`snarky-message.json` on disk, and they must not leak.

### 5.3 Relationship to the statusline-availability gate

Two policies answer overlapping questions, at different altitudes:

| | statusline-availability gate (`sidekick-al6c`) | hidden project |
|---|---|---|
| Question | "will anything read this output?" | "is Sidekick active here at all?" |
| Scope | snark + resume only | everything automatic |
| Session summary | deliberately **not** gated | suppressed |
| Persona | not gated | suppressed |
| Daemon | still runs | never starts |

Hidden-project policy is strictly broader, which is why its primary enforcement
is the hook chokepoint rather than the gate. The gate's seam is shaped to
accept a second reason (`StatuslineGateDecision` is a discriminated union over
`SkipReason` with a free-form `detail`), so `project_hidden` folds in as
belt-and-braces.

**Do not mistake that fold for the enforcement.** Per
`FEATURE-STATUSLINE.md` §11.4 "Remit" (added by #211; if §11 isn't there yet,
that PR hasn't landed), `evaluateStatuslineGate` is a
message-generation gate, not a general enforcement point: it is reached only on
the snarky/resume path, and `orchestrateSideEffects` consults it only when one
of those messages would actually be generated — so with `snarkyMessages: false`
and `resumeMessages: false` it is never consulted at all. A hidden project whose
suppression depended on that gate would therefore be un-suppressed by an
unrelated config change. The hook chokepoint (§5.1) is the boundary; the gate
fold only covers the residual case of a daemon started by an explicit command.

This is the load-bearing invariant of the whole design, and the one most likely
to be "simplified" away later: **routing a broader policy through a narrower
gate is how gates end up meaning nothing.** If someone ever collapses these two
mechanisms into one, hiding silently stops suppressing the session summary and
the persona.

## 6. What hiding does *not* suppress

Explicitly-invoked CLI commands keep working: `sidekick config`, `doctor`,
`sessions`, `persona list`, `daemon start`, and `project` itself. Hiding
governs Sidekick's **automatic** behaviour, not the user's deliberate commands.

Two reasons. First, `sidekick project unhide` must work from inside a hidden
project, or hiding is a trap. Second, `doctor` is exactly the tool you reach
for when Sidekick seems dead — refusing to run it in a hidden project would
hide the one message that explains why.

## 7. CLI surface

```
sidekick project hide [path]     # default: this project
sidekick project unhide [path]
sidekick project list            # all hidden projects + this project's status
sidekick project status          # is this project hidden, and why
```

All accept `--format=json`. Writes go through `configSet`, so the bundled
comment block in `core.yaml` is preserved and the result is validated against
the full cascade (with rollback) before it sticks.

Paths are stored `path.resolve`'d but **not** realpath'd — canonicalisation
belongs at match time. Baking a resolved symlink into config would silently
rewrite what the user asked for and break if the link is later repointed.

`hide` and `unhide` are idempotent. `unhide` on a subdirectory of a hidden root
reports the entry that actually matches rather than silently doing nothing.

## 8. Discoverability

A user who forgets a project is hidden will file a bug against themselves.
Three affordances prevent that:

1. **`sidekick doctor`** prints a hidden banner *first*, before every other
   check, because it reframes all of them — "no daemon" and "hooks inactive"
   are the setting working. The overall verdict reads
   `hidden (Sidekick disabled here)` and exits 0, not `needs attention`.
2. **The `{hidden}` statusline token**, present in the default format. Empty
   tokens collapse with their prefix and suffix, so it costs nothing in a
   normal project and reads `hidden | …` in a hidden one.
3. **The `project:hidden-suppressed` log event**, emitted on every suppressed
   hook with `surface`, `projectRoot`, `matchedPath` and `match`. Without it,
   "hidden on purpose" and "broken" are indistinguishable in the logs.

## 9. Dual scope

Hiding is coherent with the `.claude/` vs `~/.claude/` split because it is
resolved entirely from user scope and keyed on the project path. A
user-scoped plugin install and a project-scoped one behave identically: both
route hooks through `sidekick hook <name>`, and both hit the same guard.

Nothing is written into the hidden project, at either scope. That is the point.
