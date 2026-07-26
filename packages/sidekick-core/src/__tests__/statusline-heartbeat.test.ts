/**
 * Tests for the statusline render heartbeat and the two-signal availability gate.
 *
 * The gate's original evidence was configuration alone, which is a PROXY for
 * "will a statusline render" and is false on the published plugin channel:
 * `sidekick-plugin/hooks/hooks.json` ships its own `statusLine` command, so
 * plugin-installed users have a live statusline and no settings-file footprint.
 * Config inspection returns a confident 'none' for every one of them.
 *
 * The decisive test here is `plugin-installed user`: config says none, a
 * heartbeat exists, and generation MUST proceed. Remove the heartbeat consult
 * from `statusline-availability.ts` and that test fails while every other test
 * in this repo still passes — which is precisely the bug it guards.
 */
import * as fs from 'node:fs/promises'
import * as path from 'node:path'
import os from 'node:os'
import { describe, expect, test, beforeEach, afterEach } from 'vitest'
import { projectStateDir } from '../sidekick-paths.js'
import {
  touchStatuslineHeartbeat,
  readStatuslineHeartbeat,
  hasRecentStatuslineRender,
  STATUSLINE_HEARTBEAT_TTL_MS,
} from '../statusline-heartbeat.js'
import { ClaudeCodeStatuslineProbe } from '../statusline-availability.js'
import type { StatuslineDetection } from '../plugin-detector.js'

const DAY_MS = 24 * 60 * 60 * 1000

/** A detector that reports a definitive "no statusline in settings" — the plugin-user case. */
const detectsNone = (): Promise<StatuslineDetection> =>
  Promise.resolve({ status: 'none', indeterminate: false, errors: [] })

describe('statusline heartbeat', () => {
  let projectDir: string
  let homeDir: string

  beforeEach(async () => {
    const base = process.env.TMPDIR ?? '/tmp/claude'
    await fs.mkdir(base, { recursive: true })
    projectDir = await fs.realpath(await fs.mkdtemp(path.join(base, 'hb-proj-')))
    homeDir = await fs.realpath(await fs.mkdtemp(path.join(base, 'hb-home-')))
  })

  afterEach(async () => {
    await fs.rm(projectDir, { recursive: true, force: true })
    await fs.rm(homeDir, { recursive: true, force: true })
  })

  test('absent heartbeat reads as null, not an error', async () => {
    expect(await readStatuslineHeartbeat(projectDir, homeDir)).toBeNull()
    expect(await hasRecentStatuslineRender(projectDir, homeDir)).toBe(false)
  })

  test('touch then read round-trips, creating the state dir', async () => {
    const now = Date.UTC(2026, 6, 26, 12, 0, 0)
    await touchStatuslineHeartbeat(projectDir, homeDir, undefined, now)

    const at = await readStatuslineHeartbeat(projectDir, homeDir)
    expect(at?.getTime()).toBe(now)
    expect(await hasRecentStatuslineRender(projectDir, homeDir, now)).toBe(true)
  })

  test('a corrupt heartbeat reads as null rather than throwing', async () => {
    const file = path.join(projectStateDir(projectDir, homeDir), 'state', 'statusline-heartbeat.json')
    await fs.mkdir(path.dirname(file), { recursive: true })
    await fs.writeFile(file, '{ not json')

    expect(await readStatuslineHeartbeat(projectDir, homeDir)).toBeNull()
    expect(await hasRecentStatuslineRender(projectDir, homeDir)).toBe(false)
  })

  test('a heartbeat inside the 7-day window is fresh; outside it is not', async () => {
    const written = Date.UTC(2026, 6, 20, 12, 0, 0)
    await touchStatuslineHeartbeat(projectDir, homeDir, undefined, written)

    // 6 days later - a returning user after a long weekend still counts.
    expect(await hasRecentStatuslineRender(projectDir, homeDir, written + 6 * DAY_MS)).toBe(true)
    // 8 days later - past the window.
    expect(await hasRecentStatuslineRender(projectDir, homeDir, written + 8 * DAY_MS)).toBe(false)
    expect(STATUSLINE_HEARTBEAT_TTL_MS).toBe(7 * DAY_MS)
  })

  test('a future-dated heartbeat counts as fresh (clock skew must not suppress)', async () => {
    const now = Date.UTC(2026, 6, 26, 12, 0, 0)
    await touchStatuslineHeartbeat(projectDir, homeDir, undefined, now + DAY_MS)

    expect(await hasRecentStatuslineRender(projectDir, homeDir, now)).toBe(true)
  })

  test('debounce skips a write inside the window and allows one after it', async () => {
    const first = Date.UTC(2026, 6, 26, 12, 0, 0)
    await touchStatuslineHeartbeat(projectDir, homeDir, undefined, first)

    await touchStatuslineHeartbeat(projectDir, homeDir, undefined, first + 5_000)
    expect((await readStatuslineHeartbeat(projectDir, homeDir))?.getTime()).toBe(first)

    await touchStatuslineHeartbeat(projectDir, homeDir, undefined, first + 20_000)
    expect((await readStatuslineHeartbeat(projectDir, homeDir))?.getTime()).toBe(first + 20_000)
  })

  test('an unwritable state root does not throw — a statusline must never fail', async () => {
    // A FILE where the state dir needs to be: mkdir will fail with ENOTDIR.
    const stateRoot = projectStateDir(projectDir, homeDir)
    await fs.mkdir(path.dirname(stateRoot), { recursive: true })
    await fs.writeFile(stateRoot, 'not a directory')

    await expect(touchStatuslineHeartbeat(projectDir, homeDir)).resolves.toBeUndefined()
  })
})

