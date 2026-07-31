/**
 * Tests for the statusline availability probe and gate function.
 *
 * The overwhelming majority of these assert the FAIL-OPEN contract: the only
 * input allowed to produce `available: false` is a definitive "no statusline
 * configured". Everything else — throws, unreadable files, malformed JSON,
 * unrecognised shapes, missing probes — must generate.
 *
 * @see packages/sidekick-core/src/statusline-availability.ts
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import {
  ClaudeCodeStatuslineProbe,
  checkStatuslineAvailability,
  DEFAULT_STATUSLINE_TTL_MS,
  type StatuslineDetector,
} from '../statusline-availability.js'
import { detectStatuslineConfiguration, detectActualStatusline } from '../plugin-detector.js'
import type { StatuslineDetection } from '../plugin-detector.js'
import type { StatuslineAvailabilityProbe } from '@sidekick/types'
import { createFakeLogger } from '@sidekick/testing-fixtures'

/** Detector stub returning a fixed detection. */
function detectorReturning(detection: StatuslineDetection): StatuslineDetector {
  return () => Promise.resolve(detection)
}

/**
 * A promise the test settles by hand, so a probe can be held OPEN across an
 * `invalidate()`. Nothing else can reconstruct that race deterministically.
 */
function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((r) => {
    resolve = r
  })
  return { promise, resolve }
}

const definitiveNone: StatuslineDetection = { status: 'none', indeterminate: false, errors: [] }

