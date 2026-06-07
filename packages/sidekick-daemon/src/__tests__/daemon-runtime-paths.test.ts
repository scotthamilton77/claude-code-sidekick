/**
 * Daemon RuntimePaths scope tests.
 *
 * Regression guard for the state/config split: the daemon must build
 * `RuntimePaths.projectConfigDir` as the CONFIG dir (`<projectDir>/.sidekick`),
 * NOT the redirected runtime-state dir. Runtime state is exposed separately via
 * `RuntimePaths.projectStateDir` (= `~/.sidekick/projects/<id>`), which is what
 * the CLI staging reader consumes to agree with the daemon's StagingService.
 *
 * @see docs/plans/2026-06-06-sidekick-state-config-split.md Task 5
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { existsSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import fs from 'node:fs/promises'
import os from 'node:os'
import type { DaemonContext, RuntimePaths } from '@sidekick/types'
import { projectStateDir } from '@sidekick/core'

let tmpDir: string

describe('Daemon RuntimePaths scope', () => {
  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(join(os.tmpdir(), 'daemon-runtime-paths-'))
    await fs.mkdir(join(tmpDir, '.sidekick'), { recursive: true })
  })

  afterEach(async () => {
    vi.restoreAllMocks()
    await new Promise((r) => setImmediate(r))
    if (existsSync(tmpDir)) {
      rmSync(tmpDir, { recursive: true })
    }
  })

  async function getDaemonPaths(projectDir: string): Promise<RuntimePaths> {
    const { Daemon } = await import('../daemon.js')
    const daemon = new Daemon(projectDir)
    const sup = daemon as unknown as {
      getContextForTask(sessionId?: string): Promise<DaemonContext>
    }
    const ctx = await sup.getContextForTask()
    return ctx.paths
  }

  it('builds projectConfigDir as the config dir (<projectDir>/.sidekick), not the state dir', async () => {
    const paths = await getDaemonPaths(tmpDir)

    expect(paths.projectConfigDir).toBe(join(tmpDir, '.sidekick'))
    // The redirected state dir lives under ~/.sidekick/projects/<id>; config must NOT point there.
    expect(paths.projectConfigDir).not.toBe(projectStateDir(tmpDir))
  })

  it('exposes the redirected runtime-state dir via projectStateDir', async () => {
    const paths = await getDaemonPaths(tmpDir)

    expect(paths.projectStateDir).toBe(projectStateDir(tmpDir))
  })
})
