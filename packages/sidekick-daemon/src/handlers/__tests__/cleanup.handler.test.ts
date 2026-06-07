/**
 * Tests for Cleanup Handler
 *
 * Tests the cleanup task handler for session directory pruning.
 * Covers: validation, dry-run, actual cleanup, abortion, and error handling.
 */

import fs from 'fs/promises'
import os from 'os'
import path from 'path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { MockLogger } from '@sidekick/testing-fixtures'
import { StateService } from '@sidekick/core'
import { createCleanupHandler } from '../cleanup.handler.js'
import { TaskRegistry } from '../../task-registry.js'
import type { TaskContext } from '@sidekick/types'

describe('CleanupHandler', () => {
  let tmpDir: string
  let tmpHome: string
  let projectDir: string
  let sessionsDir: string
  let stateService: StateService
  let taskRegistry: TaskRegistry
  let logger: MockLogger

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cleanup-handler-test-'))
    tmpHome = await fs.mkdtemp(path.join(os.tmpdir(), 'cleanup-handler-home-'))
    // Mock os.homedir() so project-scope state resolves under the temp home.
    vi.spyOn(os, 'homedir').mockReturnValue(tmpHome)
    projectDir = tmpDir
    logger = new MockLogger()
    stateService = new StateService(projectDir, { cache: true, logger })
    // Derive the sessions dir from the (redirected) StateService, not a literal join.
    sessionsDir = stateService.sessionsDir()
    taskRegistry = new TaskRegistry(stateService, logger)
  })

  afterEach(async () => {
    // Restore any fs spies so they don't leak into later tests. Without this a
    // later `const original = fs.stat` captures a leaked spy and recurses forever.
    vi.restoreAllMocks()
    try {
      await fs.rm(tmpDir, { recursive: true, force: true })
      await fs.rm(tmpHome, { recursive: true, force: true })
    } catch {
      // Cleanup may fail
    }
  })

  function createContext(overrides?: Partial<TaskContext>): TaskContext {
    const abortController = new AbortController()
    return {
      taskId: 'test-task-123',
      logger,
      signal: abortController.signal,
      ...overrides,
    } as TaskContext
  }

  describe('payload validation', () => {
    it('should throw on invalid payload type', async () => {
      const handler = createCleanupHandler({
        taskRegistry,
        stateService,
        projectDir,
        logger,
      })

      const ctx = createContext()

      // maxAgeMs must be a number, not a string
      await expect(handler({ maxAgeMs: 'not-a-number' }, ctx)).rejects.toThrow('Invalid task payload')
      expect(logger.wasLoggedAtLevel('Invalid payload', 'error')).toBe(true)
    })

    it('should accept valid empty payload', async () => {
      await fs.mkdir(sessionsDir, { recursive: true })

      const handler = createCleanupHandler({
        taskRegistry,
        stateService,
        projectDir,
        logger,
      })

      const ctx = createContext()

      // Empty object is valid - uses defaults
      await handler({}, ctx)

      expect(logger.wasLogged('Cleanup task started')).toBe(true)
    })
  })

  describe('signal abortion at start', () => {
    it('should exit immediately when signal is already aborted', async () => {
      const handler = createCleanupHandler({
        taskRegistry,
        stateService,
        projectDir,
        logger,
      })

      const abortController = new AbortController()
      abortController.abort()

      const ctx = createContext({ signal: abortController.signal })

      await handler({}, ctx)

      expect(logger.wasLogged('Cleanup task cancelled')).toBe(true)
    })
  })

  describe('signal abortion mid-execution', () => {
    it('should stop processing and skip lastCleanup update when aborted mid-execution', async () => {
      // Create multiple sessions so we can abort mid-way
      await fs.mkdir(sessionsDir, { recursive: true })
      const oldTime = Date.now() - 10 * 24 * 60 * 60 * 1000

      // Create 5 old sessions
      for (let i = 0; i < 5; i++) {
        const sessionPath = path.join(sessionsDir, `session-${i}`)
        await fs.mkdir(sessionPath, { recursive: true })
        await fs.writeFile(path.join(sessionPath, 'data.json'), '{}')
        await fs.utimes(sessionPath, oldTime / 1000, oldTime / 1000)
      }

      const handler = createCleanupHandler({
        taskRegistry,
        stateService,
        projectDir,
        logger,
      })

      const abortController = new AbortController()

      // Mock fs.stat to abort the signal after the first call
      const originalStat = fs.stat
      let callCount = 0
      vi.spyOn(fs, 'stat').mockImplementation(async (path) => {
        callCount++
        if (callCount === 2) {
          // Abort after processing first session
          abortController.abort()
        }

        return originalStat(path)
      })

      const ctx = createContext({ signal: abortController.signal })

      await handler({ maxAgeMs: 1 }, ctx)

      // Should log mid-execution cancellation
      expect(
        logger.wasLogged('Cleanup task cancelled mid-execution') ||
          logger.wasLogged('Cleanup task cancelled mid-execution, not updating lastCleanup')
      ).toBe(true)
    })
  })

  describe('stat error handling', () => {
    it('should continue processing other sessions when stat fails for one', async () => {
      await fs.mkdir(sessionsDir, { recursive: true })

      // Create a normal old session
      const normalSessionPath = path.join(sessionsDir, 'normal-session')
      await fs.mkdir(normalSessionPath, { recursive: true })
      await fs.writeFile(path.join(normalSessionPath, 'data.json'), '{}')
      const oldTime = Date.now() - 10 * 24 * 60 * 60 * 1000
      await fs.utimes(normalSessionPath, oldTime / 1000, oldTime / 1000)

      // Create a session that will fail stat (remove it after readdir but before stat)
      const problematicSessionPath = path.join(sessionsDir, 'problematic-session')
      await fs.mkdir(problematicSessionPath, { recursive: true })

      const handler = createCleanupHandler({
        taskRegistry,
        stateService,
        projectDir,
        logger,
      })

      // Delete problematic session after readdir
      const originalReaddir = fs.readdir
      vi.spyOn(fs, 'readdir').mockImplementationOnce(async (path, options) => {
        const result = await originalReaddir(path, options)
        // Delete the problematic session before returning
        await fs.rm(problematicSessionPath, { recursive: true, force: true })
        return result
      })

      const ctx = createContext()

      await handler({ maxAgeMs: 1 }, ctx)

      expect(logger.wasLoggedAtLevel('Failed to stat session directory', 'warn')).toBe(true)
      expect(logger.wasLogged('Cleanup task completed')).toBe(true)
    })
  })

  describe('actual cleanup (non-dry-run)', () => {
    it('should delete old session directories', async () => {
      await fs.mkdir(sessionsDir, { recursive: true })

      const oldSessionPath = path.join(sessionsDir, 'old-session')
      await fs.mkdir(oldSessionPath, { recursive: true })
      await fs.writeFile(path.join(oldSessionPath, 'data.json'), '{}')
      const oldTime = Date.now() - 10 * 24 * 60 * 60 * 1000
      await fs.utimes(oldSessionPath, oldTime / 1000, oldTime / 1000)

      const handler = createCleanupHandler({
        taskRegistry,
        stateService,
        projectDir,
        logger,
      })

      const ctx = createContext()

      await handler({ maxAgeMs: 7 * 24 * 60 * 60 * 1000 }, ctx)

      // Verify session was deleted
      const exists = await fs
        .access(oldSessionPath)
        .then(() => true)
        .catch(() => false)
      expect(exists).toBe(false)

      expect(logger.wasLogged('Cleaned session')).toBe(true)
      expect(logger.wasLogged('Cleanup task completed')).toBe(true)
    })

    it('should skip non-directory entries', async () => {
      await fs.mkdir(sessionsDir, { recursive: true })

      // Create a file (not a directory) in sessions dir
      const filePath = path.join(sessionsDir, 'not-a-directory.txt')
      await fs.writeFile(filePath, 'test content')
      const oldTime = Date.now() - 10 * 24 * 60 * 60 * 1000
      await fs.utimes(filePath, oldTime / 1000, oldTime / 1000)

      const handler = createCleanupHandler({
        taskRegistry,
        stateService,
        projectDir,
        logger,
      })

      const ctx = createContext()

      await handler({ maxAgeMs: 1 }, ctx)

      // File should still exist (we only clean directories)
      const exists = await fs
        .access(filePath)
        .then(() => true)
        .catch(() => false)
      expect(exists).toBe(true)
    })

    it('should skip recent sessions', async () => {
      await fs.mkdir(sessionsDir, { recursive: true })

      const recentSessionPath = path.join(sessionsDir, 'recent-session')
      await fs.mkdir(recentSessionPath, { recursive: true })
      await fs.writeFile(path.join(recentSessionPath, 'data.json'), '{}')
      // Recent - don't touch mtime

      const handler = createCleanupHandler({
        taskRegistry,
        stateService,
        projectDir,
        logger,
      })

      const ctx = createContext()

      await handler({ maxAgeMs: 7 * 24 * 60 * 60 * 1000 }, ctx)

      // Verify session was NOT deleted
      const exists = await fs
        .access(recentSessionPath)
        .then(() => true)
        .catch(() => false)
      expect(exists).toBe(true)
    })
  })

  describe('dry-run mode', () => {
    it('should log but not delete in dry-run mode', async () => {
      await fs.mkdir(sessionsDir, { recursive: true })

      const oldSessionPath = path.join(sessionsDir, 'old-session')
      await fs.mkdir(oldSessionPath, { recursive: true })
      await fs.writeFile(path.join(oldSessionPath, 'data.json'), '{}')
      const oldTime = Date.now() - 10 * 24 * 60 * 60 * 1000
      await fs.utimes(oldSessionPath, oldTime / 1000, oldTime / 1000)

      const handler = createCleanupHandler({
        taskRegistry,
        stateService,
        projectDir,
        logger,
      })

      const ctx = createContext()

      await handler({ maxAgeMs: 7 * 24 * 60 * 60 * 1000, dryRun: true }, ctx)

      // Verify session was NOT deleted
      const exists = await fs
        .access(oldSessionPath)
        .then(() => true)
        .catch(() => false)
      expect(exists).toBe(true)

      expect(logger.wasLogged('Would clean session (dry-run)')).toBe(true)
    })
  })

  describe('sessions directory does not exist', () => {
    it('should handle gracefully when sessions directory does not exist', async () => {
      const handler = createCleanupHandler({
        taskRegistry,
        stateService,
        projectDir,
        logger,
      })

      const ctx = createContext()

      // Should not throw
      await handler({}, ctx)

      expect(logger.wasLogged('Sessions directory does not exist, nothing to clean')).toBe(true)
    })
  })

  describe('unexpected error handling', () => {
    it('should rethrow unexpected errors', async () => {
      await fs.mkdir(sessionsDir, { recursive: true })

      // Mock readdir to throw a non-ENOENT error
      vi.spyOn(fs, 'readdir').mockRejectedValueOnce(new Error('Disk read error'))

      const handler = createCleanupHandler({
        taskRegistry,
        stateService,
        projectDir,
        logger,
      })

      const ctx = createContext()

      await expect(handler({}, ctx)).rejects.toThrow('Disk read error')

      expect(logger.wasLoggedAtLevel('Cleanup task failed', 'error')).toBe(true)
    })
  })

  describe('lastCleanup update', () => {
    it('should update lastCleanup timestamp after successful cleanup', async () => {
      await fs.mkdir(sessionsDir, { recursive: true })

      const handler = createCleanupHandler({
        taskRegistry,
        stateService,
        projectDir,
        logger,
      })

      const ctx = createContext()

      const stateBefore = await taskRegistry.getState()
      const lastCleanupBefore = stateBefore.lastCleanupAt ?? 0

      await handler({}, ctx)

      const stateAfter = await taskRegistry.getState()
      expect(stateAfter.lastCleanupAt).toBeDefined()
      expect(stateAfter.lastCleanupAt!).toBeGreaterThan(lastCleanupBefore)
    })
  })

  describe('log pruning', () => {
    async function makeLog(name: string, ageMs: number): Promise<string> {
      const logsDir = stateService.logsDir()
      await fs.mkdir(logsDir, { recursive: true })
      const filePath = path.join(logsDir, name)
      await fs.writeFile(filePath, 'log line\n')
      const when = new Date(Date.now() - ageMs)
      await fs.utimes(filePath, when, when)
      return filePath
    }

    it('deletes log files older than logMaxAgeMs', async () => {
      await makeLog('old.log', 40 * 24 * 60 * 60 * 1000) // 40 days
      await makeLog('fresh.log', 1 * 24 * 60 * 60 * 1000) // 1 day
      const handler = createCleanupHandler({ taskRegistry, stateService, projectDir, logger })

      await handler({ logMaxAgeMs: 30 * 24 * 60 * 60 * 1000 }, createContext())

      const remaining = await fs.readdir(stateService.logsDir())
      expect(remaining).toContain('fresh.log')
      expect(remaining).not.toContain('old.log')
    })

    it('does not delete in dry-run mode', async () => {
      await makeLog('old.log', 40 * 24 * 60 * 60 * 1000)
      const handler = createCleanupHandler({ taskRegistry, stateService, projectDir, logger })

      await handler({ logMaxAgeMs: 30 * 24 * 60 * 60 * 1000, dryRun: true }, createContext())

      const remaining = await fs.readdir(stateService.logsDir())
      expect(remaining).toContain('old.log')
    })

    it('skips subdirectories in the logs dir', async () => {
      const logsDir = stateService.logsDir()
      await fs.mkdir(path.join(logsDir, 'subdir'), { recursive: true })
      const when = new Date(Date.now() - 40 * 24 * 60 * 60 * 1000)
      await fs.utimes(path.join(logsDir, 'subdir'), when, when)
      const handler = createCleanupHandler({ taskRegistry, stateService, projectDir, logger })

      await handler({ logMaxAgeMs: 30 * 24 * 60 * 60 * 1000 }, createContext())

      const remaining = await fs.readdir(stateService.logsDir())
      expect(remaining).toContain('subdir')
    })

    it('tolerates a missing logs directory', async () => {
      const handler = createCleanupHandler({ taskRegistry, stateService, projectDir, logger })
      // no logs dir created
      await expect(handler({ logMaxAgeMs: 1000 }, createContext())).resolves.toBeUndefined()
    })

    it('does not delete the freshly-written active daemon log (realistic pino-roll names)', async () => {
      // Mirrors the real .sidekick/logs/ layout: rotated files plus an active file
      // whose mtime is ~now because the daemon (this very task) just logged to it.
      await makeLog('sidekickd.1.log', 40 * 24 * 60 * 60 * 1000) // stale rotated
      await makeLog('sidekickd.7.log', 0) // active, mtime ~now
      const handler = createCleanupHandler({ taskRegistry, stateService, projectDir, logger })

      await handler({ logMaxAgeMs: 30 * 24 * 60 * 60 * 1000 }, createContext())

      const remaining = await fs.readdir(stateService.logsDir())
      expect(remaining).not.toContain('sidekickd.1.log')
      expect(remaining).toContain('sidekickd.7.log')
    })

    it('stops pruning logs when the signal is aborted mid-loop', async () => {
      // Empty sessions dir so the session phase makes zero fs.stat calls; the
      // first stat call therefore belongs to the log phase.
      await fs.mkdir(sessionsDir, { recursive: true })
      await makeLog('a.log', 40 * 24 * 60 * 60 * 1000)
      await makeLog('b.log', 40 * 24 * 60 * 60 * 1000)
      const handler = createCleanupHandler({ taskRegistry, stateService, projectDir, logger })

      const abortController = new AbortController()
      const originalStat = fs.stat
      let statCalls = 0
      vi.spyOn(fs, 'stat').mockImplementation(async (p) => {
        statCalls++
        if (statCalls === 1) abortController.abort() // abort after first log file
        return originalStat(p)
      })

      await handler({ logMaxAgeMs: 30 * 24 * 60 * 60 * 1000 }, createContext({ signal: abortController.signal }))

      expect(logger.wasLogged('Log cleanup cancelled mid-execution')).toBe(true)
      // A cancelled phase must NOT claim completion (PR #190 review).
      expect(logger.wasLogged('Log cleanup completed')).toBe(false)
      // ...and a cancellation during log pruning must not record lastCleanupAt or
      // claim task completion (PR #190 review, round 3).
      expect(logger.wasLogged('Cleanup task completed')).toBe(false)
      expect((await taskRegistry.getState()).lastCleanupAt).toBeUndefined()
      // The abort fires before the second file is processed, so at least one survives.
      const remaining = await fs.readdir(stateService.logsDir())
      expect(remaining.length).toBeGreaterThanOrEqual(1)
    })

    it('continues pruning other logs when stat fails for one file', async () => {
      await fs.mkdir(sessionsDir, { recursive: true })
      const keepDeleting = await makeLog('deletable.log', 40 * 24 * 60 * 60 * 1000)
      const failing = await makeLog('failing.log', 40 * 24 * 60 * 60 * 1000)
      const handler = createCleanupHandler({ taskRegistry, stateService, projectDir, logger })

      const originalStat = fs.stat
      vi.spyOn(fs, 'stat').mockImplementation(async (p) => {
        if (p === failing) throw new Error('stat boom')
        return originalStat(p)
      })

      await handler({ logMaxAgeMs: 30 * 24 * 60 * 60 * 1000 }, createContext())

      expect(logger.wasLogged('Failed to stat log file')).toBe(true)
      const remaining = await fs.readdir(stateService.logsDir())
      // The stat-failing file is left untouched; the healthy stale file is pruned.
      expect(remaining).toContain('failing.log')
      expect(remaining).not.toContain(path.basename(keepDeleting))
    })

    it('does not throw when the logs dir read fails with a non-ENOENT error', async () => {
      await fs.mkdir(sessionsDir, { recursive: true })
      // Make the logs "directory" a regular file so readdir fails with ENOTDIR
      // (a non-ENOENT error) — exercises the log phase's catch-and-warn branch
      // without mocking fs.
      const logsDir = stateService.logsDir()
      await fs.mkdir(path.dirname(logsDir), { recursive: true })
      await fs.writeFile(logsDir, 'not a directory')
      const handler = createCleanupHandler({ taskRegistry, stateService, projectDir, logger })

      await expect(handler({ logMaxAgeMs: 1000 }, createContext())).resolves.toBeUndefined()
      expect(logger.wasLogged('Log cleanup phase failed')).toBe(true)
    })

    it('records lastCleanupAt even when the sessions dir is absent but logs were pruned', async () => {
      await makeLog('old.log', 40 * 24 * 60 * 60 * 1000) // creates logs dir; no sessions dir
      const handler = createCleanupHandler({ taskRegistry, stateService, projectDir, logger })

      const before = (await taskRegistry.getState()).lastCleanupAt ?? 0
      await handler({ logMaxAgeMs: 30 * 24 * 60 * 60 * 1000 }, createContext())
      const after = await taskRegistry.getState()

      expect(after.lastCleanupAt).toBeDefined()
      expect(after.lastCleanupAt!).toBeGreaterThan(before)
    })
  })

  describe('taskRegistry integration', () => {
    it('should mark task as started via taskRegistry', async () => {
      await fs.mkdir(sessionsDir, { recursive: true })

      // Track the task first
      await taskRegistry.trackTask({
        id: 'test-task-123',
        type: 'cleanup',
        enqueuedAt: Date.now(),
      })

      const handler = createCleanupHandler({
        taskRegistry,
        stateService,
        projectDir,
        logger,
      })

      const ctx = createContext()

      await handler({}, ctx)

      // Verify task was marked as started
      const state = await taskRegistry.getState()
      const task = state.activeTasks.find((t) => t.id === 'test-task-123')
      expect(task?.startedAt).toBeDefined()
    })
  })
})
