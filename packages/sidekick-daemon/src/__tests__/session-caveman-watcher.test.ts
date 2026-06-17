import fs from 'fs/promises'
import os from 'os'
import path from 'path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { MockLogger } from '@sidekick/testing-fixtures'
import { extractSessionIdFromCavemanPath, SessionCavemanWatcher } from '../session-caveman-watcher.js'

let tmpDir: string
let sidekickDir: string
let logger: MockLogger

describe('extractSessionIdFromCavemanPath', () => {
  it('extracts session ID from valid Unix path', () => {
    const p = '/Users/scott/project/.sidekick/sessions/abc123/state/caveman-mode.json'
    expect(extractSessionIdFromCavemanPath(p)).toBe('abc123')
  })

  it('extracts session ID from Windows path', () => {
    const p = 'C:\\Users\\scott\\project\\.sidekick\\sessions\\abc123\\state\\caveman-mode.json'
    expect(extractSessionIdFromCavemanPath(p)).toBe('abc123')
  })

  it('extracts UUID-format session ID', () => {
    const p = '/project/.sidekick/sessions/550e8400-e29b-41d4-a716-446655440000/state/caveman-mode.json'
    expect(extractSessionIdFromCavemanPath(p)).toBe('550e8400-e29b-41d4-a716-446655440000')
  })

  it('returns null for path without /sessions/', () => {
    expect(extractSessionIdFromCavemanPath('/project/.sidekick/core.yaml')).toBeNull()
  })

  it('returns null for path ending at sessions dir', () => {
    expect(extractSessionIdFromCavemanPath('/project/.sidekick/sessions')).toBeNull()
  })

  it('returns null for path ending immediately after session ID', () => {
    expect(extractSessionIdFromCavemanPath('/project/.sidekick/sessions/abc123')).toBeNull()
  })

  it('uses last /sessions/ segment when multiple appear', () => {
    const p = '/sessions/old/.sidekick/sessions/abc123/state/caveman-mode.json'
    expect(extractSessionIdFromCavemanPath(p)).toBe('abc123')
  })
})