describe('two-signal availability gate', () => {
  let projectDir: string
  let homeDir: string

  beforeEach(async () => {
    const base = process.env.TMPDIR ?? '/tmp/claude'
    await fs.mkdir(base, { recursive: true })
    projectDir = await fs.realpath(await fs.mkdtemp(path.join(base, 'gate-proj-')))
    homeDir = await fs.realpath(await fs.mkdtemp(path.join(base, 'gate-home-')))
  })

  afterEach(async () => {
    await fs.rm(projectDir, { recursive: true, force: true })
    await fs.rm(homeDir, { recursive: true, force: true })
  })

  test('THE PLUGIN CASE: settings say none but a statusline rendered — must NOT suppress', async () => {
    // A plugin-installed user: hooks.json supplies the statusLine command, so no
    // settings file mentions sidekick and the detector is definitively 'none'.
    // Deleting the heartbeat consult in statusline-availability.ts makes this the
    // only failing test in the repo.
    await touchStatuslineHeartbeat(projectDir, homeDir)

    const probe = new ClaudeCodeStatuslineProbe({ projectDir, homeDir, ttlMs: 0, detect: detectsNone })
    const verdict = await probe.check()

    expect(verdict.available).toBe(true)
    expect(verdict.reason).toBe('recent-render')
  })

  test('settings say none and nothing ever rendered — suppress', async () => {
    const probe = new ClaudeCodeStatuslineProbe({ projectDir, homeDir, ttlMs: 0, detect: detectsNone })
    const verdict = await probe.check()

    expect(verdict.available).toBe(false)
    expect(verdict.reason).toBe('not-configured')
  })

  test('settings say none and the heartbeat is stale — suppress', async () => {
    await touchStatuslineHeartbeat(projectDir, homeDir, undefined, Date.now() - 8 * DAY_MS)

    const probe = new ClaudeCodeStatuslineProbe({ projectDir, homeDir, ttlMs: 0, detect: detectsNone })
    const verdict = await probe.check()

    expect(verdict.available).toBe(false)
    expect(verdict.reason).toBe('not-configured')
  })

  test('a throwing heartbeat probe leaves the config verdict standing, and does not reject', async () => {
    const probe = new ClaudeCodeStatuslineProbe({
      projectDir,
      homeDir,
      ttlMs: 0,
      detect: detectsNone,
      hasRecentRender: () => Promise.reject(new Error('disk on fire')),
    })

    const verdict = await probe.check()
    expect(verdict.available).toBe(false)
    expect(verdict.reason).toBe('not-configured')
  })

  test('a configured statusline never consults the heartbeat', async () => {
    let consulted = false
    const probe = new ClaudeCodeStatuslineProbe({
      projectDir,
      homeDir,
      ttlMs: 0,
      detect: () => Promise.resolve({ status: 'user' as const, indeterminate: false, errors: [] }),
      hasRecentRender: () => {
        consulted = true
        return Promise.resolve(false)
      },
    })

    const verdict = await probe.check()
    expect(verdict.available).toBe(true)
    expect(verdict.reason).toBe('configured')
    expect(consulted).toBe(false)
  })

  test('the default wiring reads a real heartbeat file (no injection)', async () => {
    // Guards the `?? hasRecentStatuslineRender` default the same way the sibling's
    // tests guard the `?? detectStatuslineConfiguration` default: injected-only
    // coverage would let a swapped or misrouted argument ship green.
    await touchStatuslineHeartbeat(projectDir, homeDir)

    const probe = new ClaudeCodeStatuslineProbe({ projectDir, homeDir, ttlMs: 0, detect: detectsNone })
    expect((await probe.check()).reason).toBe('recent-render')

    // A DIFFERENT project dir has no heartbeat, so the same wiring must suppress —
    // proving the verdict tracks the passed paths rather than anything ambient.
    const otherProject = await fs.realpath(
      await fs.mkdtemp(path.join(process.env.TMPDIR ?? '/tmp/claude', 'gate-other-'))
    )
    try {
      const otherProbe = new ClaudeCodeStatuslineProbe({
        projectDir: otherProject,
        homeDir,
        ttlMs: 0,
        detect: detectsNone,
      })
      expect((await otherProbe.check()).available).toBe(false)
    } finally {
      await fs.rm(otherProject, { recursive: true, force: true })
    }
  })
})
