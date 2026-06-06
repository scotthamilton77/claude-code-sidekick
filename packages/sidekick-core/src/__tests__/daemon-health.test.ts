/**
 * Tests for daemon health utility functions.
 *
 * Covers read/write/update with log-once transition semantics.
 *
 * @see daemon-health.ts
 * @see docs/plans/2026-02-16-daemon-health-state-design.md
 */

import * as fs from 'node:fs/promises'
import { mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Logger } from '@sidekick/types'
import { readDaemonHealth, updateDaemonHealth } from '../daemon-health.js'
import { projectStateDir } from '../sidekick-paths.js'

// Runtime state now lives under ~/.sidekick/projects/<id>/state (user-scoped).
// sidekick-paths reads the home dir via a NAMED `import { homedir } from 'node:os'`,
// which vi.spyOn(os, 'homedir') cannot patch (the binding is a value snapshot of the
// CJS builtin). Mock the module instead so the named import resolves to our temp home,
// driven by a mutable variable so each test gets an isolated state root.
let mockHome = ''
vi.mock('node:os', async () => {
  const actual = await vi.importActual<typeof import('node:os')>('node:os')
  return { ...actual, homedir: () => mockHome }
})

const TEST_DIR = `/tmp/test-daemon-health-${process.pid}`
let STATE_DIR: string
let HEALTH_FILE: string
let tmpUserDir: string

function createMockLogger(): Logger {
  return {
    trace: vi.fn() as any,
    debug: vi.fn() as any,
    info: vi.fn() as any,
    warn: vi.fn() as any,
    error: vi.fn() as any,
    fatal: vi.fn() as any,
    child: vi.fn().mockReturnThis() as any,
    flush: vi.fn() as any,
  }
}