describe('ClaudeCodeStatuslineProbe', () => {
  describe('skips ONLY on a definitive none', () => {
    it('reports unavailable when detection definitively finds no statusline', async () => {
      const probe = new ClaudeCodeStatuslineProbe({
        projectDir: '/p',
        homeDir: '/h',
        detect: detectorReturning(definitiveNone),
      })

      const result = await probe.check()

      expect(result).toEqual({ available: false, scope: 'none', reason: 'not-configured' })
    })
  })

  describe('generates when a statusline is configured', () => {
    // Every member of StatuslineStatus that means "configured somewhere" — and
    // that INCLUDES 'local' (a statusline in <project>/.claude/settings.local.json),
    // which was once absent from the probe's configured-status table. An absent
    // member does not merely fail to be recognised: it falls through to the
    // terminal "unrecognised shape" branch, which warn-logs and reports
    // `reason: 'detection-error'` for a completely healthy statusline.
    //
    // Hence the warn assertion. `available: true` on its own CANNOT distinguish
    // "recognised as configured" from "unrecognised, so failed open" — both
    // generate. Only the reason and the silence of the log tell them apart.
    it.each(['user', 'project', 'local', 'both'] as const)('reports available for scope %s', async (status) => {
      const logger = createFakeLogger()
      const probe = new ClaudeCodeStatuslineProbe({
        projectDir: '/p',
        homeDir: '/h',
        logger,
        detect: detectorReturning({ status, indeterminate: false, errors: [] }),
      })

      const result = await probe.check()

      expect(result).toEqual({ available: true, scope: status, reason: 'configured' })
      expect(logger.warn).not.toHaveBeenCalled()
    })
  })

  describe('fail-open: every error path still generates', () => {
    it('generates when the detector throws', async () => {
      const probe = new ClaudeCodeStatuslineProbe({
        projectDir: '/p',
        homeDir: '/h',
        detect: () => Promise.reject(new Error('boom')),
      })

      const result = await probe.check()

      expect(result.available).toBe(true)
      expect(result.reason).toBe('detection-error')
      expect(result.error).toContain('boom')
    })

    it('generates when the detector throws synchronously', async () => {
      const probe = new ClaudeCodeStatuslineProbe({
        projectDir: '/p',
        homeDir: '/h',
        detect: () => {
          throw new Error('sync boom')
        },
      })

      const result = await probe.check()

      expect(result.available).toBe(true)
      expect(result.reason).toBe('detection-error')
    })

    it('generates when detection is indeterminate (unreadable settings)', async () => {
      const probe = new ClaudeCodeStatuslineProbe({
        projectDir: '/p',
        homeDir: '/h',
        detect: detectorReturning({
          status: 'none',
          indeterminate: true,
          errors: [{ path: '/h/.claude/settings.json', error: 'EACCES' }],
        }),
      })

      const result = await probe.check()

      expect(result.available).toBe(true)
      expect(result.reason).toBe('detection-error')
      expect(result.error).toContain('EACCES')
    })

    it('generates when the detector returns an unrecognised status', async () => {
      const probe = new ClaudeCodeStatuslineProbe({
        projectDir: '/p',
        homeDir: '/h',
        detect: detectorReturning({
          status: 'wat' as StatuslineDetection['status'],
          indeterminate: false,
          errors: [],
        }),
      })

      const result = await probe.check()

      expect(result.available).toBe(true)
      expect(result.reason).toBe('detection-error')
    })

    it('generates when the detector resolves undefined', async () => {
      const probe = new ClaudeCodeStatuslineProbe({
        projectDir: '/p',
        homeDir: '/h',
        detect: (() => Promise.resolve(undefined)) as unknown as StatuslineDetector,
      })

      const result = await probe.check()

      expect(result.available).toBe(true)
      expect(result.reason).toBe('detection-error')
    })

    it('prefers a found statusline over an indeterminate sibling file', async () => {
      const probe = new ClaudeCodeStatuslineProbe({
        projectDir: '/p',
        homeDir: '/h',
        detect: detectorReturning({
          status: 'user',
          indeterminate: false,
          errors: [{ path: '/p/.claude/settings.local.json', error: 'bad json' }],
        }),
      })

      const result = await probe.check()

      expect(result.available).toBe(true)
      expect(result.reason).toBe('configured')
    })
  })

  describe('caching', () => {
    beforeEach(() => {
      vi.useFakeTimers()
    })

    afterEach(() => {
      vi.useRealTimers()
    })

    it('serves a cached verdict within the TTL', async () => {
      const detect = vi.fn(() => Promise.resolve(definitiveNone))
      const probe = new ClaudeCodeStatuslineProbe({ projectDir: '/p', homeDir: '/h', detect })

      await probe.check()
      await probe.check()
      await probe.check()

      expect(detect).toHaveBeenCalledTimes(1)
    })

    it('re-detects after the TTL expires', async () => {
      const detect = vi.fn(() => Promise.resolve(definitiveNone))
      const probe = new ClaudeCodeStatuslineProbe({ projectDir: '/p', homeDir: '/h', detect, ttlMs: 1000 })

      await probe.check()
      vi.advanceTimersByTime(1001)
      await probe.check()

      expect(detect).toHaveBeenCalledTimes(2)
    })

    it('picks up a statusline added mid-session once the TTL lapses', async () => {
      const detect = vi
        .fn<StatuslineDetector>()
        .mockResolvedValueOnce(definitiveNone)
        .mockResolvedValue({ status: 'user', indeterminate: false, errors: [] })
      const probe = new ClaudeCodeStatuslineProbe({ projectDir: '/p', homeDir: '/h', detect })

      expect((await probe.check()).available).toBe(false)

      // Anything under the TTL is still the stale "no statusline" verdict...
      vi.advanceTimersByTime(DEFAULT_STATUSLINE_TTL_MS - 1)
      expect((await probe.check()).available).toBe(false)

      // ...and the window is bounded by the TTL, not the daemon's lifetime.
      vi.advanceTimersByTime(2)
      expect((await probe.check()).available).toBe(true)
    })

    it('re-detects after invalidate()', async () => {
      const detect = vi.fn(() => Promise.resolve(definitiveNone))
      const probe = new ClaudeCodeStatuslineProbe({ projectDir: '/p', homeDir: '/h', detect })

      await probe.check()
      probe.invalidate()
      await probe.check()

      expect(detect).toHaveBeenCalledTimes(2)
    })

    it('does not cache when ttlMs is 0', async () => {
      const detect = vi.fn(() => Promise.resolve(definitiveNone))
      const probe = new ClaudeCodeStatuslineProbe({ projectDir: '/p', homeDir: '/h', detect, ttlMs: 0 })

      await probe.check()
      await probe.check()

      expect(detect).toHaveBeenCalledTimes(2)
    })

    it('coalesces concurrent misses onto a single detection', async () => {
      const detect = vi.fn(() => Promise.resolve(definitiveNone))
      const probe = new ClaudeCodeStatuslineProbe({ projectDir: '/p', homeDir: '/h', detect })

      const results = await Promise.all([probe.check(), probe.check(), probe.check()])

      expect(detect).toHaveBeenCalledTimes(1)
      expect(results.every((r) => r.available === false)).toBe(true)
    })

    it('still coalesces concurrent misses that do NOT straddle an invalidate()', async () => {
      // The memoisation itself must survive the invalidate() fix below: callers
      // arriving while a probe is genuinely outstanding still share it.
      const first = deferred<StatuslineDetection>()
      const detect = vi.fn<StatuslineDetector>().mockReturnValue(first.promise)
      const probe = new ClaudeCodeStatuslineProbe({ projectDir: '/p', homeDir: '/h', detect })

      const a = probe.check()
      const b = probe.check()
      const c = probe.check()

      expect(detect).toHaveBeenCalledTimes(1)

      first.resolve(definitiveNone)
      const results = await Promise.all([a, b, c])

      expect(detect).toHaveBeenCalledTimes(1)
      expect(results.every((r) => r.available === false)).toBe(true)
    })

    it('does not let a probe outstanding across invalidate() re-cache its pre-change verdict', async () => {
      // invalidate() nulling the cache alone is not enough. The probe that was
      // already reading settles AFTERWARDS and writes its stale verdict back,
      // with a full fresh TTL — so the invalidation is silently undone a
      // millisecond after it was requested.
      const first = deferred<StatuslineDetection>()
      const detect = vi
        .fn<StatuslineDetector>()
        .mockReturnValueOnce(first.promise)
        .mockResolvedValue({ status: 'user', indeterminate: false, errors: [] })
      const probe = new ClaudeCodeStatuslineProbe({ projectDir: '/p', homeDir: '/h', detect })

      const outstanding = probe.check()

      // The statusline is configured while that first read is still in flight.
      probe.invalidate()

      // Only now does the pre-change read complete, with the pre-change answer.
      // Its own caller legitimately receives it — it asked before the change.
      first.resolve(definitiveNone)
      expect((await outstanding).available).toBe(false)

      // But the NEXT caller must see the world as it is now.
      const after = await probe.check()

      expect(after).toEqual({ available: true, scope: 'user', reason: 'configured' })
      expect(detect).toHaveBeenCalledTimes(2)
    })

    it('does not hand the next caller a probe that predates the invalidate()', async () => {
      // The other half of the same defect: while the pre-change probe is still
      // outstanding, `check()` must not subscribe to it. Doing so answers a
      // post-invalidation question with a pre-invalidation read.
      const first = deferred<StatuslineDetection>()
      const detect = vi
        .fn<StatuslineDetector>()
        .mockReturnValueOnce(first.promise)
        .mockResolvedValue({ status: 'user', indeterminate: false, errors: [] })
      const probe = new ClaudeCodeStatuslineProbe({ projectDir: '/p', homeDir: '/h', detect })

      const outstanding = probe.check()
      probe.invalidate()

      const after = probe.check()

      // A second detection started immediately, rather than joining the first.
      expect(detect).toHaveBeenCalledTimes(2)

      first.resolve(definitiveNone)
      expect((await outstanding).available).toBe(false)
      expect((await after).available).toBe(true)
    })

    it('does not let a probe disowned by invalidate() retire its successor when it settles late', async () => {
      // The OTHER half of `check()`'s finally: it must retire only its own
      // handle. The two tests above both let the disowned probe settle before
      // the successor starts, so `this.inFlight === inFlight` was never false
      // when the finally ran, and deleting the condition changed nothing. Here
      // the disowned probe settles LAST — clearing `inFlight` unconditionally
      // then drops the live successor, and the next caller opens a THIRD read
      // instead of joining it. Every verdict is identical either way, so only
      // the detection count can see this.
      const first = deferred<StatuslineDetection>()
      const second = deferred<StatuslineDetection>()
      const configured: StatuslineDetection = { status: 'user', indeterminate: false, errors: [] }
      const detect = vi
        .fn<StatuslineDetector>()
        .mockReturnValueOnce(first.promise)
        .mockReturnValueOnce(second.promise)
        .mockResolvedValue(configured)
      const probe = new ClaudeCodeStatuslineProbe({ projectDir: '/p', homeDir: '/h', detect })

      const outstanding = probe.check()
      probe.invalidate() // disowns the first probe
      const successor = probe.check() // the live probe, still outstanding
      expect(detect).toHaveBeenCalledTimes(2)

      // Only now does the disowned probe settle.
      first.resolve(definitiveNone)
      expect((await outstanding).available).toBe(false)

      // A caller arriving after that must join the successor, not start again.
      const joined = probe.check()
      expect(detect).toHaveBeenCalledTimes(2)

      second.resolve(configured)
      expect((await successor).available).toBe(true)
      expect((await joined).available).toBe(true)
    })

    it('does not cache a rejected detection as permanent', async () => {
      const detect = vi
        .fn<StatuslineDetector>()
        .mockRejectedValueOnce(new Error('transient'))
        .mockResolvedValue({ status: 'user', indeterminate: false, errors: [] })
      const probe = new ClaudeCodeStatuslineProbe({ projectDir: '/p', homeDir: '/h', detect, ttlMs: 0 })

      expect((await probe.check()).reason).toBe('detection-error')
      expect((await probe.check()).reason).toBe('configured')
    })
  })
})

