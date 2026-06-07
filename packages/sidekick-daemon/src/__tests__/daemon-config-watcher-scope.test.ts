/**
 * Daemon ConfigWatcher scope test.
 *
 * Regression guard for the state/config split: the daemon's ConfigWatcher must
 * watch the CONFIG dir (`<projectDir>/.sidekick`), where core.yaml and other
 * config files live — NOT the redirected runtime-state dir
 * (`~/.sidekick/projects/<id>`). Watching the state dir broke config hot-reload
 * because config files never appear there.
 *
 * @see docs/plans/2026-06-06-sidekick-state-config-split.md
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { existsSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import fs from 'node:fs/promises'
import os from 'node:os'
import { projectStateDir } from '@sidekick/core'
import type { ConfigWatcherOptions } from '../config-watcher.js'

let tmpDir: string
const constructedOptions: ConfigWatcherOptions[] = []

// Capture the options the daemon passes to the ConfigWatcher constructor.
vi.mock('../config-watcher.js', () => {
  class ConfigWatcher {
    constructor(options: ConfigWatcherOptions) {
      constructedOptions.push(options)
    }
    start(): void {}
    stop(): void {}
  }
  return { ConfigWatcher }
})

describe('Daemon ConfigWatcher scope', () => {
  beforeEach(async () => {
    constructedOptions.length = 0
    tmpDir = await fs.mkdtemp(join(os.tmpdir(), 'daemon-config-watcher-'))
    await fs.mkdir(join(tmpDir, '.sidekick'), { recursive: true })
  })

  afterEach(async () => {
    vi.restoreAllMocks()
    await new Promise((r) => setImmediate(r))
    if (existsSync(tmpDir)) {
      rmSync(tmpDir, { recursive: true })
    }
  })

  it('constructs ConfigWatcher with the config dir (<projectDir>/.sidekick), not the state dir', async () => {
    const { Daemon } = await import('../daemon.js')
    new Daemon(tmpDir)

    expect(constructedOptions).toHaveLength(1)
    const opts = constructedOptions[0]
    expect(opts.projectDir).toBe(join(tmpDir, '.sidekick'))
    // The redirected state dir lives under ~/.sidekick/projects/<id>; the
    // config watcher must NOT point there.
    expect(opts.projectDir).not.toBe(projectStateDir(tmpDir))
  })
})
