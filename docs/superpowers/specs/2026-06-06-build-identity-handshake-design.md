# Build-identity handshake (dev + prod) — Design

**Bead:** sidekick-9gjc
**Status:** Approved design, ready for implementation plan.

## Problem

The CLI↔daemon version handshake is supposed to restart the daemon when the
running daemon's code no longer matches the CLI's code. It never fires —
**anywhere**.

Both sides derive their version from the root `package.json`:

- `packages/sidekick-core/src/daemon-client.ts:55` — `CLIENT_VERSION = require('../../../package.json').version`
- `packages/sidekick-daemon/src/daemon-helpers.ts:4` — `VERSION = require('../../../package.json').version`

compared in `checkVersion()` as `response.version === CLIENT_VERSION`.

The root `package.json` version is frozen at `0.1.0` and is never bumped. The
real, monotonically increasing version (`0.1.25`) lives only in
`packages/sidekick-dist/package.json` and is injected into the published bundle
by `bundle.mjs` as the esbuild define `__SIDEKICK_VERSION__`. That injected
constant is consumed **only** by the `--version` display in
`packages/sidekick-cli/src/cli.ts:32` — never by the handshake.

Consequences:

- **Dev:** rebuilding local code (`pnpm build`) does not change `0.1.0`, so the
  handshake sees a match and refuses to restart. The daemon keeps serving stale
  compiled code. This caused the `Unrecognized key: "cleanup"` bootstrap crash
  after a config schema change merged.
- **Prod:** the shipped bundle has the root `0.1.0` inlined into the handshake
  path (verified: `packages/sidekick-dist/dist/daemon.js` carries
  `version: "0.1.0"`). A user who upgrades `0.1.24 → 0.1.25` while a daemon is
  still alive also keeps running the old code — the same stale-daemon bug, for
  real npm users.

## Goal

Make the handshake compare an identity that actually changes when the daemon's
code changes — in both dev and prod — without introducing automatic version
bumps, and without adding meaningful per-invocation cost.

## Decisions

- **Fix both dev and prod.** The prod fix corrects a real latent stale-daemon
  bug, not just a dev-ergonomics annoyance.
- **No automatic version bumps.** Released versions are bumped deliberately at
  release time in `sidekick-dist`. The handshake simply consumes that existing
  version; dev uses a build fingerprint. No CI patch-bumps, no changesets, no
  PR-triggered version churn.
- **Approach: unified layered identity** through the existing handshake — one
  comparison site, one mental model.
- **Dev fingerprint: max mtime** across every workspace package's `dist`
  (globbed from `<repo-root>/packages/*/dist`) — self-discovering and unable to
  silently miss a package the daemon loads.

## Architecture

### Identity model

A single source of truth in `@sidekick/core` replaces the frozen
`require('../../../package.json').version` on both sides:

```ts
// build-identity.ts (new, in @sidekick/core)
declare const __SIDEKICK_VERSION__: string | undefined // injected by esbuild --define in prod bundles

export function computeBuildIdentity(): string {
  return typeof __SIDEKICK_VERSION__ !== 'undefined'
    ? __SIDEKICK_VERSION__              // prod: real published version, e.g. "0.1.25"
    : 'dev:' + computeDevFingerprint()  // dev: mtime fingerprint of on-disk dist
}
```

The handshake response shape is unchanged (`{ version, status }`); only the
value's derivation changes. The single comparison site stays in `checkVersion()`:
`response.version === CLIENT_VERSION`.

### Components and data flow

| Location | Change |
|---|---|
| `@sidekick/core` `build-identity.ts` (new) | `computeBuildIdentity()` + `computeDevFingerprint()` |
| `daemon-client.ts:55` | `CLIENT_VERSION = computeBuildIdentity()` — computed **fresh per hook** (CLI is a new process each invocation → always reflects current disk) |
| `daemon-helpers.ts:4` | `VERSION = computeBuildIdentity()` — module-level → **frozen at daemon startup** → represents the code the daemon actually loaded |

