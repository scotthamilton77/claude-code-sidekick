/**
 * Tests for statusline command handler.
 *
 * Verifies BEHAVIOR of handleStatuslineCommand:
 * - Exit codes (always 0 for graceful degradation)
 * - Output format (text vs JSON)
 * - Error handling (graceful fallback)
 *
 * @see statusline.ts handleStatuslineCommand
 */
import { Writable } from 'node:stream'
import { afterEach, describe, expect, test, vi, beforeEach } from 'vitest'
import type { Logger } from '@sidekick/types'
import { createFakeLogger } from '@sidekick/testing-fixtures'

// CollectingWritable to capture stdout output
class CollectingWritable extends Writable {
  data = ''

  _write(chunk: Buffer, _encoding: BufferEncoding, callback: (error?: Error | null) => void): void {
    this.data += chunk.toString()
    callback()
  }
}

// Mock node:fs for existsSync control in persona polling tests
// vi.hoisted ensures the variable is available when the hoisted vi.mock factory runs
const { mockExistsSync } = vi.hoisted(() => ({
  mockExistsSync: vi.fn().mockReturnValue(true),
}))
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>()
  return {
    ...actual,
    existsSync: mockExistsSync,
  }
})

// Mock the service factory
const mockRender = vi.fn()
const mockCreateStatuslineService = vi.fn(() => ({
  render: mockRender,
}))

// Mock the feature-statusline package — use real stripAnsi to avoid mock drift
vi.mock('@sidekick/feature-statusline', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@sidekick/feature-statusline')>()
  return {
    ...actual,
    createStatuslineService: mockCreateStatuslineService,
  }
})

// Mock @sidekick/core to avoid SetupStatusService spawning subprocesses.
// getDevMode is hoisted so the dev-mode suppression suite below can flip it on.
const { mockGetDevMode } = vi.hoisted(() => ({ mockGetDevMode: vi.fn() }))
vi.mock('@sidekick/core', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@sidekick/core')>()
  return {
    ...actual,
    SetupStatusService: vi.fn().mockImplementation(function () {
      return { getDevMode: mockGetDevMode, setDevMode: vi.fn() }
    }),
  }
})

import { handleStatuslineCommand } from '../statusline'
import { DEV_MODE_SUPPRESSION_PREFIX } from '../../utils/dev-mode-guard.js'

/** Mirrors the persona poll deadline in statusline.ts. */
const POLL_TIMEOUT_MS = 1000
/** Mirrors the persona poll interval in statusline.ts — one timer per pump step. */
const POLL_INTERVAL_MS = 25

/**
 * Advance the fake clock in poll-sized slices until `promise` settles.
 *
 * A single `advanceTimersByTimeAsync(...)` cannot drive this poll: the loop is
 * reached only after `handleStatuslineCommand` awaits a dynamic import, which
 * no fake clock resolves. One big advance therefore spends its whole budget
 * before the first `setTimeout` exists, and the loop then waits on a clock
 * nobody advances again — the command hangs until the test timeout kills it.
 * Slicing yields real event-loop turns for the import between advances, then
 * walks the poll to its deadline in virtual time with no wall-clock wait.
 */
async function pumpFakeTimersUntilSettled(promise: Promise<unknown>, maxSteps = 200): Promise<void> {
  let settled = false
  // Two handlers, so this observer never rejects and never needs its own catch.
  void promise.then(
    () => {
      settled = true
    },
    () => {
      settled = true
    }
  )

  for (let step = 0; step < maxSteps && !settled; step++) {
    await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS)
  }

  if (!settled) {
    throw new Error(`Promise did not settle after ${maxSteps} fake-timer steps of ${POLL_INTERVAL_MS}ms`)
  }
}

