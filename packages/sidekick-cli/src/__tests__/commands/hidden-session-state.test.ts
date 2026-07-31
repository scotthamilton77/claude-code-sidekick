/**
 * A hidden project must accrue no per-session state, on EITHER automatic surface.
 *
 * The gate lives in `runCli`, above `initializeSession`, because the session
 * directory is created before routing and `cli-log-metrics.json` is written
 * after it returns — a guard inside the handler is bracketed by both. Scoping
 * that gate to `hook` alone left the defect intact on `statusline`, which
 * Claude Code re-renders continuously and which therefore accrues session
 * directories far faster than hooks do. Nothing prunes them: the sweep belongs
 * to the daemon, and hiding is exactly what stops a daemon ever starting.
 *
 * These drive `runCli`, never the handlers, for that reason: below `runCli`
 * there is no gate to test. And they assert on the FILESYSTEM — a version that
 * prints the right thing and mkdirs anyway passes any stdout assertion.
 *
 * @see packages/sidekick-cli/src/cli.ts — isAutomaticSurface
 */
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Writable } from 'node:stream'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { StateService } from '@sidekick/core'
import { runCli } from '../../cli'

class CollectingWritable extends Writable {
  data = ''
  _write(chunk: Buffer, _e: BufferEncoding, cb: (err?: Error | null) => void): void {
    this.data += chunk.toString()
    cb()
  }
}

const SESSION_ID = 'session-under-test'

describe('per-session state in a hidden project', () => {
  let tmpRoot: string
  let homeDir: string
  let projectRoot: string
  let stdout: CollectingWritable
  let stderr: CollectingWritable

  function hideThisProject(): void {
    mkdirSync(join(homeDir, '.sidekick'), { recursive: true })
    writeFileSync(join(homeDir, '.sidekick', 'hidden-projects.yaml'), `hidden:\n  - "${projectRoot}"\n`)
  }

  /** The directory `initializeSession` creates — the thing that must not appear. */
  function sessionDir(): string {
    return new StateService(projectRoot, { homeDir }).sessionRootDir(SESSION_ID)
  }

  async function cli(argv: string[]): Promise<number> {
    const result = await runCli({
      argv: [...argv, `--session-id=${SESSION_ID}`, `--project-dir=${projectRoot}`],
      stdout,
      stderr,
      cwd: projectRoot,
      homeDir,
      enableFileLogging: false,
    })
    return result.exitCode
  }

  beforeEach(() => {
    tmpRoot = realpathSync.native(mkdtempSync(join(tmpdir(), 'sk-hidden-session-')))
    homeDir = join(tmpRoot, 'home')
    projectRoot = join(tmpRoot, 'client-repo')
    mkdirSync(homeDir, { recursive: true })
    mkdirSync(projectRoot, { recursive: true })
    stdout = new CollectingWritable()
    stderr = new CollectingWritable()
  })

  afterEach(() => {
    rmSync(tmpRoot, { recursive: true, force: true })
  })

  it('statusline creates no session directory when the project is hidden', async () => {
    hideThisProject()

    await cli(['statusline'])

    expect(existsSync(sessionDir())).toBe(false)
  })

  it('statusline still renders something when the project is hidden', async () => {
    // The other half of the ruling: the statusline is the one automatic surface
    // that SURVIVES hiding, with the daemon/LLM tokens blanked. Suppressing the
    // state writes must not have suppressed the render.
    hideThisProject()

    const exitCode = await cli(['statusline'])

    expect(exitCode).toBe(0)
    expect(stdout.data.trim()).not.toBe('')
  })

  it('statusline DOES create the session directory when the project is not hidden', async () => {
    // The control. Without it, a statusline that no longer creates session
    // state anywhere would pass the test above for the wrong reason.
    await cli(['statusline'])

    expect(existsSync(sessionDir())).toBe(true)
  })

  it('an explicit user command keeps its session state in a hidden project', async () => {
    // Hiding governs AUTOMATIC work. `persona` is something a human typed, and
    // the settled ruling — already applied to `doctor` — is that explicit
    // commands keep working normally in a hidden project.
    hideThisProject()

    await cli(['persona', 'list'])

    expect(existsSync(sessionDir())).toBe(true)
  })
})
