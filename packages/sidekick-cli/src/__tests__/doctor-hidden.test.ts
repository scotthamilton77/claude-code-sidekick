/**
 * `sidekick doctor` inside a hidden project — filesystem-level proof.
 *
 * Nothing here is mocked. The defect this file exists for is that the hidden
 * guard sat above the `--fix` dispatch, so the filtered path used by `--only`
 * was not gated at all and `doctor --only=gitignore --fix` wrote into the very
 * repository the feature promises to leave untouched. Asserting on stdout would
 * pass against a version that prints a skip notice and writes the file anyway,
 * so these assert on the file.
 *
 * `runDoctor` reads `os.homedir()` when the CLI routes to it, so HOME is
 * redirected rather than injected — that is the production path.
 */
import { Writable } from 'node:stream'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, test, beforeEach, afterEach } from 'vitest'

import { runCli } from '../cli'

class CollectingWritable extends Writable {
  data = ''

  _write(chunk: Buffer, _encoding: BufferEncoding, callback: (error?: Error | null) => void): void {
    this.data += chunk.toString()
    callback()
  }
}

describe('sidekick doctor in a hidden project (real filesystem)', () => {
  let tmpRoot: string
  let homeDir: string
  let projectDir: string
  let originalHome: string | undefined
  let stdout: CollectingWritable
  let stderr: CollectingWritable

  /** The file `--only=gitignore --fix` writes inside the project. */
  function gitignorePath(): string {
    return path.join(projectDir, '.sidekick', '.gitignore')
  }

  function hideProjectDir(): void {
    const dir = path.join(homeDir, '.sidekick')
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, 'hidden-projects.yaml'), `hidden:\n  - "${projectDir}"\n`, 'utf8')
  }

  async function doctor(...args: string[]): Promise<{ exitCode: number; output: string }> {
    const result = await runCli({
      argv: ['doctor', ...args, `--project-dir=${projectDir}`],
      stdout,
      stderr,
      cwd: projectDir,
      enableFileLogging: false,
    })
    return { exitCode: result.exitCode, output: stdout.data }
  }

  beforeEach(() => {
    tmpRoot = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'sk-doctor-hidden-')))
    homeDir = path.join(tmpRoot, 'home')
    projectDir = path.join(tmpRoot, 'client-repo')
    fs.mkdirSync(homeDir, { recursive: true })
    fs.mkdirSync(projectDir, { recursive: true })
    originalHome = process.env.HOME
    process.env.HOME = homeDir
    stdout = new CollectingWritable()
    stderr = new CollectingWritable()
  })

  afterEach(() => {
    if (originalHome === undefined) delete process.env.HOME
    else process.env.HOME = originalHome
    fs.rmSync(tmpRoot, { recursive: true, force: true })
  })

  // ==========================================================================
  // F9(b) — the filtered fix path
  // ==========================================================================

  test('--only=gitignore --fix writes the file when the project is NOT hidden', async () => {
    // Control. Without this, the hidden case below could pass for the wrong
    // reason — a doctor that never writes anything under any circumstances.
    const { exitCode } = await doctor('--only=gitignore', '--fix')

    expect(fs.existsSync(gitignorePath())).toBe(true)
    expect(exitCode).toBe(0)
  })

  test('--only=gitignore --fix writes NOTHING when the project is hidden', async () => {
    hideProjectDir()

    const { exitCode, output } = await doctor('--only=gitignore', '--fix')

    // The filesystem is the assertion. stdout would pass against a version that
    // prints the notice and creates the file anyway.
    expect(fs.existsSync(gitignorePath())).toBe(false)
    expect(fs.existsSync(path.join(projectDir, '.sidekick'))).toBe(false)
    expect(exitCode).toBe(0)
    expect(output).toContain('Skipping: Gitignore')
    // And the summary must not then claim there was nothing to fix.
    expect(output).not.toContain('No fixable issues found')
    expect(output).toContain('skipped because this project is hidden')
  })

  test('the read-only diagnostic still runs in a hidden project', async () => {
    hideProjectDir()

    const { output, exitCode } = await doctor('--only=gitignore')

    // Hiding governs automatic work, not what the user explicitly asked to see.
    expect(output).toContain('Gitignore:')
    expect(exitCode).toBe(0)
  })

  // ==========================================================================
  // F13 — `hidden` as a selectable check
  // ==========================================================================

  test('--only=hidden produces a substantive line in a NOT-hidden project', async () => {
    const { output, exitCode } = await doctor('--only=hidden')

    expect(output).toContain('✓ Hidden: no')
    expect(exitCode).toBe(0)
  })

  test('--only=hidden names the matched entry in a hidden project', async () => {
    hideProjectDir()

    const { output, exitCode } = await doctor('--only=hidden')

    expect(output).toContain('• Hidden: yes — exact match on')
    expect(output).toContain(projectDir)
    expect(exitCode).toBe(0)
  })

  // ==========================================================================
  // F15 — the channel that explains statusline suppression to a user whose own
  // `format:` cannot
  //
  // Hiding blanks {personaName}, {title}, {summary} and {logs}. The only thing
  // on the rendered line that says so is the {hidden} token, and that token
  // ships in the two BUNDLED defaults — so overriding `format:`, the feature's
  // primary documented customisation, costs four tokens with no explanation
  // available anywhere. Doctor is the channel because it survives any format
  // string; the statusline itself only records the condition in a log nobody
  // reads. Sidekick does not rewrite the user's format to apologise for it.
  // ==========================================================================

  describe('the statusline-format advisory', () => {
    /** Substring identifying the advisory, matched on wording rather than level. */
    const ADVISORY = 'no {hidden} token'

    function setUserStatuslineFormat(format: string): void {
      const dir = path.join(homeDir, '.sidekick')
      fs.mkdirSync(dir, { recursive: true })
      fs.writeFileSync(path.join(dir, 'features.yaml'), `statusline:\n  settings:\n    format: "${format}"\n`, 'utf8')
    }

    test('fires when the project is hidden and the user format drops {hidden}', async () => {
      hideProjectDir()
      setUserStatuslineFormat('{model} | {tokenPercentageActual} | {cwd}')

      const { output } = await doctor('--only=gitignore')

      expect(output).toContain(ADVISORY)
      // It has to name the remedy and what actually went missing, or it is just
      // another line of noise in a report the user came to for an answer.
      expect(output).toContain('features.statusline.settings.format')
      for (const token of ['personaName', 'title', 'summary', 'logs']) {
        expect(output, `token ${token}`).toContain(`{${token}}`)
      }
    })

    test('rides on the banner, so it is not gated behind --only=hidden', async () => {
      // A user whose statusline lost four tokens reaches for --only=statusline.
      // Gating the one available explanation behind --only=hidden would make it
      // reachable only by someone who already knew the answer.
      hideProjectDir()
      setUserStatuslineFormat('{model} | {cwd}')

      const { output } = await doctor('--only=statusline')

      expect(output).toContain(ADVISORY)
    })

    test('stays silent for a hidden project on the bundled default format', async () => {
      // Same code path, one variable changed. This is what proves the advisory
      // keys on the FORMAT rather than merely on hiding.
      hideProjectDir()

      const { output } = await doctor('--only=gitignore')

      expect(output).toContain('THIS PROJECT IS HIDDEN')
      expect(output).not.toContain(ADVISORY)
    })

    test('stays silent when a custom format DOES carry {hidden}', async () => {
      hideProjectDir()
      setUserStatuslineFormat("{hidden,suffix=' | '}{model} | {cwd}")

      const { output } = await doctor('--only=gitignore')

      expect(output).not.toContain(ADVISORY)
    })

    test('stays silent when the project is not hidden, custom format or not', async () => {
      setUserStatuslineFormat('{model} | {cwd}')

      const { output } = await doctor('--only=gitignore')

      expect(output).not.toContain(ADVISORY)
    })
  })
})