describe('ClaudeCodeStatuslineProbe — default detector wiring (no injected detect)', () => {
  // Every test above injects a fake `detect`, so none of them ever exercises
  // `this.detect = options.detect ?? detectStatuslineConfiguration` (the ONLY
  // path any real user takes) or the order in which the probe forwards its own
  // `projectDir`/`homeDir` to that detector. `detectStatuslineConfiguration`
  // reads THREE settings files: `<homeDir>/.claude/settings.json` for the user
  // scope, and BOTH `<projectDir>/.claude/settings.json` (shared, checked into
  // the repo) and `<projectDir>/.claude/settings.local.json` (private) for the
  // project scope. `projectDir` and `homeDir` are adjacent same-typed string
  // parameters, so a transposition of the call at
  // `this.detect(this.projectDir, this.homeDir)` would silently swap which
  // directory is searched for which file, and nothing in the type system would
  // catch it. These tests construct the probe with NO `detect` override and
  // use deliberately distinct, asymmetrically-populated temp directories, so a
  // transposition produces a different (wrong) answer rather than coincidentally
  // matching. Each of the three files gets its own case, so deleting any one of
  // the three reads fails a test.
  let tmpDir: string
  let projectDir: string
  let homeDir: string

  beforeEach(async () => {
    // Neutralize any ambient CLAUDE_CONFIG_DIR. `claudeConfigDir(homeDir)`
    // short-circuits to that variable when it is set, so on a developer machine
    // that exports it, every user-scope fixture below would be written to a
    // tmpdir the code never reads while the "definitive none" cases silently
    // read the developer's REAL ~/.claude — passing or failing on the state of
    // someone's laptop. Same idiom as plugin-detector.test.ts.
    vi.stubEnv('CLAUDE_CONFIG_DIR', '')
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'sk-statusline-default-wiring-'))
    // Deliberately dissimilar names/structure - not "dir-a"/"dir-b" - so a
    // reader (or a diff) can immediately tell which is which, and so a swap
    // cannot coincidentally read the right file from the wrong variable.
    homeDir = path.join(tmpDir, 'the-users-home-directory')
    projectDir = path.join(tmpDir, 'a-totally-different-project-checkout')
    await fs.mkdir(path.join(homeDir, '.claude'), { recursive: true })
    await fs.mkdir(path.join(projectDir, '.claude'), { recursive: true })
  })

  afterEach(async () => {
    vi.unstubAllEnvs()
    await fs.rm(tmpDir, { recursive: true, force: true })
  })

  const userSettingsPath = (): string => path.join(homeDir, '.claude', 'settings.json')
  const projectSharedSettingsPath = (): string => path.join(projectDir, '.claude', 'settings.json')
  const projectSettingsPath = (): string => path.join(projectDir, '.claude', 'settings.local.json')
  const sidekickStatusLine = (): string =>
    JSON.stringify({ statusLine: { command: 'npx @scotthamilton77/sidekick statusline' } })

  it('reports available/scope "user" for a real statusline at <homeDir>/.claude/settings.json', async () => {
    await fs.writeFile(userSettingsPath(), sidekickStatusLine())

    const probe = new ClaudeCodeStatuslineProbe({ projectDir, homeDir })
    const result = await probe.check()

    expect(result).toEqual({ available: true, scope: 'user', reason: 'configured' })
  })

  it('reports available/scope "project" for a real statusline at <projectDir>/.claude/settings.local.json', async () => {
    await fs.writeFile(projectSettingsPath(), sidekickStatusLine())

    const probe = new ClaudeCodeStatuslineProbe({ projectDir, homeDir })
    const result = await probe.check()

    expect(result).toEqual({ available: true, scope: 'project', reason: 'configured' })
  })

  it('reports available/scope "project" for a real statusline at <projectDir>/.claude/settings.json (the SHARED, checked-in project file)', async () => {
    // The THIRD settings file, and the only one with no other coverage anywhere
    // in the repo: every other project-scope fixture in this file and in
    // plugin-detector.test.ts writes `settings.local.json`. `settings.json`
    // inside the project is the one a team commits, and it was previously not
    // read at all — so a team that shares its statusline configuration
    // registered a confident, DEFINITIVE 'none' derived from a file nobody
    // opened, and the gate suppressed their snark and resume messages.
    //
    // This test is the sole thing standing between that read and a silent
    // regression: deleting it from detectStatuslineConfiguration must fail HERE.
    await fs.writeFile(projectSharedSettingsPath(), sidekickStatusLine())

    const probe = new ClaudeCodeStatuslineProbe({ projectDir, homeDir })
    const result = await probe.check()

    expect(result).toEqual({ available: true, scope: 'project', reason: 'configured' })
  })

  it('reports scope "both" when both real settings files configure a statusline', async () => {
    await fs.writeFile(userSettingsPath(), sidekickStatusLine())
    await fs.writeFile(projectSettingsPath(), sidekickStatusLine())

    const probe = new ClaudeCodeStatuslineProbe({ projectDir, homeDir })
    const result = await probe.check()

    expect(result).toEqual({ available: true, scope: 'both', reason: 'configured' })
  })

  it('reports unavailable/not-configured when neither real settings file exists', async () => {
    const probe = new ClaudeCodeStatuslineProbe({ projectDir, homeDir })
    const result = await probe.check()

    expect(result).toEqual({ available: false, scope: 'none', reason: 'not-configured' })
  })

  it('TRANSPOSITION GUARD: a statusline in the project file only must resolve scope "project", not "none" — a projectDir/homeDir swap at the call site would search <homeDir>/.claude/settings.local.json (which does not exist) instead and flip this to "none"', async () => {
    // Deliberately the complement of the "user" case above: together the two
    // single-location tests mean neither a projectDir<->homeDir swap NOR a
    // user<->project mix-up in the detector's own path construction can pass
    // both without at least one of them going from a defined scope to 'none'.
    await fs.writeFile(projectSettingsPath(), sidekickStatusLine())
    // Home dir intentionally has NO settings.json - if the swap occurred, the
    // (wrongly relocated) "user" search would land in projectDir/.claude/settings.json,
    // which also does not exist, so the swapped result would be 'none' either way.

    const probe = new ClaudeCodeStatuslineProbe({ projectDir, homeDir })
    const result = await probe.check()

    expect(result.scope).toBe('project')
    expect(result.available).toBe(true)
  })

  it('fails open (available: true, reason: detection-error) when a real settings file has malformed JSON', async () => {
    // Exercises the FULL default chain: probe -> detectStatuslineConfiguration
    // -> readStatuslineFromSettings -> JSON.parse throws -> indeterminate: true
    // -> probe.probe() fails open. A stray comma must never suppress generation.
    await fs.writeFile(userSettingsPath(), '{ "statusLine": { "command": "sidekick statusline" },,, }')

    const probe = new ClaudeCodeStatuslineProbe({ projectDir, homeDir })
    const result = await probe.check()

    expect(result.available).toBe(true)
    expect(result.reason).toBe('detection-error')
    expect(result.error).toBeDefined()
  })
})

