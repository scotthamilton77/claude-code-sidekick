/**
 * Tests for the `persona caveman <level>` subcommand.
 *
 * Verifies BEHAVIOR of handlePersonaCommand for the caveman path:
 * - Writes the per-session caveman level (level + source=cli) to the state layer
 * - Reports success in the JSON response
 * - Rejects invalid levels without writing
 * - Requires --session-id
 *
 * Mirrors the harness in persona.test.ts: @sidekick/core is fully mocked, so the
 * SessionStateAccessor.write payload is the observable effect the handler controls.
 *
 * @see persona.ts handlePersonaCaveman
 */
import { Writable } from 'node:stream'
import { describe, expect, test, vi, beforeEach } from 'vitest'
import type { Logger } from '@sidekick/types'
import { createFakeLogger } from '@sidekick/testing-fixtures'

// Mock @sidekick/core before importing the module under test.
// vi.mock is hoisted, so mock functions are defined via vi.hoisted.
const { mockStateServiceDelete, mockAccessorRead, mockAccessorWrite } = vi.hoisted(() => ({
  mockStateServiceDelete: vi.fn(),
  mockAccessorRead: vi.fn(),
  mockAccessorWrite: vi.fn(),
}))

vi.mock('@sidekick/core', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@sidekick/core')>()
  return {
    // Spread everything else real: persona.ts imports CavemanModeDescriptor
    // from @sidekick/feature-session-summary, whose own module graph (e.g.
    // update-summary.ts) constructs a CoalescingGuard from @sidekick/core at
    // module load time. SessionStateAccessor is mocked below and ignores its
    // constructor args, so CavemanModeDescriptor's value never reaches an
    // assertion here — it and CoalescingGuard just need to exist for the
    // import chain to evaluate.
    ...actual,
    DaemonClient: vi.fn().mockImplementation(function () {
      return { start: vi.fn() }
    }),
    IpcService: vi.fn().mockImplementation(function () {
      return { send: vi.fn(), close: vi.fn() }
    }),
    StateService: vi.fn().mockImplementation(function () {
      return {
        sessionStatePath: vi.fn().mockReturnValue('/mock/path/to/caveman-mode.json'),
        delete: mockStateServiceDelete,
      }
    }),
    SessionStateAccessor: vi.fn().mockImplementation(function () {
      return { read: mockAccessorRead, write: mockAccessorWrite }
    }),
    sessionState: vi.fn().mockReturnValue({
      filename: 'session-persona.json',
      schema: {},
      defaultValue: null,
    }),
    discoverPersonas: vi.fn().mockReturnValue(new Map()),
    getDefaultPersonasDir: vi.fn().mockReturnValue('/mock/assets/personas'),
    configSet: vi.fn(),
    configGet: vi.fn(),
    configUnset: vi.fn(),
  }
})

/** Writable that collects output for assertions. */
class CollectingWritable extends Writable {
  data = ''

  _write(chunk: Buffer | string, _encoding: BufferEncoding, callback: (error?: Error | null) => void): void {
    this.data += chunk.toString()
    callback()
  }
}

import { handlePersonaCommand } from '../persona'

describe('persona caveman', () => {
  let stdout: CollectingWritable
  let logger: Logger
  const projectRoot = '/mock/project'

  beforeEach(() => {
    stdout = new CollectingWritable()
    logger = createFakeLogger()

    // vi.fn() created inside vi.mock factories are not cleared by restoreAllMocks.
    vi.clearAllMocks()
    mockAccessorRead.mockResolvedValue({ data: null, source: 'default' })
    mockAccessorWrite.mockResolvedValue(undefined)
    mockStateServiceDelete.mockResolvedValue(undefined)
  })

  test('writes the per-session caveman level with source=cli', async () => {
    const result = await handlePersonaCommand('caveman', ['ultra'], projectRoot, logger, stdout, {
      sessionId: 'test-session',
    })

    expect(result.exitCode).toBe(0)
    expect(mockAccessorWrite).toHaveBeenCalledWith(
      'test-session',
      expect.objectContaining({
        level: 'ultra',
        source: 'cli',
        updatedAt: expect.any(String),
      })
    )

    const output = JSON.parse(stdout.data)
    expect(output.success).toBe(true)
    expect(output.level).toBe('ultra')
  })

  test('rejects an invalid level without writing', async () => {
    const result = await handlePersonaCommand('caveman', ['mega'], projectRoot, logger, stdout, {
      sessionId: 'test-session',
    })

    expect(result.exitCode).toBe(1)
    expect(mockAccessorWrite).not.toHaveBeenCalled()
    expect(stdout.data).toContain("invalid caveman level 'mega'")
  })

  test('requires --session-id', async () => {
    const result = await handlePersonaCommand('caveman', ['full'], projectRoot, logger, stdout, {})

    expect(result.exitCode).toBe(1)
    expect(mockAccessorWrite).not.toHaveBeenCalled()
    expect(stdout.data).toContain('requires --session-id')
  })
})
