# AGENTS.md — packages/sidekick-cli/src

## Session Storage Scoping (`runtime.ts`)

Session state is routed to one of two locations depending on whether a project root is detected at CLI startup:

- **Project scope** (normal case): `~/.sidekick/projects/{encodedProjectPath}/sessions/{sessionId}/state/`
- **User scope** (no project detected): `~/.sidekick/sessions/{sessionId}/state/`

The branch lives in `runtime.ts` at the `sessionsDir` and `StateService` initialization (~lines 224–254). All session state files (`cli-log-metrics.json`, `session-summary.json`, etc.) flow through `stateService.sessionStatePath()` and inherit this routing automatically — there are no separate write paths per file.

If you see files under `~/.sidekick/sessions/` directly, the session ran without a resolvable `projectRoot` (e.g. CLI invoked outside a recognized project directory, or a hook fired before project root was established).