describe('checkStatuslineAvailability (the shared gate entry point)', () => {
  it('generates when no probe is wired up', async () => {
    const result = await checkStatuslineAvailability(undefined)

    expect(result.available).toBe(true)
    expect(result.reason).toBe('probe-unavailable')
  })

  it('generates when the probe throws', async () => {
    const probe: StatuslineAvailabilityProbe = {
      check: () => Promise.reject(new Error('probe exploded')),
      invalidate: () => {},
    }

    const result = await checkStatuslineAvailability(probe)

    expect(result.available).toBe(true)
    expect(result.reason).toBe('detection-error')
    expect(result.error).toContain('probe exploded')
  })

  it('generates when the probe returns a malformed verdict', async () => {
    const probe = {
      check: () => Promise.resolve({ nonsense: true }),
      invalidate: () => {},
    } as unknown as StatuslineAvailabilityProbe

    const result = await checkStatuslineAvailability(probe)

    expect(result.available).toBe(true)
    expect(result.reason).toBe('detection-error')
  })

  it('passes through a definitive unavailable verdict', async () => {
    const probe: StatuslineAvailabilityProbe = {
      check: () => Promise.resolve({ available: false, scope: 'none', reason: 'not-configured' }),
      invalidate: () => {},
    }

    expect((await checkStatuslineAvailability(probe)).available).toBe(false)
  })
})

