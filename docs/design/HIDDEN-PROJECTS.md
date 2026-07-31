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

## 2. Storage

A dedicated user-scope file, `~/.sidekick/hidden-projects.yaml`, with a single
top-level key:

```yaml
hidden:
  - /Users/me/src/work/client-repo
  - ~/src/vendor/thirdparty
```

`hiddenProjectsFilePath(homeDir?)` resolves it (`HIDDEN_PROJECTS_FILENAME`);
`readHiddenProjectPaths` reads it; `hideProject`/`unhideProject` write it. All
in `packages/sidekick-core/src/hidden-projects.ts`.

Managed with `sidekick project hide|unhide|list|status` — see §7. Hand-editing
works; the file carries a header comment block explaining itself
(`FILE_HEADER`), which the writer re-emits on every write. Writes are atomic
(temp file + `renameSync`) at mode `0600`: a half-written file would read as
"nothing hidden", which is the exact failure this feature exists to prevent.

### 2.1 Why a file of its own, and not the config cascade

**Blast radius.** `CoreConfigSchema` is `.strict()` and `loadConfig()` throws on
a validation failure. A hidden list carried inside `~/.sidekick/core.yaml` puts
one user-editable list in the path of every command in every project on the
machine: `hidden: /not/a/list` in one file fails Zod, and `sidekick hook`
fails to bootstrap everywhere. Worse, it fails *upstream* of every fail-safe in
`hidden-projects.ts`, so none of the warnings in §4 can be reached. A file this
module parses directly cannot participate in config validation, so it cannot
take config validation down with it.

There is therefore deliberately **no top-level `core.projects` key** in
`CoreConfigSchema` and no `projects:` block in
`assets/sidekick/defaults/core.defaults.yaml`. Adding either back re-opens the
crash: because the schema is `.strict()`, a `core.projects:` block that survives
anywhere becomes an *unrecognized key* and throws at bootstrap, machine-wide.
`core.daemon.projects.retentionDays` is unrelated — it configures the daemon's
project-registry pruning and stays where it is.

**Trust direction.** Hiding is a statement the *user* makes *about* a project.
Cascade resolution would let a project ship a `.sidekick/core.yaml` that removes
itself from the list and thereby un-hide itself — the thing being suppressed
getting a vote on its own suppression. Only the user-scope file is ever read;
there is no project-scope equivalent, and no `configGet` involved.

**Why not a project-level `hidden: true` flag at all.** It would be
self-defeating: to keep Sidekick out of a repo you would have to create — and
commit — Sidekick config *inside* that repo. It also cannot work for a repo you
cannot write to, which is motivating case 2.

### 2.2 No migration, deliberately

Sidekick reads exactly one location for this list and provides no import from
any other. That is a decision, not an oversight: hiding shipped in this form,
so no released build ever wrote a hidden list anywhere else, and no config on
disk can carry one. Adding a reader for a second location would mean adding a
tolerated key back to a `.strict()` schema — reintroducing precisely the
machine-wide failure mode §2.1 exists to eliminate — in exchange for reading a
file that does not exist.

If a future change moves this file again, it is a new file with a new name and
the old one is ignored; do not add cascade tolerance to `CoreConfigSchema` to
smooth the transition.

## 3. Matching semantics

Implemented in `packages/sidekick-core/src/hidden-projects.ts`.

`canonicalizePath` normalises both the candidate path and each configured entry
before comparison: trim → `~` expansion → `path.resolve` (which collapses
`.`/`..` and strips trailing separators) → `realpathSync.native` when the path
exists → case folding on macOS/Windows only. Entries are *stored* un-canonicalised
(see §7); canonicalisation is a match-time concern.

`isProjectHidden` tries exact matches first, then containment, then the worktree
question — so the cheapest answer wins and `git` is only reached when nothing
matched by path.

