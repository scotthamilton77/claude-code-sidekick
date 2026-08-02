/**
 * Tests for shared dev-mode conflict detection guard.
 */
import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest'
import { createFakeLogger } from '@sidekick/testing-fixtures'
import type { Logger } from '@sidekick/types'
import { checkDevModeConflict, DEV_MODE_SUPPRESSION_PREFIX } from '../../utils/dev-mode-guard.js'

// Track mock calls for SetupStatusService
const mockGetDevMode = vi.fn()
const mockSetDevMode = vi.fn()
const mockDetectDevModeFromSettings = vi.fn()

vi.mock('@sidekick/core', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@sidekick/core')>()
  return {
    toErrorMessage: actual.toErrorMessage,
    detectDevModeFromSettings: (...args: unknown[]) => mockDetectDevModeFromSettings(...args),
    SetupStatusService: vi.fn().mockImplementation(function () {
      return {
        getDevMode: mockGetDevMode,
        setDevMode: mockSetDevMode,
      }
    }),
  }
})

describe('checkDevModeConflict', () => {
  let logger: Logger
  // Captured so bail cases can assert the suppression notice and proceed cases
  // can assert its absence; also keeps the notices out of the test report.
  let stderrLines: string[]

  const suppressionNotices = (): string[] => stderrLines.filter((l) => l.startsWith(DEV_MODE_SUPPRESSION_PREFIX))

  beforeEach(() => {
    logger = createFakeLogger()
    stderrLines = []
    vi.spyOn(process.stderr, 'write').mockImplementation((chunk: unknown) => {
      stderrLines.push(String(chunk))
      return true
    })
    mockGetDevMode.mockClear()
    mockSetDevMode.mockClear()
    mockDetectDevModeFromSettings.mockClear()
    mockDetectDevModeFromSettings.mockResolvedValue(false) // default: no dev markers present
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  describe('when forceDevMode is true (dev-mode hooks)', () => {
    test('returns "proceed" when devMode flag is already on', async () => {
      mockGetDevMode.mockResolvedValue(true)

      const result = await checkDevModeConflict('/project', true, logger, 'test-hook')

      expect(result).toBe('proceed')
      expect(mockSetDevMode).not.toHaveBeenCalled()
    })

    test('auto-corrects devMode flag when off and returns "proceed"', async () => {
      mockGetDevMode.mockResolvedValue(false)

      const result = await checkDevModeConflict('/project', true, logger, 'test-hook')

      expect(result).toBe('proceed')
      expect(mockSetDevMode).toHaveBeenCalledWith(true)
    })

    test('returns "proceed" even if auto-correct fails', async () => {
      mockGetDevMode.mockResolvedValue(false)
      mockSetDevMode.mockRejectedValue(new Error('disk full'))

      // This should NOT throw -- errors are logged, not thrown
      const result = await checkDevModeConflict('/project', true, logger, 'test-hook')

      expect(result).toBe('proceed')
    })

    test('returns "proceed" if getDevMode throws', async () => {
      mockGetDevMode.mockRejectedValue(new Error('permission denied'))

      const result = await checkDevModeConflict('/project', true, logger, 'test-hook')

      expect(result).toBe('proceed')
    })
  })

  describe('when forceDevMode is false/undefined (plugin hooks)', () => {
    test('returns "bail" when devMode is active, and says so on stderr', async () => {
      mockGetDevMode.mockResolvedValue(true)

      const result = await checkDevModeConflict('/project', false, logger, 'test-hook')

      expect(result).toBe('bail')
      // Without this the caller sees only a no-op payload and exit 0, which is
      // indistinguishable from a successful empty render (sidekick-6sjj).
      expect(suppressionNotices()).toHaveLength(1)
      expect(suppressionNotices()[0]).toContain('test-hook')
    })

    test('returns "proceed" when devMode is not active', async () => {
      mockGetDevMode.mockResolvedValue(false)

      const result = await checkDevModeConflict('/project', false, logger, 'test-hook')

      expect(result).toBe('proceed')
      expect(suppressionNotices()).toHaveLength(0)
    })

    test('returns "proceed" when undefined (fail open)', async () => {
      mockGetDevMode.mockResolvedValue(false)

      const result = await checkDevModeConflict('/project', undefined, logger, 'test-hook')

      expect(result).toBe('proceed')
    })

    test('returns "proceed" if getDevMode throws and no dev markers present (fail-closed on markers)', async () => {
      mockGetDevMode.mockRejectedValue(new Error('file not found'))
      // mockDetectDevModeFromSettings defaults to false (no markers) in beforeEach

      const result = await checkDevModeConflict('/project', false, logger, 'test-hook')

      expect(result).toBe('proceed')
    })

    test('returns "bail" if getDevMode throws but dev markers ARE present (fail-closed)', async () => {
      mockGetDevMode.mockRejectedValue(new Error('file not found'))
      mockDetectDevModeFromSettings.mockResolvedValue(true)

      const result = await checkDevModeConflict('/project', false, logger, 'test-hook')

      expect(result).toBe('bail')
      expect(suppressionNotices()).toHaveLength(1)
    })
  })
})