Flow: the daemon reports its frozen identity in the handshake → the CLI computes
the current on-disk identity → if they differ, the existing
`stop()` / `waitForShutdown()` / respawn path in `start()` fires. No new restart
machinery is introduced.

### Prod fix

Stop reading the frozen root `package.json`; read the already-injected
`__SIDEKICK_VERSION__`. `bundle.mjs` already defines it for both `bin.js` and
`daemon.js`, so an old `0.1.24` daemon vs a new `0.1.25` CLI finally mismatches
and restarts. The misleading "single source of truth for monorepo" comment at
`daemon-client.ts:53` is corrected.

In prod the dev branch is never reached: esbuild replaces the constant, so
`typeof "0.1.25" !== 'undefined'` is `true` and `computeDevFingerprint()` is
never invoked. The dev-branch code still exists in the bundle (its
`devFingerprint` default-param keeps a reference, so it is not tree-shaken), but
its `fs` walk never runs at runtime. **Zero filesystem cost in production.**

### Dev fingerprint

`computeDevFingerprint()`:

1. Anchor the repo root from the module's own location:
   `path.resolve(__dirname, '../../..')` — the same anchor the existing handshake
   code already uses (`daemon-client.ts` reads `../../../package.json` from
   `dist`). Core compiles to CommonJS, so `__dirname` is available.
2. Discover every workspace package's build output by listing
   `<repo-root>/packages/*/dist` (skipping packages with no `dist`).
   Self-discovering — a newly added package is automatically included, so the
   fingerprint cannot silently miss code the daemon loads. It may also include
   packages the daemon does not load, but in dev `pnpm build` rebuilds everything
   at once, so this only ever causes a harmless extra restart, never a miss.
3. Compute the **max mtime** across all files under those `dist` directories and
   return it as a compact string. Missing/unreadable ⇒ the `'nodist'` sentinel.

`@sidekick/core` does not depend on `@sidekick/daemon` (the dependency runs the
other way), so resolving the daemon package from core to walk its declared deps
is not reliable; anchoring at the repo root sidesteps that entirely. Both
processes anchor at the same resolved core location (pnpm symlinks resolve to the
real path, so `__dirname` matches in each), so they walk the identical set and
agree. The cost is a recursive mtime walk of `packages/*/dist` — filesystem
metadata only, no content reads — dominated by the IPC round-trip
`checkVersion()` already performs every hook.

**No restart loop:** after a restart the new daemon freezes `F1`, the CLI reads
`F1` → match → stable. mtime is stable for unchanged files, so an idle session
never thrashes. Partial builds (`pnpm --filter @sidekick/core build`) are caught
because the changed package's `dist` mtime advances and that package is in the
fingerprint set.

## Error handling

- `computeDevFingerprint()` **never throws**. Any `stat`/resolve failure yields a
  stable sentinel (`'nodist'`). Both sides observe the same sentinel ⇒ match ⇒ no
  spurious restart. This is load-bearing: `checkVersion()` treats a thrown error
  as mismatch→restart, so a throwing fingerprint would cause an infinite restart
  loop.
- The sandbox path is untouched — `start()` already early-returns in sandbox.

## Testing intent

Unit coverage for:

- `computeBuildIdentity()`: prod branch returns the injected version (fingerprint
  code is not reached); dev branch returns `dev:<fingerprint>`.
- The fingerprint: changes when any tracked `dist` file's mtime advances; is
  stable across repeated reads of unchanged files; reflects a change in any one
  of several `dist` directories (not just the first); returns the `'nodist'`
  sentinel and never throws on missing/unreadable dist.
- `checkVersion()`/`start()`: equal identities ⇒ no restart; a simulated dev
  rebuild (changed fingerprint) ⇒ restart path invoked.

Concrete test cases are drafted in the implementation plan using the
`writing-unit-tests` skill.

## Out of scope / noted

- Root and internal `package.json` versions remain at `0.1.0` (no auto-bump, per
  decision). They are simply no longer load-bearing for the handshake.
- `docs/design/DAEMON.md` §2.2 is updated to describe identity as
  version-or-fingerprint rather than "CLI version".
