/**
 * Tests for CLI argument parsing (ParsedArgs / parseArgs).
 *
 * Verifies that setup-related boolean flags are correctly distinguished
 * between "explicitly set" (true/false) and "not specified" (undefined).
 */
import { describe, expect, it } from 'vitest'

import { parseArgs } from '../cli'

describe('parseArgs — setup boolean flags', () => {
  it('parses --no-statusline and --no-session-summary as false', () => {
    const args = parseArgs(['setup', '--no-statusline', '--no-session-summary'])
    expect(args.statusline).toBe(false)
    expect(args.sessionSummary).toBe(false)
  })

  it('leaves statusline/sessionSummary undefined when not passed', () => {
    const args = parseArgs(['setup'])
    expect(args.statusline).toBeUndefined()
    expect(args.sessionSummary).toBeUndefined()
  })
})
