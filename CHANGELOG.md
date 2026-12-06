# Changelog

All notable user-visible changes to `@scotthamilton77/sidekick` are listed here, newest first.
The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project uses
[Semantic Versioning](https://semver.org/).

## [Unreleased]

## [0.1.42] - 2026-10-03

### Added

- **reminders**: tell the agent how to handle a verification step that does not apply (sidekick-tkn8) ([#239](https://github.com/scotthamilton77/claude-code-sidekick/pull/239))

### Fixed

- **reminders**: match version-pinned tool tokens in VC patterns (sidekick-p8gd) ([#238](https://github.com/scotthamilton77/claude-code-sidekick/pull/238))

## [0.1.41] - 2026-09-13

### Fixed

- **plugin**: drop the never-honoured statusLine key from hooks.json (sidekick-sp08) ([#237](https://github.com/scotthamilton77/claude-code-sidekick/pull/237))

## [0.1.40] - 2026-08-13

### Fixed

- **metrics**: persist LLM metrics for providers that never succeeded (sidekick-wfm9) ([#228](https://github.com/scotthamilton77/claude-code-sidekick/pull/228))
- **defaults**: replace delisted grok-4.1-fast in cheap-fallback profile ([#229](https://github.com/scotthamilton77/claude-code-sidekick/pull/229))
- **providers**: classify quota failures distinctly from auth failures (sidekick-7c68) ([#230](https://github.com/scotthamilton77/claude-code-sidekick/pull/230))
- **defaults**: re-audit AVAILABLE MODELS table against live OpenRouter catalogue ([#232](https://github.com/scotthamilton77/claude-code-sidekick/pull/232))
- **providers**: tell a lapsed OpenRouter key from a wrong one (sidekick-7j6a)
- **cli**: drive the persona-poll timeout test with the fake clock (sidekick-bvfw) ([#234](https://github.com/scotthamilton77/claude-code-sidekick/pull/234))
- **providers**: tell an unread account from an uncapped key in the quota log (sidekick-8x98) ([#235](https://github.com/scotthamilton77/claude-code-sidekick/pull/235))

## [0.1.39] - 2026-08-09

### Fixed

- **core**: make managed .sidekick/.gitignore ignore itself (sidekick-oscy) ([#227](https://github.com/scotthamilton77/claude-code-sidekick/pull/227))

## [0.1.38] - 2026-08-09

Maintenance release with no user-visible changes.

## [0.1.37] - 2026-08-03

### Added

- **statusline**: fail-open statusline availability gate for snarky + resume ([#211](https://github.com/scotthamilton77/claude-code-sidekick/pull/211))
- hide projects so Sidekick is disabled within them (sidekick-hptm) ([#212](https://github.com/scotthamilton77/claude-code-sidekick/pull/212))

### Fixed

- **doctor**: report the user's effective session-summary config (sidekick-bva9) ([#219](https://github.com/scotthamilton77/claude-code-sidekick/pull/219))
- **persona**: mark the persona-transition placeholder staged so snarky self-heals (sidekick-4evz) ([#220](https://github.com/scotthamilton77/claude-code-sidekick/pull/220))
- **dev-mode**: register SubagentStart/SubagentStop hooks ([#221](https://github.com/scotthamilton77/claude-code-sidekick/pull/221))
- **cli**: announce dev-mode suppression on stderr (sidekick-6sjj) ([#222](https://github.com/scotthamilton77/claude-code-sidekick/pull/222))
- **cli**: answer --help at one chokepoint so no command can run instead (sidekick-rog3) ([#224](https://github.com/scotthamilton77/claude-code-sidekick/pull/224))
- **config**: report keys served by bundled per-feature defaults (sidekick-977x) ([#225](https://github.com/scotthamilton77/claude-code-sidekick/pull/225))

## [0.1.36] - 2026-07-26

### Fixed

- **reminders**: exclude content YAML from source_code_patterns; correct throttle comment ([#215](https://github.com/scotthamilton77/claude-code-sidekick/pull/215))
- **reminders**: deliver persona and user-profile blocks once per session opening ([#216](https://github.com/scotthamilton77/claude-code-sidekick/pull/216))
- **reminders**: correct indentation in YAML files for consistency
- **config**: stop silently discarding config-load diagnostics (all 3 call sites) + doctor check ([#217](https://github.com/scotthamilton77/claude-code-sidekick/pull/217))
- **reminders**: throttle on conversation turns and re-resolve reminder text ([#218](https://github.com/scotthamilton77/claude-code-sidekick/pull/218))

## [0.1.35] - 2026-07-22

### Added

- **statusline**: add rate-limit usage tokens with threshold gating ([#209](https://github.com/scotthamilton77/claude-code-sidekick/pull/209))
- **statusline**: update format to include rate limit reset times and change Nerd Fonts usage setting

## [0.1.34] - 2026-07-18

### Added

- **statusline**: model previously-dropped hook input fields ([#208](https://github.com/scotthamilton77/claude-code-sidekick/pull/208))
- **statusline**: include session cost in statusline format

## [0.1.33] - 2026-07-18

### Added

- **statusline**: surface model reasoning effort level ([#207](https://github.com/scotthamilton77/claude-code-sidekick/pull/207))

## [0.1.32] - 2026-07-18

### Fixed

- **config**: honor CLAUDE_CONFIG_DIR for user-scope Claude config resolution ([#206](https://github.com/scotthamilton77/claude-code-sidekick/pull/206))

## [0.1.31] - 2026-06-22

### Fixed

- **postcompact**: restore compact_boundary fallback + recompute snapshot ([#204](https://github.com/scotthamilton77/claude-code-sidekick/pull/204))
- **postcompact**: drop rejected additionalContext envelope + remove dead snapshot machinery ([#205](https://github.com/scotthamilton77/claude-code-sidekick/pull/205))

## [0.1.30] - 2026-06-21

### Added

- **session-summary**: gate persona/caveman/summary injection for non-interactive (claude -p) sessions ([#203](https://github.com/scotthamilton77/claude-code-sidekick/pull/203))

## [0.1.29] - 2026-06-19

### Added

- **sidekick**: reminders-only mode — enforce session-summary.enabled gate, add resumeMessages flag, scope-aware statusline setup ([#202](https://github.com/scotthamilton77/claude-code-sidekick/pull/202))

## [0.1.28] - 2026-06-18

### Fixed

- **caveman**: guard handleEvent against non-caveman-mode.json files ([#201](https://github.com/scotthamilton77/claude-code-sidekick/pull/201))

## [0.1.27] - 2026-06-16

### Added

- **caveman**: Phase 1 — config, CLI, reminder replacement, statusline (sidekick-xxfc) ([#196](https://github.com/scotthamilton77/claude-code-sidekick/pull/196))
- **caveman**: Phase 2 — live detection of the external caveman skill (sidekick-xxfc) ([#197](https://github.com/scotthamilton77/claude-code-sidekick/pull/197))
- **dev-mode**: fail-closed arbitration, build-identity doctor check, devMode statusline token, setup --write-status ([#199](https://github.com/scotthamilton77/claude-code-sidekick/pull/199))

### Fixed

- **caveman**: add CavemanWatcher — fix CLI seed cache staleness (sidekick-3brc) ([#198](https://github.com/scotthamilton77/claude-code-sidekick/pull/198))

## [0.1.26] - 2026-06-07

### Added

- **daemon**: schedule log + session pruning with configurable retention ([#190](https://github.com/scotthamilton77/claude-code-sidekick/pull/190))
- **hooks**: add PostCompact hook support — explicit compaction detection + session context re-injection ([#193](https://github.com/scotthamilton77/claude-code-sidekick/pull/193))
- **core**: split .sidekick into project config + user-scoped state (sidekick-5wi7) ([#194](https://github.com/scotthamilton77/claude-code-sidekick/pull/194))
- **personas**: add Garak and Captain Janeway personas ([#195](https://github.com/scotthamilton77/claude-code-sidekick/pull/195))
- **post-compact**: implement PostCompact hook for explicit compaction detection and context re-injection

### Fixed

- **daemon**: compare build identity in handshake (dev fingerprint + real prod version) ([#192](https://github.com/scotthamilton77/claude-code-sidekick/pull/192))

## [0.1.25] - 2026-06-01

Maintenance release with no user-visible changes.

## [0.1.24] - 2026-05-08

### Fixed

- **skills**: use npx invocation in plugin skills; widen dev-mode transform to all .md files

## [0.1.23] - 2026-05-07

### Added

- add Frank and Estelle Costanza personas ([#189](https://github.com/scotthamilton77/claude-code-sidekick/pull/189))

## [0.1.22] - 2026-05-04

### Added

- **skills**: tune sidekick routing descriptions and cross-refs ([#186](https://github.com/scotthamilton77/claude-code-sidekick/pull/186))

### Fixed

- **skills**: add 'persona rotation on /clear' trigger to sidekick-personas routing ([#188](https://github.com/scotthamilton77/claude-code-sidekick/pull/188))

## [0.1.21] - 2026-05-03

### Fixed

- **deps**: bump vite, postcss, picomatch, flatted for security advisories ([#184](https://github.com/scotthamilton77/claude-code-sidekick/pull/184))

## [0.1.20] - 2026-05-01

### Added

- **dev-mode**: add clean-all-projects command ([#162](https://github.com/scotthamilton77/claude-code-sidekick/pull/162))
- implement state snapshot viewer for Detail panel State tab ([#174](https://github.com/scotthamilton77/claude-code-sidekick/pull/174))
- **hooks**: subagent hook pipeline foundation (sidekick-z63.5) ([#175](https://github.com/scotthamilton77/claude-code-sidekick/pull/175))
- **epic**: introduce Subagent-Aware Sidekick epic with detailed child tasks and context
- migrate gitignore management to .sidekick/.gitignore ([#177](https://github.com/scotthamilton77/claude-code-sidekick/pull/177))
- surface recap bubbles for away_summary and compaction summaries ([#179](https://github.com/scotthamilton77/claude-code-sidekick/pull/179))
- **shared-providers**: finishReason observability + MalformedResponseError ([#181](https://github.com/scotthamilton77/claude-code-sidekick/pull/181))
- **llm**: replace deprecated gemini-2.0-flash-lite-001 default ([#182](https://github.com/scotthamilton77/claude-code-sidekick/pull/182))

### Fixed

- **doctor**: downgrade plugin+dev-mode coexistence from warning to info ([#161](https://github.com/scotthamilton77/claude-code-sidekick/pull/161))
- **doctor**: deep-compare used/scopes metadata during user status reconciliation ([#163](https://github.com/scotthamilton77/claude-code-sidekick/pull/163))
- **doctor**: migrate legacy string-format API key entries to object format ([#164](https://github.com/scotthamilton77/claude-code-sidekick/pull/164))
- **reminders**: move P&R stage/unstage triggers to ToolResult (#uot) ([#168](https://github.com/scotthamilton77/claude-code-sidekick/pull/168))
- **ui**: update detail panel when navigating via tool pair links ([#169](https://github.com/scotthamilton77/claude-code-sidekick/pull/169))
- **ui**: stale closure in scrollToIndex when detailPanel.expanded changes (#art) ([#170](https://github.com/scotthamilton77/claude-code-sidekick/pull/170))
- **session-logging**: post-ship bug fixes — race condition, rotation defaults, mixed-session timeline ([#176](https://github.com/scotthamilton77/claude-code-sidekick/pull/176))
- guard spawnClaudeCli against hook recursion via SIDEKICK_SUBPROCESS ([#178](https://github.com/scotthamilton77/claude-code-sidekick/pull/178))

## [0.1.19] - 2026-04-04

### Added

- per-session logging with ephemeral aggregate ([#160](https://github.com/scotthamilton77/claude-code-sidekick/pull/160))

## [0.1.18] - 2026-04-04

### Added

- **ui**: expand/collapse for tool inputs with JSON syntax highlighting ([#158](https://github.com/scotthamilton77/claude-code-sidekick/pull/158))

### Fixed

- **cli**: add EOF handling to promptSelect and promptInput ([#157](https://github.com/scotthamilton77/claude-code-sidekick/pull/157))
- **gitignore**: update .gitignore to include additional runtime and environment files delete(interactions): remove interactions.jsonl as it is no longer needed
- **doctor**: reconcile stale user-setup-status API key entries ([#159](https://github.com/scotthamilton77/claude-code-sidekick/pull/159))

## [0.1.17] - 2026-04-02

### Fixed

- **ui**: timeline display bug fixes (ju0, d0d, 03k) ([#135](https://github.com/scotthamilton77/claude-code-sidekick/pull/135))
- **core**: event lifecycle bug fixes (gca, 8or, ckw) ([#136](https://github.com/scotthamilton77/claude-code-sidekick/pull/136))
- **core**: replace latency buffer string key with nested Map ([#129](https://github.com/scotthamilton77/claude-code-sidekick/pull/129))
- **reminders**: add error handling to stageToolsForFiles inner loop ([#130](https://github.com/scotthamilton77/claude-code-sidekick/pull/130))
- **cli**: replace raw stdin prompt with readline to prevent hang on EOF ([#132](https://github.com/scotthamilton77/claude-code-sidekick/pull/132))
- **core**: fix flush() silent log loss and restore dropped log-event fields ([#137](https://github.com/scotthamilton77/claude-code-sidekick/pull/137))
- **core**: suppress UserPrompt for excluded builtin commands ([#146](https://github.com/scotthamilton77/claude-code-sidekick/pull/146))
- **statusline**: restore renderedText and hookInput in statusline:rendered events ([#147](https://github.com/scotthamilton77/claude-code-sidekick/pull/147))
- **session-summary**: remove double-logging on snarky/resume error paths ([#150](https://github.com/scotthamilton77/claude-code-sidekick/pull/150))
- **setup-status**: rename user-scope file to prevent collision ([#155](https://github.com/scotthamilton77/claude-code-sidekick/pull/155))
- **daemon**: close timing races in LLM provider init and shutdown ([#156](https://github.com/scotthamilton77/claude-code-sidekick/pull/156))

## [0.1.16] - 2026-03-29

### Added

- **reminders**: command runner-aware pattern matching ([#127](https://github.com/scotthamilton77/claude-code-sidekick/pull/127))

### Fixed

- **ui**: standardize start/finish labels and statusline text ([#123](https://github.com/scotthamilton77/claude-code-sidekick/pull/123))
- **ui**: improve hook detail panel with expandable values ([#124](https://github.com/scotthamilton77/claude-code-sidekick/pull/124))
- **session-summary**: correct lifecycle event pairing and decision labels ([#125](https://github.com/scotthamilton77/claude-code-sidekick/pull/125))
- **reminders**: deduplicate staging, capture consumed text, fix decision ordering ([#126](https://github.com/scotthamilton77/claude-code-sidekick/pull/126))

## [0.1.15] - 2026-03-28

### Added

- **statusline**: add branchWT split colorization, remove worktreeOrBranch
- **types**: rename DecisionRecordedPayload.detail to subsystem, make title required ([#117](https://github.com/scotthamilton77/claude-code-sidekick/pull/117))
- capture hook inputs and return values in timeline detail panel ([#119](https://github.com/scotthamilton77/claude-code-sidekick/pull/119))

### Fixed

- **ui**: update 'sidekick ui' command to launch Vite dev server
- **ui**: classify slash commands as conversation with user-chat bubble styling ([#111](https://github.com/scotthamilton77/claude-code-sidekick/pull/111))
- prevent spurious BulkProcessingComplete after /clear, add lifecycle events ([#112](https://github.com/scotthamilton77/claude-code-sidekick/pull/112))
- **ui**: improve decision event phrasing in timeline ([#113](https://github.com/scotthamilton77/claude-code-sidekick/pull/113))
- **ui**: DecisionDetail fallback and transcript-api test coverage ([#114](https://github.com/scotthamilton77/claude-code-sidekick/pull/114))
- **reminders**: filter spurious unstaged events in timeline ([#116](https://github.com/scotthamilton77/claude-code-sidekick/pull/116))
- **staging**: suppress duplicate reminder:staged events on re-stage ([#118](https://github.com/scotthamilton77/claude-code-sidekick/pull/118))
- **session-analysis**: rename to Session Analysis and fix event ordering ([#120](https://github.com/scotthamilton77/claude-code-sidekick/pull/120))
- **timeline**: standardize LLM operation start/finish labels ([#122](https://github.com/scotthamilton77/claude-code-sidekick/pull/122))

## [0.1.14] - 2026-03-22

### Fixed

- **ui**: add structured logging to silent catch blocks in sessions-api (#01e) ([#107](https://github.com/scotthamilton77/claude-code-sidekick/pull/107))
- **ui**: add change detection guard to useSessions setState calls ([#108](https://github.com/scotthamilton77/claude-code-sidekick/pull/108))

## [0.1.13] - 2026-03-21

### Fixed

- **logging**: add sessionId context to logEvent calls in orchestrator and daemon error handler ([#102](https://github.com/scotthamilton77/claude-code-sidekick/pull/102))
- **statusline**: derive tokensStatus from context window fraction ([#103](https://github.com/scotthamilton77/claude-code-sidekick/pull/103))

## [0.1.12] - 2026-03-21

### Fixed

- **reminders**: re-stage per-tool vc reminders alongside wrapper on UserPromptSubmit ([#101](https://github.com/scotthamilton77/claude-code-sidekick/pull/101))

## [0.1.11] - 2026-03-15

### Added

- **ui**: TB1 — wire SessionSelector to real filesystem data (PR #89)
- **ui**: TB2 — timeline with real NDJSON events
- **ui**: TB3 — transcript panel with real Claude Code data ([#94](https://github.com/scotthamilton77/claude-code-sidekick/pull/94))
- **ui**: UI/UX coherence — transcript enhancements, filters, gutter connectors ([#97](https://github.com/scotthamilton77/claude-code-sidekick/pull/97))
- **ui**: user message subtype taxonomy in transcript panel ([#98](https://github.com/scotthamilton77/claude-code-sidekick/pull/98))
- **ui**: click-sync any transcript line to nearest timeline event ([#99](https://github.com/scotthamilton77/claude-code-sidekick/pull/99))

### Fixed

- **ui**: address PR #90 review — error state, path validation, test payload
- **ui**: path traversal validation and query string route matching ([#92](https://github.com/scotthamilton77/claude-code-sidekick/pull/92))
- **ui**: URL validation, empty-project edge case, doc alignment ([#96](https://github.com/scotthamilton77/claude-code-sidekick/pull/96))
- **staging**: bind sessionId context to logger for reminder:staged events ([#100](https://github.com/scotthamilton77/claude-code-sidekick/pull/100))

## [0.1.10] - 2026-03-14

### Added

- **events**: wire factory-only event types to logEvent() emission points ([#69](https://github.com/scotthamilton77/claude-code-sidekick/pull/69))
- **types**: add reminder:not-staged event type ([#32](https://github.com/scotthamilton77/claude-code-sidekick/pull/32))
- **reminders**: add reminderNotStaged event factory
- **reminders**: emit reminder:not-staged in track-verification-tools
- **reminders**: emit reminder:not-staged in stage-pause-and-reflect
- **reminders**: emit reminder:not-staged in stage-stop-bash-changes
- **reminders**: emit reminder:not-staged in stage-persona-reminders
- **reminders**: emit reminder:not-staged in unstage-verify-completion
- **types**: enrich ReminderStagedPayload with reason, triggeredBy, thresholdState
- **types**: enrich ReminderUnstagedPayload with triggeredBy, toolState
- **types**: enrich ReminderConsumedPayload with classificationResult
- **events**: wire enriched fields to reminder:staged emission points
- **events**: wire enriched fields to reminder:unstaged emission points
- **events**: wire classificationResult to reminder:consumed emission

## [0.1.9] - 2026-03-13

### Added

- **types**: add canonical UIEventType union and payload interfaces ([#55](https://github.com/scotthamilton77/claude-code-sidekick/pull/55))
- align event naming with canonical category:action contract ([#58](https://github.com/scotthamilton77/claude-code-sidekick/pull/58))
- emit structured error:occurred events from daemon ([#60](https://github.com/scotthamilton77/claude-code-sidekick/pull/60))
- **daemon**: emit structured events for decisions, reminders, personas, and snarky messages ([#61](https://github.com/scotthamilton77/claude-code-sidekick/pull/61))
- add project registry for UI discovery ([#62](https://github.com/scotthamilton77/claude-code-sidekick/pull/62))

### Fixed

- **cli**: return exitCode 1 from showPersonaHelp on error paths ([#50](https://github.com/scotthamilton77/claude-code-sidekick/pull/50))
- **cli**: flush logger before exit to ensure async file transport writes complete

## [0.1.8] - 2026-03-08

### Fixed

- **personas**: enforce universe-fidelity in persona voice prompts ([#48](https://github.com/scotthamilton77/claude-code-sidekick/pull/48))

## [0.1.7] - 2026-03-08

### Added

- **statusline**: template enhancements with truncation, wrapping, and worktree tokens ([#45](https://github.com/scotthamilton77/claude-code-sidekick/pull/45))

### Fixed

- **reminders**: use invocation-time context in throttle-restage handlers ([#44](https://github.com/scotthamilton77/claude-code-sidekick/pull/44))
- **reminders**: add isDaemonContext guard at invocation time for throttle handlers ([#46](https://github.com/scotthamilton77/claude-code-sidekick/pull/46))
- **config**: stop gitignoring project-scoped features.yaml ([#47](https://github.com/scotthamilton77/claude-code-sidekick/pull/47))
- **statusline**: convert \n escape sequences to actual newlines in format templates
- **statusline**: increase wrapAt limit for title and summary in format string

## [0.1.6] - 2026-03-08

### Added

- **reminders**: generalize throttle to support any reminder ([#34](https://github.com/scotthamilton77/claude-code-sidekick/pull/34))
- **personas**: add Arthur Dent, Quark, Gowron, and Borg Queen ([#35](https://github.com/scotthamilton77/claude-code-sidekick/pull/35))
- **personas**: add Q, Commander Adama, Groucho Marx, and Freud ([#36](https://github.com/scotthamilton77/claude-code-sidekick/pull/36))
- **personas**: add Friends TV show personas ([#37](https://github.com/scotthamilton77/claude-code-sidekick/pull/37))

### Fixed

- resolve all P0 bugs and code hygiene issues ([#38](https://github.com/scotthamilton77/claude-code-sidekick/pull/38))
- **gitignore**: unversion .sidekick/features.yaml ([#39](https://github.com/scotthamilton77/claude-code-sidekick/pull/39))
- P0 batch 2 — code review follow-ups from PR #38 ([#40](https://github.com/scotthamilton77/claude-code-sidekick/pull/40))

## [0.1.5] - 2026-03-07

### Added

- **ui**: v2 four-panel prototype with LED gutter ([#28](https://github.com/scotthamilton77/claude-code-sidekick/pull/28))
- **persona**: pin persona through context clear ([#29](https://github.com/scotthamilton77/claude-code-sidekick/pull/29))
- **statusline**: update format for improved output clarity
- **reminders**: throttle user-prompt-submit by transcript message count ([#31](https://github.com/scotthamilton77/claude-code-sidekick/pull/31))
- **reminders**: implement generic reminder throttle mechanism with YAML configuration

### Fixed

- **reminders**: prevent orphaned verify-completion wrapper (sidekick-tw9t) ([#30](https://github.com/scotthamilton77/claude-code-sidekick/pull/30))
- **persona**: pin persona through /clear ([#32](https://github.com/scotthamilton77/claude-code-sidekick/pull/32))

## [0.1.4] - 2026-03-07

### Fixed

- **session-summary**: add title stability bias to prevent procedural drift
- **statusline**: include output tokens and guard against incomplete cache data in context % ([#23](https://github.com/scotthamilton77/claude-code-sidekick/pull/23))
- **reminders**: structured VC tool patterns with anchored token matching ([#25](https://github.com/scotthamilton77/claude-code-sidekick/pull/25))

## [0.1.3] - 2026-03-04

### Added

- **skills**: add sidekick-persona-craft skill for persona creation and enrichment ([#20](https://github.com/scotthamilton77/claude-code-sidekick/pull/20))

### Fixed

- **deps**: upgrade rollup and minimatch to resolve high-severity CVEs ([#19](https://github.com/scotthamilton77/claude-code-sidekick/pull/19))
- **context-metrics**: parse /context from CLI stdout instead of transcript ([#21](https://github.com/scotthamilton77/claude-code-sidekick/pull/21))

## [0.1.2] - 2026-03-02

### Added

- add sidekick personas and reference documentation
- add persona pinning (pin/unpin) commands ([#16](https://github.com/scotthamilton77/claude-code-sidekick/pull/16))
- **personas**: enrich all 27 personas with authentic quotes and vivid profiles ([#18](https://github.com/scotthamilton77/claude-code-sidekick/pull/18))

### Fixed

- **cli**: remove duplicate colons from user profile setup prompts ([#15](https://github.com/scotthamilton77/claude-code-sidekick/pull/15))
- **personas**: widen weights type and sync exclusion docs ([#17](https://github.com/scotthamilton77/claude-code-sidekick/pull/17))

## [0.1.1] - 2026-03-01

### Added

- **issues**: add weighted persona selection feature with configurable weights
- **session-summary**: add persona-specific LLM profile overrides
- **llm**: rename fallbacks to fallbackProfiles, add cascade resolution
- **personas**: add weighted persona selection with configurable weights ([#5](https://github.com/scotthamilton77/claude-code-sidekick/pull/5))
- **personas**: implement weighted persona selection with configurable weights
- brand resume messages with source persona and attribution wrapper ([#8](https://github.com/scotthamilton77/claude-code-sidekick/pull/8))
- **config**: add config get/set/unset/list CLI commands ([#9](https://github.com/scotthamilton77/claude-code-sidekick/pull/9))
- **personas**: add sidekick-personas intent-driven skill ([#10](https://github.com/scotthamilton77/claude-code-sidekick/pull/10))
- add optional user profile for persona personalization ([#14](https://github.com/scotthamilton77/claude-code-sidekick/pull/14))

### Fixed

- **session-summary**: update example weights for persona selection
- **personas**: validate weight inputs and fix JSDoc mismatch ([#12](https://github.com/scotthamilton77/claude-code-sidekick/pull/12))

## [0.1.0] - 2026-02-22

### Added

- **publish**: add --no-bump flag to publish current version as-is

## Earlier releases

Pre-release versions 0.0.8-alpha.8 through 0.0.8-alpha.18 predate this changelog; see the [commit history](https://github.com/scotthamilton77/claude-code-sidekick/commits/v0.0.8-alpha.18).