describe('SessionCavemanWatcher', () => {
  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'sidekick-caveman-watcher-test-'))
    sidekickDir = path.join(tmpDir, '.sidekick')
    logger = new MockLogger()
  })

  afterEach(async () => {
    vi.restoreAllMocks()
    await new Promise((r) => setImmediate(r))
    try {
      await fs.rm(tmpDir, { recursive: true, force: true })
    } catch {
      // Cleanup may fail
    }
  })

  describe('start', () => {
    it('logs start message with sidekickDir', () => {
      const onChange = vi.fn()
      const watcher = new SessionCavemanWatcher({ sidekickDir }, logger, onChange)
      watcher.start()
      expect(logger.wasLogged('SessionCavemanWatcher started')).toBe(true)
      const entry = logger.recordedLogs.find((l) => l.msg === 'SessionCavemanWatcher started')
      expect(entry?.meta?.sidekickDir).toBe(sidekickDir)
      watcher.stop()
    })

    it('does not throw when watched directory does not exist', () => {
      const onChange = vi.fn()
      const watcher = new SessionCavemanWatcher({ sidekickDir: '/nonexistent/.sidekick' }, logger, onChange)
      expect(() => watcher.start()).not.toThrow()
      watcher.stop()
    })

    it('ready() resolves after start', async () => {
      const sessionDir = path.join(sidekickDir, 'sessions', 'test', 'state')
      await fs.mkdir(sessionDir, { recursive: true })
      const onChange = vi.fn()
      const watcher = new SessionCavemanWatcher({ sidekickDir }, logger, onChange)
      watcher.start()
      await expect(watcher.ready()).resolves.toBeUndefined()
      watcher.stop()
    })

    it('ready() resolves immediately when not started', async () => {
      const onChange = vi.fn()
      const watcher = new SessionCavemanWatcher({ sidekickDir }, logger, onChange)
      await expect(watcher.ready()).resolves.toBeUndefined()
    })
  })

  describe('stop', () => {
    it('logs stop message', () => {
      const onChange = vi.fn()
      const watcher = new SessionCavemanWatcher({ sidekickDir }, logger, onChange)
      watcher.start()
      watcher.stop()
      expect(logger.wasLogged('SessionCavemanWatcher stopped')).toBe(true)
    })

    it('handles stop() before start() without throwing', () => {
      const onChange = vi.fn()
      const watcher = new SessionCavemanWatcher({ sidekickDir }, logger, onChange)
      expect(() => watcher.stop()).not.toThrow()
    })

    it('handles multiple stop() calls', () => {
      const onChange = vi.fn()
      const watcher = new SessionCavemanWatcher({ sidekickDir }, logger, onChange)
      watcher.start()
      watcher.stop()
      watcher.stop()
      const stopLogs = logger.recordedLogs.filter((l) => l.msg === 'SessionCavemanWatcher stopped')
      expect(stopLogs.length).toBe(2)
    })
  })

  describe('file watching (real FS events)', () => {
    it('detects caveman-mode.json change and calls onChange', async () => {
      const sessionId = 'fs-watch-test'
      const stateDir = path.join(sidekickDir, 'sessions', sessionId, 'state')
      await fs.mkdir(stateDir, { recursive: true })
      const cavemanFile = path.join(stateDir, 'caveman-mode.json')
      await fs.writeFile(cavemanFile, '{"level":"full","source":"cli","updatedAt":"2026-01-01T00:00:00Z"}')

      const onChange = vi.fn()
      const watcher = new SessionCavemanWatcher({ sidekickDir }, logger, onChange)
      watcher.start()
      await watcher.ready()

      await fs.writeFile(cavemanFile, '{"level":"ultra","source":"cli","updatedAt":"2026-01-01T00:01:00Z"}')
      await new Promise((r) => setTimeout(r, 300))

      expect(onChange).toHaveBeenCalledWith(expect.objectContaining({ sessionId, eventType: 'change' }))
      watcher.stop()
    })

    it('detects caveman-mode.json add (file created after watch starts)', async () => {
      const sessionId = 'fs-add-test'
      const stateDir = path.join(sidekickDir, 'sessions', sessionId, 'state')
      await fs.mkdir(stateDir, { recursive: true })

      const onChange = vi.fn()
      const watcher = new SessionCavemanWatcher({ sidekickDir }, logger, onChange)
      watcher.start()
      await watcher.ready()

      const cavemanFile = path.join(stateDir, 'caveman-mode.json')
      await fs.writeFile(cavemanFile, '{"level":"full","source":"cli","updatedAt":"2026-01-01T00:00:00Z"}')
      await new Promise((r) => setTimeout(r, 300))

      expect(onChange).toHaveBeenCalledWith(expect.objectContaining({ sessionId, eventType: 'add' }))
      watcher.stop()
    })

    it('detects caveman-mode.json unlink (file deleted)', async () => {
      const sessionId = 'fs-unlink-test'
      const stateDir = path.join(sidekickDir, 'sessions', sessionId, 'state')
      await fs.mkdir(stateDir, { recursive: true })
      const cavemanFile = path.join(stateDir, 'caveman-mode.json')
      await fs.writeFile(cavemanFile, '{"level":"off","source":"cli","updatedAt":"2026-01-01T00:00:00Z"}')

      const onChange = vi.fn()
      const watcher = new SessionCavemanWatcher({ sidekickDir }, logger, onChange)
      watcher.start()
      await watcher.ready()

      await fs.rm(cavemanFile)
      await new Promise((r) => setTimeout(r, 300))

      expect(onChange).toHaveBeenCalledWith(expect.objectContaining({ sessionId, eventType: 'unlink' }))
      watcher.stop()
    })

    it('stops watching after stop() — no callback for changes after stop', async () => {
      const sessionId = 'stop-watch-test'
      const stateDir = path.join(sidekickDir, 'sessions', sessionId, 'state')
      await fs.mkdir(stateDir, { recursive: true })
      const cavemanFile = path.join(stateDir, 'caveman-mode.json')
      await fs.writeFile(cavemanFile, '{}')

      const onChange = vi.fn()
      const watcher = new SessionCavemanWatcher({ sidekickDir }, logger, onChange)
      watcher.start()
      await watcher.ready()
      watcher.stop()

      await new Promise((r) => setTimeout(r, 100))
      await fs.writeFile(cavemanFile, '{"changed":true}')
      await new Promise((r) => setTimeout(r, 300))

      expect(onChange).not.toHaveBeenCalled()
    })
  })

  describe('handleEvent (direct invocation)', () => {
    function getHandleEvent(watcher: SessionCavemanWatcher) {
      return (watcher as unknown as { handleEvent: (type: string, path: string) => void }).handleEvent.bind(watcher)
    }

    it('calls onChange with correct event after debounce', async () => {
      const onChange = vi.fn()
      const watcher = new SessionCavemanWatcher({ sidekickDir }, logger, onChange)
      const handleEvent = getHandleEvent(watcher)

      const filePath = '/project/.sidekick/sessions/test-session/state/caveman-mode.json'
      handleEvent('change', filePath)
      await new Promise((r) => setTimeout(r, 150))

      expect(onChange).toHaveBeenCalledWith({
        sessionId: 'test-session',
        eventType: 'change',
        fullPath: filePath,
      })
    })

    it('handles add event type', async () => {
      const onChange = vi.fn()
      const watcher = new SessionCavemanWatcher({ sidekickDir }, logger, onChange)
      const handleEvent = getHandleEvent(watcher)

      const filePath = '/project/.sidekick/sessions/new-session/state/caveman-mode.json'
      handleEvent('add', filePath)
      await new Promise((r) => setTimeout(r, 150))

      expect(onChange).toHaveBeenCalledWith(expect.objectContaining({ sessionId: 'new-session', eventType: 'add' }))
    })

    it('handles unlink event type', async () => {
      const onChange = vi.fn()
      const watcher = new SessionCavemanWatcher({ sidekickDir }, logger, onChange)
      const handleEvent = getHandleEvent(watcher)

      const filePath = '/project/.sidekick/sessions/deleted-session/state/caveman-mode.json'
      handleEvent('unlink', filePath)
      await new Promise((r) => setTimeout(r, 150))

      expect(onChange).toHaveBeenCalledWith(expect.objectContaining({ eventType: 'unlink' }))
    })

    it('logs warning when session ID cannot be extracted from a caveman-mode.json path', () => {
      const onChange = vi.fn()
      const watcher = new SessionCavemanWatcher({ sidekickDir }, logger, onChange)
      const handleEvent = getHandleEvent(watcher)

      // Path has the right filename but lacks the /sessions/<id>/ structure
      handleEvent('change', '/invalid/path/caveman-mode.json')
      expect(logger.wasLoggedAtLevel('Could not extract session ID from caveman file path', 'warn')).toBe(true)
      expect(onChange).not.toHaveBeenCalled()
    })

    it('logs error when onChange handler throws', async () => {
      const onChange = vi.fn().mockImplementation(() => {
        throw new Error('boom')
      })
      const watcher = new SessionCavemanWatcher({ sidekickDir }, logger, onChange)
      const handleEvent = getHandleEvent(watcher)

      handleEvent('change', '/project/.sidekick/sessions/err-session/state/caveman-mode.json')
      await new Promise((r) => setTimeout(r, 150))

      expect(logger.wasLoggedAtLevel('Error in caveman change handler', 'error')).toBe(true)
      const entry = logger.recordedLogs.find((l) => l.msg === 'Error in caveman change handler')
      expect(entry?.meta?.error).toBe('boom')
      expect(entry?.meta?.sessionId).toBe('err-session')
    })

    it('debounces multiple rapid events for the same file', async () => {
      const onChange = vi.fn()
      const watcher = new SessionCavemanWatcher({ sidekickDir }, logger, onChange)
      const handleEvent = getHandleEvent(watcher)

      const filePath = '/project/.sidekick/sessions/rapid-session/state/caveman-mode.json'
      handleEvent('change', filePath)
      handleEvent('change', filePath)
      handleEvent('change', filePath)
      await new Promise((r) => setTimeout(r, 200))

      expect(onChange).toHaveBeenCalledTimes(1)
    })

    it('handles events for different sessions independently', async () => {
      const onChange = vi.fn()
      const watcher = new SessionCavemanWatcher({ sidekickDir }, logger, onChange)
      const handleEvent = getHandleEvent(watcher)

      handleEvent('change', '/project/.sidekick/sessions/session-a/state/caveman-mode.json')
      handleEvent('change', '/project/.sidekick/sessions/session-b/state/caveman-mode.json')
      await new Promise((r) => setTimeout(r, 200))

      expect(onChange).toHaveBeenCalledTimes(2)
      expect(onChange).toHaveBeenCalledWith(expect.objectContaining({ sessionId: 'session-a' }))
      expect(onChange).toHaveBeenCalledWith(expect.objectContaining({ sessionId: 'session-b' }))
    })

    it('ignores events for non-caveman-mode.json files (feedback loop guard)', async () => {
      const onChange = vi.fn()
      const watcher = new SessionCavemanWatcher({ sidekickDir }, logger, onChange)
      const handleEvent = getHandleEvent(watcher)

      // These are the state files that the daemon writes during stageCavemanRemindersOnChange,
      // which previously caused a self-sustaining ~160-fire feedback loop.
      const stateFiles = [
        '/project/.sidekick/sessions/test-session/state/reminder-throttle.json',
        '/project/.sidekick/sessions/test-session/state/last-staged-persona.json',
        '/project/.sidekick/sessions/test-session/state/some-other-state.json',
      ]
      for (const filePath of stateFiles) {
        handleEvent('change', filePath)
      }
      await new Promise((r) => setTimeout(r, 200))

      expect(onChange).not.toHaveBeenCalled()
    })

    it('clears pending debounce timers when stop() is called', async () => {
      const onChange = vi.fn()
      const watcher = new SessionCavemanWatcher({ sidekickDir }, logger, onChange)
      const handleEvent = getHandleEvent(watcher)

      const filePath = '/project/.sidekick/sessions/pending-session/state/caveman-mode.json'
      handleEvent('change', filePath)
      watcher.stop()
      await new Promise((r) => setTimeout(r, 200))

      expect(onChange).not.toHaveBeenCalled()
    })
  })
})