describe('detectStatuslineConfiguration (definitive vs indeterminate)', () => {
  let tmpDir: string
  let projectDir: string
  let homeDir: string

  beforeEach(async () => {
    // See the wiring block above: without this, `claudeConfigDir(homeDir)`
    // resolves to an ambient CLAUDE_CONFIG_DIR and these user-scope fixtures
    // are written somewhere the detector never looks, while the 'none' cases
    // read the developer's real config instead.
    vi.stubEnv('CLAUDE_CONFIG_DIR', '')
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'sk-statusline-'))
    projectDir = path.join(tmpDir, 'project')
    homeDir = path.join(tmpDir, 'home')
    await fs.mkdir(path.join(projectDir, '.claude'), { recursive: true })
    await fs.mkdir(path.join(homeDir, '.claude'), { recursive: true })
  })

  afterEach(async () => {
    vi.unstubAllEnvs()
    await fs.rm(tmpDir, { recursive: true, force: true })
  })

  const userSettings = (): string => path.join(homeDir, '.claude', 'settings.json')
  const projectSettings = (): string => path.join(projectDir, '.claude', 'settings.local.json')

  it('treats missing settings files as a definitive none', async () => {
    const result = await detectStatuslineConfiguration(projectDir, homeDir)

    expect(result).toEqual({ status: 'none', indeterminate: false, errors: [] })
  })

  it('treats malformed JSON as INDETERMINATE, not none', async () => {
    // The whole point: a stray comma must not silently suppress generation.
    await fs.writeFile(userSettings(), '{ "statusLine": { "command": "sidekick statusline" },,, }')

    const result = await detectStatuslineConfiguration(projectDir, homeDir)

    expect(result.status).toBe('none')
    expect(result.indeterminate).toBe(true)
    expect(result.errors).toHaveLength(1)
  })

  it('treats an unreadable settings path as indeterminate', async () => {
    // A directory where a file is expected produces EISDIR, not ENOENT.
    await fs.mkdir(userSettings())

    const result = await detectStatuslineConfiguration(projectDir, homeDir)

    expect(result.indeterminate).toBe(true)
  })

  it('is definitive when settings exist but configure no statusline', async () => {
    await fs.writeFile(userSettings(), JSON.stringify({ hooks: {} }))

    const result = await detectStatuslineConfiguration(projectDir, homeDir)

    expect(result).toEqual({ status: 'none', indeterminate: false, errors: [] })
  })

  it('is definitive when a statusline is found even if the sibling file is malformed', async () => {
    await fs.writeFile(userSettings(), JSON.stringify({ statusLine: { command: 'npx sidekick statusline' } }))
    await fs.writeFile(projectSettings(), 'not json at all')

    const result = await detectStatuslineConfiguration(projectDir, homeDir)

    expect(result.status).toBe('user')
    expect(result.indeterminate).toBe(false)
  })

  it.each([
    ['user only', true, false, 'user'],
    ['project only', false, true, 'project'],
    ['both', true, true, 'both'],
  ] as const)('resolves scope for %s', async (_label, inUser, inProject, expected) => {
    if (inUser) {
      await fs.writeFile(userSettings(), JSON.stringify({ statusLine: { command: 'sidekick statusline' } }))
    }
    if (inProject) {
      await fs.writeFile(projectSettings(), JSON.stringify({ statusLine: { command: 'sidekick statusline' } }))
    }

    const result = await detectStatuslineConfiguration(projectDir, homeDir)

    expect(result.status).toBe(expected)
  })

  it('ignores a non-sidekick statusline command', async () => {
    await fs.writeFile(userSettings(), JSON.stringify({ statusLine: { command: 'starship prompt' } }))

    const result = await detectStatuslineConfiguration(projectDir, homeDir)

    expect(result.status).toBe('none')
  })

  it('keeps detectActualStatusline collapsing indeterminate to none (reporting contract)', async () => {
    await fs.writeFile(userSettings(), 'broken')

    // Existing reporting callers (doctor, setup status) rely on this shape.
    await expect(detectActualStatusline(projectDir, homeDir)).resolves.toBe('none')
  })
})