| Case | Hidden? | Why |
|---|---|---|
| Exact path | yes | — |
| Subdirectory of a hidden path | **yes** | see §3.1 |
| Parent of a hidden path | no | containment is one-directional |
| `/a/bc` when `/a/b` is hidden | **no** | separator boundary is required (§3.3) |
| Trailing slash, either side | yes | normalised away |
| Symlinked spelling of a hidden path | yes | `realpath` resolution |
| `~/x` vs `/Users/me/x` | yes | `~` expanded |
| Case-differing path | platform | macOS/Windows fold; Linux does not |
| Linked git worktree of a hidden repo | **yes** | see §3.2 |
| Submodule inside a hidden superproject | **no** | see §3.2 |
| Path not on disk | yes, lexically | a repo can be hidden before it is cloned |

### 3.1 Subdirectory containment: yes

Claude Code reports whichever directory the session was launched from. Without
containment, `cd src && claude` would silently un-hide the project. A hiding
mechanism whose effect depends on your working directory is not a hiding
mechanism.

### 3.2 Git worktrees: yes, and git answers the question

A linked worktree of a hidden repository is hidden. Worktrees are the same
codebase at a different path; the intent ("keep Sidekick out of this client's
code") does not stop at the checkout boundary. This repo mandates worktrees for
all agent work, so it is a routine case, not a hypothetical. Worktrees nested
*inside* the hidden root are already covered by containment; this handles the
out-of-tree case.

`resolveMainWorktreeRoot(projectRoot)` asks git rather than parsing the `.git`
file:

```
git rev-parse --path-format=absolute --git-dir --git-common-dir
```

run with `cwd: projectRoot`, a 2 s timeout (`GIT_REV_PARSE_TIMEOUT_MS`), and
`windowsHide`. Three reasons string surgery on the `gitdir:` line is wrong:

- **That path may be relative.** Since git 2.48 (`worktree.useRelativePaths`) a
  linked worktree's `.git` file routinely reads
  `gitdir: ../../main/.git/worktrees/x`. Slicing it yields a relative path that
  then resolves against `process.cwd()` — whatever directory the user happened
  to launch from. That silently un-hides real worktrees and can just as silently
  hide unrelated ones. `--path-format=absolute` makes git resolve it relative to
  the repository, where the answer is defined.
- **`CLAUDE_PROJECT_DIR` is often a subdirectory.** Reading `.git` at exactly the
  project root finds nothing when the session started in `<worktree>/packages/api`.
  Git walks up on its own.
- **The `gitdir:` line always uses forward slashes, on every platform.** A marker
  built from `path.sep` is inert on Windows, so worktree detection would silently
  never fire there. There is no path-separator literal anywhere in the resolver;
  `path.isAbsolute`/`path.basename`/`path.dirname` accept both conventions.

**Inherited git environment is neutralised.** Sidekick hooks run as children of
Claude Code, which may itself be running inside a git hook — `git commit`
exports `GIT_DIR` and `GIT_INDEX_FILE` to everything it spawns. Those ten
discovery variables (`GIT_DISCOVERY_ENV_KEYS`) are *deleted* from the child
environment so git falls back to normal discovery from `cwd`; inheriting them
would make `git rev-parse` answer about the wrong repository, silently, with a
plausible-looking absolute path. `GIT_CONFIG_*`, `HOME` and `XDG_CONFIG_HOME`
are deliberately left alone: they shape which config git reads, not which
repository it finds.

**Submodules are excluded, structurally.** A submodule also has a `.git` file,
but its git dir and its common git dir are the same path, so the equality check
rejects it. A submodule is a different repository that happens to live inside
another checkout: hiding the superproject must not hide it, and vice versa. A
`basename(gitCommonDir) === '.git'` guard rejects the remaining exotic cases (a
worktree of a submodule, a worktree of a bare repo) where the common git dir has
no enclosing checkout root to hand back.

The return type `WorktreeResolution` is a three-way discriminated union, and the
third arm is the point: `not-a-linked-worktree` is a **definitive negative** —
git answered, and the answer was no (including a non-existent path, which is
answered without spawning anything, and an exit status carrying
`not a git repository`). `unresolved` is an **absence of information** — git
could not be run, timed out, was killed, or returned something uninterpretable.
Callers must never collapse the two; §4 explains why.

### 3.3 The near-miss guard

`isSameOrDescendant` requires a separator boundary, so a bare `startsWith`
cannot make `/a/bc` match a hidden `/a/b`. A near-miss that partially disabled
Sidekick in an unrelated project would be far worse than a miss.

## 4. Fail direction depends on what is ambiguous

This is the design decision most likely to read as an inconsistency, so it is
stated plainly: **there is no global fail direction.** Each ambiguity falls the
way its own blast radius dictates.

| # | Ambiguity | Direction | Blast radius | Verdict shape |
|---|---|---|---|---|
| 1 | Git cannot say whether *this* project is a worktree, and the list is non-empty | **CLOSED** — treat as hidden | one project | `hidden: true`, `errorKind: 'resolution-failed'`, no `matchedPath` |
| 2 | The hidden list itself is unreadable or malformed | **OPEN** — nothing is hidden, loudly | the whole machine | `hidden: false`, `errorKind: 'list-unreadable'` |
| 3 | A single entry is malformed (a number, a null, an empty string) | drop the entry, warn | one entry | verdict clean; `error` set on the *read* result only |

**Why (1) fails closed.** Guessing "visible" in a repo the user opted out of
spawns a daemon, writes state, and calls a billed LLM there. That is
unrecoverable. Guessing "hidden" makes Sidekick quiet in one project for as long
as git is unavailable, and says so in the log every time. The costs are not
comparable, so the tie is not broken symmetrically. Note the honest downside: if
`git` is missing from `PATH` entirely, *every* project fails closed for as long
as anything at all is hidden. That is the ruling working as intended, and the
warning fires on each check.

**Why (2) fails open.** Here the blast radius inverts. One bad file would
otherwise silently disable Sidekick in every project on the machine, producing
an unfalsifiable bug report: no daemon, no summaries, no errors, nothing to look
at. Sidekick therefore runs, and complains — in the log, in the `sidekick doctor`
banner, and in `sidekick project list`.

**Why (2) is safe to fail open.** Two preconditions, both load-bearing:

- **The fail-safes must be reachable.** They are only reachable because the list
  is not part of the config cascade (§2.1). Inside a `.strict()` schema the
  throw happens in `loadConfig()`, above every line of this module.
- **The write path must refuse.** `hideProject` and `unhideProject` call
  `assertListIntact` *before* computing any next state, and throw
  `HiddenProjectListUnreadableError` when `intact` is false. Both derive their
  next state from `paths`, which is empty on a read failure — so writing would
  persist an empty list over entries nobody ever saw. A privacy control that
  fails silently open is worse than one that fails loudly shut. The CLI turns
  that throw into a non-zero exit with the file named and a remedy.

**Why (3) is not (2).** `readHiddenProjectPaths` reports dropped entries via
`error` but keeps `intact: true`, and `isProjectHidden` deliberately does *not*
promote that to `errorKind`. Every surviving entry is still authoritative, so a
one-line typo must not raise a machine-wide "nothing is hidden anywhere" banner,
and must not block a rewrite — a list with one bad entry would otherwise be
unrepairable from the CLI. `sidekick project list` prints "The entries below are
unaffected and still apply" for this case and "Treating all projects as NOT
hidden until this is fixed" only for case (2).

`isProjectHidden` never throws. An unexpected exception anywhere in it is caught
and treated as case (2).

## 5. What hiding suppresses

### 5.1 Hooks: the daemon chokepoint

`handleUnifiedHookCommand` (`packages/sidekick-cli/src/commands/hook-command.ts`)
is the single chokepoint for **daemon** suppression. The guard sits immediately
after the `SIDEKICK_SUBPROCESS` recursion guard and before dev-mode conflict
detection, auto-configure and `ensureDaemonForHook`.

This is sufficient for the daemon because every *automatic* daemon interaction
funnels through that one function:

- `ensureDaemonForHook` is the only daemon spawn outside an explicit
  `sidekick daemon|persona|dev-mode|uninstall` command.
- All IPC happens downstream of it, inside `handleHookCommand`.
- Both plugin hooks and dev-mode wrapper scripts invoke `sidekick hook <name>`,
  so there is no second entrance.
- `sidekick statusline` never constructs a `DaemonClient` at all.

Returning at the guard means a hidden project pays no daemon cost: no
auto-configure, no spawn, no socket, no `sidekickd.pid`, no `sidekickd.lock`, no
`~/.sidekick/daemons/<hash>.pid`, no LLM call, and no bytes written into the
repo. Hooks return `{}` — the Claude Code "nothing to say" response. Never an
error, never a stall.

Session analysis, persona selection, snark and resume are all driven by events
that arrive through hooks (`update-summary.ts` dispatches `performAnalysis` only
from `bulk_replay_complete`, `user_prompt_forced`, and `countdown_reached`, all
event-borne). With hooks suppressed the daemon never learns the session exists,
so the whole LLM pipeline is starved rather than individually gated.

### 5.2 Session state: decided in `runCli`, not at the chokepoint

**The chokepoint cannot stop state being written, because it does not bracket
the writers.** `runCli` (`packages/sidekick-cli/src/cli.ts`) creates the
per-session state directory *before* routing reaches the hook handler, persists
`cli-log-metrics.json` *after* it returns, and `logEvent`'s `SessionLogWriter`
opens `sessions/<id>/sidekick.log` from inside the guard itself. A guard buried
in the handler is bracketed by all three, so a hidden project would still accrue
one session directory per session — and since no daemon ever starts there, the
sweep that normally prunes them never runs either.

So the verdict is resolved once, up in `runCli`, and handed down to the handler
via `HookCommandOptions.hiddenVerdict`. When hidden, `runCli` skips
`loadExistingLogCounts`, skips `initializeSession`, calls
`setSessionLogWriter(null)`, and skips `persistCliLogMetrics`. This is **one
decision applied in two places, not two decisions** — do not "simplify" it by
resolving the verdict only in the handler.

Scope and cost:

- Gated on `parsed.command === 'hook'`. Hiding governs *automatic* work;
  `persona`, `sessions`, `doctor` and the rest are explicit user commands and
  keep their session state (§6).
- Skipped when `SIDEKICK_SUBPROCESS === '1'`, which bails unconditionally at the
  recursion guard anyway. Reading the list there would cost a `git rev-parse`
  spawn per nested hook on any machine with anything hidden, and buy nothing.
- The handler still resolves the verdict itself when none is supplied, so no
  direct caller can run a hidden project's hook by accident.

The suppression breadcrumb survives the detached writer: `logEvent`'s
`logger.info` half still records `project:hidden-suppressed` with the bound
session id (§8).

### 5.3 A daemon that is already running

Hiding a project whose daemon is already up must not leave it up: it would keep
its heartbeat, keep re-registering the project for UI discovery, and keep
servicing the session until its idle timeout — while the command that hid it
printed "no daemon is started or contacted".

Two mechanisms, because one cannot reach everything:

1. **`sidekick project hide` tears down directly.** It stops the daemon for the
   recorded path *and* for the directory the user was standing in when the two
   differ (§7). SIGTERM first — the daemon entrypoint's handler runs the full
   shutdown sequence — then a bounded wait, then SIGKILL, then best-effort
   removal of the pid, token, lock, socket and user-level pid files. "It did not
   go quietly" must not mean "so we left it running".
2. **Each daemon self-checks.** Daemons are keyed per project root, so a hidden
   repository can have a live daemon in every one of its linked worktrees and the
   hide command reaches none of them. `TimerManager.checkHidden` runs every
   `HIDDEN_CHECK_INTERVAL_MS` (60 s), started from `startAll`, and on a hidden
   verdict stops its own timer and calls `Daemon.stopBecauseHidden`, which is an
   ordinary graceful `stop()` — the state it leaves behind is identical to an
   idle timeout, so nothing downstream learns a new shape.

Its own interval rather than a ride on the 5 s heartbeat: with an empty list the
check is one `readFileSync` ENOENT, but with a non-empty list and no path match
it also spawns `git rev-parse`. Once a minute that is free; every five seconds it
is a subprocess per daemon per five seconds. A minute is also the exposure
window, and only for the roots mechanism 1 cannot reach.

The self-check inherits the fail-closed direction of §4 case 1 on purpose: if git
cannot say whether this project is a worktree of something hidden, the hooks are
already no-opping, and a daemon nobody will talk to has no business staying up.

### 5.4 Statusline: reduced, not removed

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
primary source is Claude Code's own statusline stdin and they degrade gracefully
without it. Suppressing the context bar — the single most valuable token — would
gut the readout for no gain.

`{logs}` is suppressed because its counts come largely from daemon-written files.
In a hidden project those files stop being updated, so the number would freeze at
whatever it was when the project was hidden. A permanently stale error count is
worse than no error count.

Also suppressed in the statusline path:

- The **setup-status** and **daemon-health** warning short-circuits. Both are
  nags to go configure a project the user has opted out of, neither can ever
  clear, and each replaces the *entire* statusline with itself.
- The **persona-file poll** — up to 1 s per render, waiting for a file
  `SessionStart` will never write.
- **Persona discovery** (walks every persona YAML) and **resume discovery**
  (scans the sessions directory).

Blanking happens in the view model, not by relying on the artifact files being
absent — a project hidden *after* use still has `session-summary.json` and
`snarky-message.json` on disk, and they must not leak.

The verdict is resolved in `handleStatuslineCommand` and injected as
`StatuslineServiceConfig.hiddenProject`, so `@sidekick/feature-statusline` stays
free of config-cascade and hidden-list knowledge.

### 5.5 When the user's format cannot explain the suppression

`{hidden}` is the only thing on the rendered line that says *why* four tokens
went blank, and it ships in both bundled defaults — the YAML default and
`DEFAULT_STATUSLINE_CONFIG`. A user who has overridden `format:` (the feature's
primary documented customisation) loses those four tokens with nothing on screen
to explain it.

`formatShowsHiddenAffordance(format)` detects that, by token **shape**
(`/\{hidden(?:,[^}]*)?\}/`) rather than substring, so `{hiddenFoo}` and the bare
word "hidden" in literal text do not count. `StatuslineRenderResult.hiddenUnexplained`
carries the fact out, and `handleStatuslineCommand` records it.

**Reported, never corrected.** Rewriting a format the user explicitly configured,
in order to announce that Sidekick suppressed something, is the same category of
surprise as the suppression it apologises for. The explanation reaches the user
through a channel a custom format cannot swallow. It is logged at `info`, not
`warn`, deliberately: the statusline re-renders continuously, and `warn` feeds
the counter behind `{logs}` — which hiding blanks — so a warning here would
accrue a number nobody can ever read.

### 5.6 Relationship to the statusline-availability gate

Two policies answer overlapping questions, at different altitudes:

| | statusline-availability gate (`sidekick-al6c`) | hidden project |
|---|---|---|
| Question | "will anything read this output?" | "is Sidekick active here at all?" |
| Scope | snark + resume only | everything automatic |
| Session summary | deliberately **not** gated | suppressed |
| Persona | not gated | suppressed |
| Daemon | still runs | never starts, and stands down if already up |

Hidden-project policy is strictly broader, and **it is not routed through the
gate at all.** Enforcement is the hook chokepoint (§5.1) plus the daemon
self-check (§5.3). `SkipReason` has no `project_hidden` member and
`evaluateStatuslineGate` has no hidden-project branch; the gate's seam would
accept one (`StatuslineGateDecision` is a discriminated union over `SkipReason`
with a free-form `detail`), but nothing needs it.

That is the deliberate choice, and the reason matters. Per `FEATURE-STATUSLINE.md`
§11.4 "Remit" (added by #211; if §11 isn't there yet, that PR hasn't landed),
`evaluateStatuslineGate` is a message-generation gate, not a general enforcement
point: it is reached only on the snarky/resume path, and `orchestrateSideEffects`
consults it only when one of those messages would actually be generated — so with
`snarkyMessages: false` and `resumeMessages: false` it is never consulted at all.
A hidden project whose suppression depended on that gate would be un-suppressed
by an unrelated config change.

This is the load-bearing invariant of the whole design, and the one most likely
to be "simplified" away later: **routing a broader policy through a narrower gate
is how gates end up meaning nothing.** If someone ever collapses these two
mechanisms into one, hiding silently stops suppressing the session summary and
the persona.

## 6. What hiding does *not* suppress

Explicitly-invoked CLI commands keep working: `sidekick config`, `doctor`,
`sessions`, `persona list`, `daemon start`, and `project` itself. Hiding governs
Sidekick's **automatic** behaviour, not the user's deliberate commands.

Two reasons. First, `sidekick project unhide` must work from inside a hidden
project, or hiding is a trap. Second, `doctor` is exactly the tool you reach for
when Sidekick seems dead — refusing to run it in a hidden project would hide the
one message that explains why.

### 6.1 `doctor --fix` in a hidden project

Read-only diagnostics **always** run. `--fix` runs too, split by what each fix
touches:

| | Fixes | Behaviour when hidden |
|---|---|---|
| Project-writing | `gitignore`, `legacy-state`, `legacy-config` | skipped, each named out loud |
| Everything else | zombies, shell-alias, plugin, statusline (user scope), user setup-status, build-identity | run normally |

`PROJECT_WRITING_FIXES` in `doctor.ts` is the list, keyed by check name so the
notice can say *what* was skipped: "no fixes ran" with no explanation is the
failure mode this replaces. The `--fix` dispatch sits **above** the hidden
early-return and covers both entry points — `--fix` and `--only=… --fix` — because
a guard placed above one of them leaves the other writing `.sidekick/.gitignore`
into the very repository the feature promises to leave alone.

Two details that follow from "hidden is a chosen state, not a fault":

- **Exit code stays 0.** The items hiding leaves unfixed are the setting working;
  `doctor --fix` must not fail a script on account of it. The overall verdict
  reads `hidden (Sidekick disabled here)`, never `needs attention`.
- **The summary line cannot contradict the skip notice.** When fixes were skipped
  and nothing else ran, the summary reads "Fixed nothing: N fixes skipped because
  this project is hidden", not "No fixable issues found" — there *was* something
  to fix, and hiding is why it was left.

The **plugin-liveness probe** is skipped in a hidden project and says so. It
spawns a billed `claude -p` subprocess with `cwd` inside the hidden repo, probing
for a hook that no-ops there by design, so the money and the 10–30 s stall buy a
guaranteed "inactive". `liveness` stays `null`, which the existing `isPluginLive`
and `unfixable` logic already read as "no verdict".

## 7. CLI surface

```
sidekick project hide [path]     # default: this project
sidekick project unhide [path]
sidekick project list            # all hidden projects + this project's status
sidekick project status          # is this project hidden, and why
```

All accept `--format=json`.

**Argument handling.** A leading `~` is expanded *before* the absolute-path test,
not after: `~/x` is not absolute, so an unexpanded tilde falls through to
`path.resolve(projectRoot, '~/x')` and gets stored as `<projectRoot>/~/x` — a
directory that does not exist, reported as a success. `~user` is deliberately not
expanded, because `canonicalizePath` does not expand it either and write and
match must agree on what the string means. Positional arguments arrive as
`string | number`: yargs-parser converts numeric positionals, so `hide 0` arrives
as the number `0` and a falsy test would hide the *current* repository instead.
Convert, never assert.

**Storage form.** Paths are stored `path.resolve`'d but **not** realpath'd —
canonicalisation belongs at match time. Baking a resolved symlink into the file
would silently rewrite what the user asked for and break if the link is later
repointed.

**Hiding from inside a linked worktree records the main repository.** Worktree
matching is one-directional: an entry for a main repository covers its linked
worktrees, but an entry for a worktree covers neither the main checkout nor its
siblings. Since this project mandates worktrees for agent work, recording the
worktree would store the path that hides the least — while the success message
promises that worktrees of it are covered too. The redirect is announced, not
silent; a silent rewrite of the user's argument is its own surprise. When git
cannot be asked (`unresolved`), the path is stored as given *with a warning* —
note this is deliberately **not** §4 case 1, because the user is explicitly
hiding: the entry always covers at least the path they named, and only the extra
coverage is lost.

`unhide` follows the same redirect, but only *after* the literal path fails to
match, so a hand-written entry naming the worktree itself is still removable by
name. Otherwise `hide` and `unhide` run from the same directory would not be
inverses.

**`hide` stops running daemons** — see §5.3. It does so whether or not the list
changed: "hidden" must mean "no daemon is running here" by the time the command
returns, and an already-listed project with a live daemon is exactly the state
that needs correcting.

**`unhide` re-checks rather than assuming.** Removing an entry is not the same as
becoming visible: the file is a list of roots, so unhiding `/a/b/c` leaves a
hidden `/a/b` in force. Both the changed and unchanged branches call
`isProjectHidden` again and report the real verdict, naming the ancestor entry
and the command that would remove it. `hidden` is the machine-readable field a
script trusts; it must not be a guess.

`hide` and `unhide` are idempotent.

## 8. Discoverability

A user who forgets a project is hidden will file a bug against themselves. Five
affordances prevent that:

1. **The `sidekick doctor` banner**, printed *first* and unconditionally (not
   gated on `--only`), because it reframes every check below it — "no daemon" and
   "hooks inactive" are the setting working. It names the matched entry, the file
   it lives in, and the command that undoes it. On a §4 case 1 verdict there is
   no entry to name, so it prints why the check could not complete instead.
2. **`doctor --only=hidden`**, a selectable check emitting one status line in
   every state (hidden with a match, hidden by fail-closed, not hidden with an
   unreadable list, not hidden) — so it is a usable "is Sidekick on here?" query
   rather than a filter that produces an empty report. Distinct from the banner,
   which cannot be selectable because it reframes the lines around it.
3. **The `{hidden}` statusline token**, present in both bundled default formats
   and coloured `dim`. Empty tokens collapse with their prefix and suffix, so it
   costs nothing in a normal project and reads `hidden | …` in a hidden one. When
   a custom format omits it, §5.5 routes the explanation to the log instead.
4. **The `project:hidden-suppressed` log event**, emitted on every suppressed hook
   with `surface`, `projectRoot`, `matchedPath` and `match`. Without it, "hidden
   on purpose" and "broken" are indistinguishable in the logs.
5. **`sidekick project list` and `status`**, which report this project's verdict
   alongside the list and distinguish the two failure directions of §4 in the
   sentence they print.

## 9. Dual scope

Hiding is coherent with the `.claude/` vs `~/.claude/` split because it is
resolved entirely from user scope and keyed on the project path. A user-scoped
plugin install and a project-scoped one behave identically: both route hooks
through `sidekick hook <name>`, and both hit the same guard.

Nothing is written into the hidden project, at either scope. That is the point.

## 10. Known gaps

Recorded here rather than left for someone to rediscover as a surprise.

1. **`sidekick statusline` still accrues per-session state.** The `runCli` gate in
   §5.2 is scoped to `parsed.command === 'hook'`, so a hidden project still gains
   `~/.sidekick/projects/<encoded>/sessions/<id>/` and a `cli-log-metrics.json` on
   every render — and that file's only consumer is `{logs}`, which hiding blanks.
   Nothing is written inside the repo, and no daemon or LLM is involved; the fix
   is to hoist the verdict for `statusline` the same way §5.2 does for `hook`.
2. **The suppression event cannot express a fail-closed verdict.**
   `ProjectHiddenSuppressedPayload.match` is `'exact' | 'ancestor' | 'worktree'`
   with no member for §4 case 1, so the hook guard emits `matchedPath: ''` and
   `match: 'exact'` when there is no match to report. Since this event is the only
   trace a hidden project leaves, that reading is actively misleading. Widening
   `HiddenProjectMatchKind` — or giving the payload its own `'unresolved'` member —
   is the fix.