describe('daemon-health', () => {
  beforeEach(async () => {
    tmpUserDir = await fs.mkdtemp(join(tmpdir(), 'sidekick-daemon-health-user-'))
    // Point the mocked homedir at this test's temp dir so projectStateDir
    // (and thus daemon-health's healthFilePath) resolves under it.
    mockHome = tmpUserDir

    STATE_DIR = join(projectStateDir(TEST_DIR), 'state')
    HEALTH_FILE = join(STATE_DIR, 'daemon-health.json')
    mkdirSync(STATE_DIR, { recursive: true })
  })

  afterEach(async () => {
    await fs.rm(TEST_DIR, { recursive: true, force: true })
    await fs.rm(tmpUserDir, { recursive: true, force: true })
  })

  // ==========================================================================
  // readDaemonHealth
  // ==========================================================================

  describe('readDaemonHealth', () => {
    it('returns unknown when file does not exist', async () => {
      // Remove the state dir so file definitely doesn't exist
      await fs.rm(STATE_DIR, { recursive: true, force: true })

      const health = await readDaemonHealth(TEST_DIR)

      expect(health).toEqual({
        status: 'unknown',
        lastCheckedAt: expect.any(String),
      })
    })

    it('reads existing health file', async () => {
      const healthData = {
        status: 'healthy',
        lastCheckedAt: '2026-02-16T00:00:00.000Z',
      }
      await fs.writeFile(HEALTH_FILE, JSON.stringify(healthData), 'utf-8')

      const health = await readDaemonHealth(TEST_DIR)

      expect(health).toEqual(healthData)
    })

    it('returns unknown on corrupt file', async () => {
      await fs.writeFile(HEALTH_FILE, 'not-valid-json{{{', 'utf-8')

      const health = await readDaemonHealth(TEST_DIR)

      expect(health).toEqual({
        status: 'unknown',
        lastCheckedAt: expect.any(String),
      })
    })
  })

  // ==========================================================================
  // updateDaemonHealth
  // ==========================================================================

  describe('updateDaemonHealth', () => {
    it('writes healthy and logs INFO on unknown->healthy', async () => {
      const logger = createMockLogger()

      const changed = await updateDaemonHealth(TEST_DIR, 'healthy', logger)

      expect(changed).toBe(true)
      expect(logger.info).toHaveBeenCalledWith(
        'Daemon health changed',
        expect.objectContaining({ from: 'unknown', to: 'healthy' })
      )

      // Verify file was written
      const health = await readDaemonHealth(TEST_DIR)
      expect(health.status).toBe('healthy')
    })

    it('writes failed with error and logs ERROR on unknown->failed', async () => {
      const logger = createMockLogger()

      const changed = await updateDaemonHealth(TEST_DIR, 'failed', logger, 'Connection refused')

      expect(changed).toBe(true)
      expect(logger.error).toHaveBeenCalledWith(
        'Daemon health changed: daemon failed to start',
        expect.objectContaining({ from: 'unknown', to: 'failed', error: 'Connection refused' })
      )

      // Verify file was written with error
      const health = await readDaemonHealth(TEST_DIR)
      expect(health.status).toBe('failed')
      expect(health.error).toBe('Connection refused')
    })

    it('does not write or log when healthy->healthy (no change)', async () => {
      const logger = createMockLogger()

      // First: establish healthy state
      await updateDaemonHealth(TEST_DIR, 'healthy', logger)
      vi.mocked(logger.info).mockClear()
      vi.mocked(logger.error).mockClear()

      // Get file mtime before second call
      const statBefore = await fs.stat(HEALTH_FILE)

      // Wait a small amount to ensure mtime would differ if written
      await new Promise((resolve) => setTimeout(resolve, 50))

      // Second: healthy->healthy should be a no-op
      const changed = await updateDaemonHealth(TEST_DIR, 'healthy', logger)

      expect(changed).toBe(false)
      expect(logger.info).not.toHaveBeenCalled()
      expect(logger.error).not.toHaveBeenCalled()

      // Verify file was NOT rewritten (mtime unchanged)
      const statAfter = await fs.stat(HEALTH_FILE)
      expect(statAfter.mtimeMs).toBe(statBefore.mtimeMs)
    })

    it('does not write or log when failed->failed (no change)', async () => {
      const logger = createMockLogger()

      // First: establish failed state
      await updateDaemonHealth(TEST_DIR, 'failed', logger, 'timeout')
      vi.mocked(logger.info).mockClear()
      vi.mocked(logger.error).mockClear()

      // Wait a small amount to ensure mtime would differ if written
      await new Promise((resolve) => setTimeout(resolve, 50))
      const statBefore = await fs.stat(HEALTH_FILE)

      // Second: failed->failed should be a no-op
      const changed = await updateDaemonHealth(TEST_DIR, 'failed', logger, 'timeout again')

      expect(changed).toBe(false)
      expect(logger.info).not.toHaveBeenCalled()
      expect(logger.error).not.toHaveBeenCalled()

      // Verify file was NOT rewritten (mtime unchanged)
      const statAfter = await fs.stat(HEALTH_FILE)
      expect(statAfter.mtimeMs).toBe(statBefore.mtimeMs)
    })

    it('logs INFO on failed->healthy recovery', async () => {
      const logger = createMockLogger()

      // Establish failed state
      await updateDaemonHealth(TEST_DIR, 'failed', logger, 'timeout')
      vi.mocked(logger.info).mockClear()
      vi.mocked(logger.error).mockClear()

      // Recover: failed->healthy
      const changed = await updateDaemonHealth(TEST_DIR, 'healthy', logger)

      expect(changed).toBe(true)
      expect(logger.info).toHaveBeenCalledWith(
        'Daemon health changed',
        expect.objectContaining({ from: 'failed', to: 'healthy' })
      )
      expect(logger.error).not.toHaveBeenCalled()

      const health = await readDaemonHealth(TEST_DIR)
      expect(health.status).toBe('healthy')
    })

    it('logs ERROR on healthy->failed transition', async () => {
      const logger = createMockLogger()

      // Establish healthy state
      await updateDaemonHealth(TEST_DIR, 'healthy', logger)
      vi.mocked(logger.info).mockClear()
      vi.mocked(logger.error).mockClear()

      // Degrade: healthy->failed
      const changed = await updateDaemonHealth(TEST_DIR, 'failed', logger, 'crashed')

      expect(changed).toBe(true)
      expect(logger.error).toHaveBeenCalledWith(
        'Daemon health changed: daemon failed to start',
        expect.objectContaining({ from: 'healthy', to: 'failed', error: 'crashed' })
      )

      const health = await readDaemonHealth(TEST_DIR)
      expect(health.status).toBe('failed')
      expect(health.error).toBe('crashed')
    })

    it('survives write failure without throwing', async () => {
      const logger = createMockLogger()

      // Make the state dir read-only to cause write failure
      await fs.chmod(STATE_DIR, 0o444)

      try {
        // Remove the health file first so we trigger a write (unknown -> healthy)
        // The write should fail due to read-only dir, but not throw
        const changed = await updateDaemonHealth(TEST_DIR, 'healthy', logger)

        expect(changed).toBe(false)
        expect(logger.warn).toHaveBeenCalledWith(
          expect.stringContaining('Failed to write daemon health'),
          expect.any(Object)
        )
      } finally {
        // Restore permissions so afterEach cleanup works
        await fs.chmod(STATE_DIR, 0o755)
      }
    })

    it('handles concurrent calls with different statuses without corruption', async () => {
      const loggerA = createMockLogger()
      const loggerB = createMockLogger()

      // Fire two concurrent transitions from unknown: one to healthy, one to failed.
      // Both will read "unknown" as current status and attempt writes.
      // Atomic rename ensures whichever write lands last produces a valid file.
      const [resultA, resultB] = await Promise.all([
        updateDaemonHealth(TEST_DIR, 'healthy', loggerA),
        updateDaemonHealth(TEST_DIR, 'failed', loggerB, 'Connection refused'),
      ])

      // Both calls should report a change (unknown -> healthy, unknown -> failed)
      expect(resultA).toBe(true)
      expect(resultB).toBe(true)

      // The file on disk must be valid JSON with one of the two statuses —
      // atomic rename guarantees no partial/corrupt writes.
      const health = await readDaemonHealth(TEST_DIR)
      expect(['healthy', 'failed']).toContain(health.status)
      expect(health.lastCheckedAt).toBeDefined()

      // If the last writer was "failed", the error field should be present
      if (health.status === 'failed') {
        expect(health.error).toBe('Connection refused')
      }
    })

    it('persists failed status that signals daemon unavailability (skip-IPC path)', async () => {
      const logger = createMockLogger()

      // Simulate daemon startup failure: transition unknown -> failed
      const changed = await updateDaemonHealth(TEST_DIR, 'failed', logger, 'ECONNREFUSED')

      expect(changed).toBe(true)

      // Read back the health state — this is what ensureDaemonForHook uses
      // to determine daemonAvailable. A 'failed' status means the daemon
      // could not start, so the CLI-only path (skip-IPC) should be used.
      const health = await readDaemonHealth(TEST_DIR)
      expect(health.status).toBe('failed')
      expect(health.error).toBe('ECONNREFUSED')
      expect(health.lastCheckedAt).toBeDefined()

      // Verify the status is stable: a second read returns the same result
      // (no side-effects from reading)
      const healthAgain = await readDaemonHealth(TEST_DIR)
      expect(healthAgain.status).toBe('failed')
      expect(healthAgain.error).toBe('ECONNREFUSED')
      expect(healthAgain.lastCheckedAt).toBe(health.lastCheckedAt)

      // Subsequent updateDaemonHealth with same 'failed' status is a no-op
      // (log-once semantics: daemon stays unavailable without log spam)
      vi.mocked(logger.info).mockClear()
      vi.mocked(logger.error).mockClear()

      const changedAgain = await updateDaemonHealth(TEST_DIR, 'failed', logger, 'still down')

      expect(changedAgain).toBe(false)
      expect(logger.info).not.toHaveBeenCalled()
      expect(logger.error).not.toHaveBeenCalled()

      // Health file still shows original error (file was not rewritten)
      const healthFinal = await readDaemonHealth(TEST_DIR)
      expect(healthFinal.status).toBe('failed')
      expect(healthFinal.error).toBe('ECONNREFUSED')
    })
  })
})