describe('handleStatuslineCommand', () => {
  let stdout: CollectingWritable
  let logger: Logger

  beforeEach(() => {
    stdout = new CollectingWritable()
    logger = createFakeLogger()
    vi.clearAllMocks()
    // Reset existsSync (clearAllMocks doesn't reset implementation)
    mockExistsSync.mockReset()
    mockExistsSync.mockReturnValue(true)
    // Default: dev-mode off, so the guard proceeds and every other suite renders.
    mockGetDevMode.mockReset()
    mockGetDevMode.mockResolvedValue(false)
  })

  describe('successful render', () => {
    const mockRenderResult = {
      text: '[session] opus | 50k tokens | $0.42',
      displayMode: 'active' as const,
      staleData: false,
      viewModel: {
        model: 'opus',
        tokens: '50k',
        cost: '$0.42',
        duration: '5m',
        // Required fields for statusline.ts event logging
        tokenUsageActual: '50k',
        tokenUsageEffective: '100k',
      },
    }

    test('outputs text format by default', async () => {
      mockRender.mockResolvedValue(mockRenderResult)

      const result = await handleStatuslineCommand('/project', logger, stdout)

      expect(result.exitCode).toBe(0)
      expect(stdout.data).toBe('[session] opus | 50k tokens | $0.42\n')
    })

    test('outputs text format when explicitly requested', async () => {
      mockRender.mockResolvedValue(mockRenderResult)

      const result = await handleStatuslineCommand('/project', logger, stdout, {
        format: 'text',
      })

      expect(result.exitCode).toBe(0)
      expect(stdout.data).toContain('opus')
    })

    test('outputs JSON format when requested', async () => {
      mockRender.mockResolvedValue(mockRenderResult)

      const result = await handleStatuslineCommand('/project', logger, stdout, {
        format: 'json',
      })

      expect(result.exitCode).toBe(0)
      const output = JSON.parse(stdout.data.trim())
      expect(output.model).toBe('opus')
      expect(output.tokens).toBe('50k')
      expect(output.cost).toBe('$0.42')
    })

    test('returns exit code 0 on success', async () => {
      mockRender.mockResolvedValue(mockRenderResult)

      const result = await handleStatuslineCommand('/project', logger, stdout)

      expect(result.exitCode).toBe(0)
    })
  })

  /**
   * A published-package statusline invocation inside a dev-mode project defers
   * to the dev-mode hooks. Prompt-line safety shapes what it may say about that:
   * stdout keeps getting a harmless blank and the exit code stays 0, so the
   * notice goes to stderr instead. dev-mode-guard.ts explains why that is the
   * only channel left.
   */
  describe('dev-mode suppression is observable', () => {
    let stderrLines: string[]

    beforeEach(() => {
      mockGetDevMode.mockResolvedValue(true) // published-package invocation inside a dev-mode project
      stderrLines = []
      vi.spyOn(process.stderr, 'write').mockImplementation((chunk: unknown) => {
        stderrLines.push(String(chunk))
        return true
      })
    })

    afterEach(() => {
      vi.restoreAllMocks()
    })

    const notice = (): string | undefined => stderrLines.find((l) => l.startsWith(DEV_MODE_SUPPRESSION_PREFIX))

    test('leaves the prompt line untouched but announces suppression on stderr', async () => {
      const result = await handleStatuslineCommand('/project', logger, stdout)

      // Prompt-line safety, unchanged: blank output, exit 0, no render.
      expect(result.exitCode).toBe(0)
      expect(stdout.data).toBe('\n')
      expect(mockRender).not.toHaveBeenCalled()

      // ...and yet a caller can still tell this apart from a successful render
      // of an empty statusline.
      expect(notice()).toBeDefined()
      expect(notice()).toContain('statusline')
    })

    test('emits a parseable envelope naming the state in json format', async () => {
      const result = await handleStatuslineCommand('/project', logger, stdout, { format: 'json' })

      expect(result.exitCode).toBe(0)
      // A bare newline is not JSON at all — a machine caller could only tell
      // suppression from success by crashing.
      expect(JSON.parse(stdout.data.trim())).toEqual({ suppressed: 'dev-mode' })
    })

    test('renders normally when --force-dev-mode identifies a dev-mode invocation', async () => {
      mockRender.mockResolvedValue({
        text: '🛠 dev | [Seven of Nine]',
        displayMode: 'active',
        staleData: false,
        viewModel: { tokenUsageActual: '0', tokenUsageEffective: '0' },
      })

      const result = await handleStatuslineCommand('/project', logger, stdout, { forceDevMode: true })

      // The dev-sidekick wrappers pass this flag; that path must not change.
      expect(result.exitCode).toBe(0)
      expect(stdout.data).toContain('🛠 dev')
      expect(notice()).toBeUndefined()
    })
  })

  describe('options handling', () => {
    test('passes sessionId to service', async () => {
      mockRender.mockResolvedValue({
        text: 'test',
        displayMode: 'active',
        staleData: false,
        viewModel: {},
      })

      await handleStatuslineCommand('/project', logger, stdout, {
        sessionId: 'test-session-123',
      })

      // Service was created with correct sessionId
      expect(mockCreateStatuslineService).toHaveBeenCalledWith(
        expect.objectContaining({
          sessionId: 'test-session-123',
        })
      )
    })

    test('passes hookInput to service when provided', async () => {
      const hookInput = {
        hook_event_name: 'Status' as const,
        session_id: 'abc123',
        transcript_path: '/path/to/transcript.jsonl',
        cwd: '/project/dir',
        version: '1.0.0',
        model: { id: 'claude-opus', display_name: 'Opus' },
        workspace: { current_dir: '/project/dir', project_dir: '/project' },
        output_style: { name: 'default' },
        cost: {
          total_cost_usd: 0.42,
          total_duration_ms: 30000,
          total_api_duration_ms: 25000,
          total_lines_added: 100,
          total_lines_removed: 50,
        },
        context_window: {
          total_input_tokens: 50000,
          total_output_tokens: 10000,
          context_window_size: 200000,
          current_usage: null,
        },
      }

      mockRender.mockResolvedValue({
        text: 'test',
        displayMode: 'active',
        staleData: false,
        viewModel: {},
      })

      await handleStatuslineCommand('/project', logger, stdout, {
        hookInput,
      })

      expect(mockCreateStatuslineService).toHaveBeenCalledWith(
        expect.objectContaining({
          hookInput,
        })
      )
    })

    test('passes isResumed flag to service', async () => {
      mockRender.mockResolvedValue({
        text: 'resumed',
        displayMode: 'active',
        staleData: false,
        viewModel: {},
      })

      await handleStatuslineCommand('/project', logger, stdout, {
        isResumed: true,
      })

      expect(mockCreateStatuslineService).toHaveBeenCalledWith(
        expect.objectContaining({
          isResumedSession: true,
        })
      )
    })

    test('defaults sessionId to "current"', async () => {
      mockRender.mockResolvedValue({
        text: 'test',
        displayMode: 'active',
        staleData: false,
        viewModel: {},
      })

      await handleStatuslineCommand('/project', logger, stdout, {})

      // Defaults to 'current' sessionId when not specified
      expect(mockCreateStatuslineService).toHaveBeenCalledWith(
        expect.objectContaining({
          sessionId: 'current',
        })
      )
    })
  })

  describe('error handling - graceful degradation', () => {
    test('returns exit code 0 even on render error', async () => {
      mockRender.mockRejectedValue(new Error('Service failed'))

      const result = await handleStatuslineCommand('/project', logger, stdout)

      expect(result.exitCode).toBe(0) // Don't fail the shell prompt
    })

    test('outputs fallback text on error in text mode', async () => {
      mockRender.mockRejectedValue(new Error('Service failed'))

      await handleStatuslineCommand('/project', logger, stdout, {
        format: 'text',
      })

      expect(stdout.data).toBe('[sidekick]\n')
    })

    test('outputs error JSON on error in json mode', async () => {
      mockRender.mockRejectedValue(new Error('Service failed'))

      await handleStatuslineCommand('/project', logger, stdout, {
        format: 'json',
      })

      const output = JSON.parse(stdout.data.trim())
      expect(output.error).toBe('render_failed')
    })

    test('logs warning on error', async () => {
      mockRender.mockRejectedValue(new Error('Service failed'))

      await handleStatuslineCommand('/project', logger, stdout)

      expect(logger.warn).toHaveBeenCalledWith(
        'Statusline render failed',
        expect.objectContaining({ durationMs: expect.any(Number) })
      )
    })
  })

  describe('service configuration', () => {
    test('passes configService when provided', async () => {
      const mockConfigService = { core: {}, getFeature: vi.fn() }
      mockRender.mockResolvedValue({
        text: 'test',
        displayMode: 'active',
        staleData: false,
        viewModel: {},
      })

      await handleStatuslineCommand('/project', logger, stdout, {
        configService: mockConfigService as never,
      })

      expect(mockCreateStatuslineService).toHaveBeenCalledWith(
        expect.objectContaining({
          configService: mockConfigService,
        })
      )
    })

    test('passes asset resolver when provided', async () => {
      const mockAssets = { resolve: vi.fn() }
      mockRender.mockResolvedValue({
        text: 'test',
        displayMode: 'active',
        staleData: false,
        viewModel: {},
      })

      await handleStatuslineCommand('/project', logger, stdout, {
        assets: mockAssets as never,
      })

      expect(mockCreateStatuslineService).toHaveBeenCalledWith(
        expect.objectContaining({
          assets: mockAssets,
        })
      )
    })

    test('enables colors for text format', async () => {
      mockRender.mockResolvedValue({
        text: 'test',
        displayMode: 'active',
        staleData: false,
        viewModel: {},
      })

      await handleStatuslineCommand('/project', logger, stdout, {
        format: 'text',
      })

      expect(mockCreateStatuslineService).toHaveBeenCalledWith(
        expect.objectContaining({
          useColors: true,
        })
      )
    })

    test('disables colors for json format', async () => {
      mockRender.mockResolvedValue({
        text: 'test',
        displayMode: 'active',
        staleData: false,
        viewModel: {},
      })

      await handleStatuslineCommand('/project', logger, stdout, {
        format: 'json',
      })

      expect(mockCreateStatuslineService).toHaveBeenCalledWith(
        expect.objectContaining({
          useColors: false,
        })
      )
    })
  })

  describe('statusline:rendered event enrichment', () => {
    const renderResultWithAnsi = {
      text: '\x1b[32m[session]\x1b[0m opus | 50k',
      displayMode: 'session_summary' as const,
      staleData: false,
      viewModel: {
        model: 'opus',
        tokenUsageActual: '50000',
        tokenUsageEffective: '100k',
      },
    }

    test('includes renderedText (ANSI-stripped) in statusline:rendered event', async () => {
      mockRender.mockResolvedValue(renderResultWithAnsi)

      await handleStatuslineCommand('/project', logger, stdout)

      expect(logger.info).toHaveBeenCalledWith(
        'statusline:rendered',
        expect.objectContaining({
          type: 'statusline:rendered',
          renderedText: '[session] opus | 50k',
        })
      )
    })

    test('includes hookInput summary in statusline:rendered event when hookInput provided', async () => {
      mockRender.mockResolvedValue(renderResultWithAnsi)

      await handleStatuslineCommand('/project', logger, stdout, {
        hookInput: {
          hook_event_name: 'Status' as const,
          session_id: 'abc123',
          transcript_path: '/path/transcript.jsonl',
          cwd: '/project/dir',
          version: '2.0.0',
          model: { id: 'claude-opus', display_name: 'Opus 4.6' },
          workspace: { current_dir: '/project', project_dir: '/project' },
          output_style: { name: 'default' },
          cost: {
            total_cost_usd: 0,
            total_duration_ms: 0,
            total_api_duration_ms: 0,
            total_lines_added: 0,
            total_lines_removed: 0,
          },
          context_window: {
            total_input_tokens: 50000,
            total_output_tokens: 10000,
            context_window_size: 200000,
            current_usage: null,
          },
        },
      })

      expect(logger.info).toHaveBeenCalledWith(
        'statusline:rendered',
        expect.objectContaining({
          type: 'statusline:rendered',
          hookInput: expect.objectContaining({
            session_id: 'abc123',
            model: 'Opus 4.6',
            cwd: '/project/dir',
            version: '2.0.0',
          }),
        })
      )
    })

    test('omits hookInput from event when no hookInput provided', async () => {
      mockRender.mockResolvedValue(renderResultWithAnsi)

      await handleStatuslineCommand('/project', logger, stdout)

      const renderedCall = (logger.info as ReturnType<typeof vi.fn>).mock.calls.find(
        (call: unknown[]) =>
          typeof call[1] === 'object' && (call[1] as Record<string, unknown>).type === 'statusline:rendered'
      )
      expect(renderedCall).toBeDefined()
      expect(renderedCall![1]).not.toHaveProperty('hookInput')
    })
  })

  describe('persona file polling (new session race condition)', () => {
    const mockRenderResult = {
      text: '[session] opus | 50k tokens | $0.42',
      displayMode: 'active' as const,
      staleData: false,
      viewModel: {
        model: 'opus',
        tokenUsageActual: '50k',
        tokenUsageEffective: '100k',
      },
    }

    afterEach(() => {
      vi.useRealTimers()
    })

    test('skips polling when sessionId is "current"', async () => {
      mockExistsSync.mockReturnValue(false)
      mockRender.mockResolvedValue(mockRenderResult)

      await handleStatuslineCommand('/project', logger, stdout)

      // Should not check for persona file when sessionId is 'current'
      expect(mockExistsSync).not.toHaveBeenCalledWith(expect.stringContaining('session-persona.json'))
    })

    test('skips polling when persona file already exists', async () => {
      mockExistsSync.mockReturnValue(true)
      mockRender.mockResolvedValue(mockRenderResult)

      await handleStatuslineCommand('/project', logger, stdout, {
        sessionId: 'test-session',
      })

      // File exists on first check — no polling, no log
      expect(logger.info).not.toHaveBeenCalledWith(expect.stringContaining('Persona file'), expect.anything())
    })

    test('polls and finds persona file', async () => {
      let callCount = 0
      mockExistsSync.mockImplementation((p: unknown) => {
        if (typeof p === 'string' && p.includes('session-persona.json')) {
          return ++callCount > 3
        }
        return true
      })
      mockRender.mockResolvedValue(mockRenderResult)

      await handleStatuslineCommand('/project', logger, stdout, {
        sessionId: 'test-session',
      })

      expect(logger.info).toHaveBeenCalledWith(
        'Persona file appeared after polling',
        expect.objectContaining({
          sessionId: 'test-session',
          waitedMs: expect.any(Number),
        })
      )
    })

    test('logs timeout when persona file never appears', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'performance'] })
      mockExistsSync.mockImplementation((p: unknown) => {
        if (typeof p === 'string' && p.includes('session-persona.json')) return false
        return true
      })
      mockRender.mockResolvedValue(mockRenderResult)

      const promise = handleStatuslineCommand('/project', logger, stdout, {
        sessionId: 'test-session',
      })

      await pumpFakeTimersUntilSettled(promise)
      await promise

      const timeoutCall = (logger.info as ReturnType<typeof vi.fn>).mock.calls.find(
        (call: unknown[]) => call[0] === 'Persona file poll timed out'
      )
      expect(timeoutCall).toBeDefined()
      expect(timeoutCall![1]).toMatchObject({ sessionId: 'test-session' })
      // waitedMs is measured with the faked performance clock, so a full
      // timeout here proves the poll ran to its deadline in virtual time —
      // not that the test out-waited a real one.
      expect((timeoutCall![1] as { waitedMs: number }).waitedMs).toBeGreaterThanOrEqual(POLL_TIMEOUT_MS)
    })
  })
})
