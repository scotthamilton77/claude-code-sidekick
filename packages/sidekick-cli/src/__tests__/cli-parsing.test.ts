/**
 * Tests for CLI parsing functions.
 *
 * Verifies behavior of input parsing at the CLI boundary:
 * - parseHookInput: JSON parsing from stdin
 * - parseStatuslineInput: Claude Code status input parsing
 *
 * These are pure functions that validate/transform external input.
 * Tests focus on behavior (return values), not implementation details.
 */
import { describe, expect, test } from 'vitest'

import { parseHookInput } from '../cli'
import { parseStatuslineInput } from '../commands/statusline'

describe('parseHookInput', () => {
  test('returns undefined for undefined input', () => {
    expect(parseHookInput(undefined)).toBeUndefined()
  })

  test('returns undefined for empty string', () => {
    expect(parseHookInput('')).toBeUndefined()
  })

  test('returns undefined for whitespace-only string', () => {
    expect(parseHookInput('   \n\t  ')).toBeUndefined()
  })

  test('returns undefined for invalid JSON', () => {
    expect(parseHookInput('not json')).toBeUndefined()
    expect(parseHookInput('{invalid')).toBeUndefined()
    expect(parseHookInput('{"unclosed": ')).toBeUndefined()
  })

  test('returns undefined when session_id is missing', () => {
    expect(parseHookInput(JSON.stringify({ other: 'data' }))).toBeUndefined()
    expect(parseHookInput(JSON.stringify({}))).toBeUndefined()
  })

  test('returns undefined when session_id is not a string', () => {
    expect(parseHookInput(JSON.stringify({ session_id: 123 }))).toBeUndefined()
    expect(parseHookInput(JSON.stringify({ session_id: null }))).toBeUndefined()
    expect(parseHookInput(JSON.stringify({ session_id: ['arr'] }))).toBeUndefined()
  })

  test('extracts session_id from valid input', () => {
    const result = parseHookInput(JSON.stringify({ session_id: 'abc123' }))
    expect(result?.sessionId).toBe('abc123')
  })

  test('extracts all optional fields when present', () => {
    const input = {
      session_id: 'abc',
      transcript_path: '/path/to/transcript.jsonl',
      cwd: '/project/dir',
      hook_event_name: 'SessionStart',
      permission_mode: 'strict',
    }
    const result = parseHookInput(JSON.stringify(input))

    expect(result).toEqual({
      sessionId: 'abc',
      transcriptPath: '/path/to/transcript.jsonl',
      cwd: '/project/dir',
      hookEventName: 'SessionStart',
      permissionMode: 'strict',
      sessionType: 'interactive',
      raw: input,
    })
  })

  test('provides defaults for missing optional fields', () => {
    const input = { session_id: 'minimal' }
    const result = parseHookInput(JSON.stringify(input))

    expect(result?.sessionId).toBe('minimal')
    expect(result?.transcriptPath).toBe('')
    expect(result?.cwd).toBeUndefined()
    expect(result?.hookEventName).toBe('unknown')
    expect(result?.permissionMode).toBeUndefined()
  })

  test('preserves raw input object for handler access', () => {
    const input = {
      session_id: 'test',
      custom_field: 'custom_value',
      nested: { data: 123 },
    }
    const result = parseHookInput(JSON.stringify(input))

    expect(result?.raw).toEqual(input)
  })

  test('ignores non-string types for optional string fields', () => {
    const input = {
      session_id: 'test',
      transcript_path: 123, // number, should be ignored
      cwd: ['array'], // array, should be ignored
      hook_event_name: { obj: true }, // object, should be ignored
    }
    const result = parseHookInput(JSON.stringify(input))

    expect(result?.sessionId).toBe('test')
    expect(result?.transcriptPath).toBe('')
    expect(result?.cwd).toBeUndefined()
    expect(result?.hookEventName).toBe('unknown')
  })

  test('extracts agent_id and agent_type when present (subagent hooks)', () => {
    const input = {
      session_id: 'sess-agent',
      hook_event_name: 'SubagentStart',
      agent_id: 'agent-abc-123',
      agent_type: 'Bash',
    }
    const result = parseHookInput(JSON.stringify(input))

    expect(result?.agentId).toBe('agent-abc-123')
    expect(result?.agentType).toBe('Bash')
  })

  test('agentId and agentType are undefined when absent from payload', () => {
    const input = {
      session_id: 'sess-no-agent',
      hook_event_name: 'PreToolUse',
    }
    const result = parseHookInput(JSON.stringify(input))

    expect(result?.agentId).toBeUndefined()
    expect(result?.agentType).toBeUndefined()
  })

  test('ignores non-string agent_id and agent_type', () => {
    const input = {
      session_id: 'sess-bad-agent',
      hook_event_name: 'SubagentStart',
      agent_id: 42, // number — ignored
      agent_type: null, // null — ignored
    }
    const result = parseHookInput(JSON.stringify(input))

    expect(result?.agentId).toBeUndefined()
    expect(result?.agentType).toBeUndefined()
  })
})

describe('parseHookInput — sessionType detection', () => {
  test('resolves "agent" when agent_id is present (regardless of entrypoint)', () => {
    const input = { session_id: 'sess-a', hook_event_name: 'PreToolUse', agent_id: 'agent-xyz' }
    const result = parseHookInput(JSON.stringify(input), 'cli')

    expect(result?.sessionType).toBe('agent')
  })

  test('resolves "non-interactive" when no agent_id and entrypoint is sdk-cli', () => {
    const input = { session_id: 'sess-p', hook_event_name: 'UserPromptSubmit' }
    const result = parseHookInput(JSON.stringify(input), 'sdk-cli')

    expect(result?.sessionType).toBe('non-interactive')
  })

  test('resolves "interactive" when no agent_id and entrypoint is cli', () => {
    const input = { session_id: 'sess-i', hook_event_name: 'UserPromptSubmit' }
    const result = parseHookInput(JSON.stringify(input), 'cli')

    expect(result?.sessionType).toBe('interactive')
  })

  test('defaults to "interactive" when entrypoint is absent', () => {
    const input = { session_id: 'sess-d', hook_event_name: 'SessionStart' }
    const result = parseHookInput(JSON.stringify(input))

    expect(result?.sessionType).toBe('interactive')
  })
})

describe('parseStatuslineInput', () => {
  test('returns undefined when session_id is missing', () => {
    expect(parseStatuslineInput({ cwd: '/project' })).toBeUndefined()
  })

  test('returns undefined when session_id is not a string', () => {
    expect(parseStatuslineInput({ session_id: 123, cwd: '/project' })).toBeUndefined()
  })

  test('returns undefined when cwd is missing', () => {
    expect(parseStatuslineInput({ session_id: 'abc' })).toBeUndefined()
  })

  test('returns undefined when cwd is not a string', () => {
    expect(parseStatuslineInput({ session_id: 'abc', cwd: 123 })).toBeUndefined()
  })

  test('parses minimal valid input with defaults', () => {
    const result = parseStatuslineInput({ session_id: 'abc123', cwd: '/project' })

    expect(result).toBeDefined()
    expect(result?.session_id).toBe('abc123')
    expect(result?.cwd).toBe('/project')
    expect(result?.hook_event_name).toBe('Status')
    expect(result?.version).toBe('unknown')
    expect(result?.model.id).toBe('unknown')
    expect(result?.model.display_name).toBe('unknown')
    expect(result?.cost.total_cost_usd).toBe(0)
  })

  test('extracts nested model fields', () => {
    const input = {
      session_id: 'test',
      cwd: '/project',
      model: {
        id: 'claude-3-opus',
        display_name: 'Claude 3 Opus',
      },
    }
    const result = parseStatuslineInput(input)

    expect(result?.model.id).toBe('claude-3-opus')
    expect(result?.model.display_name).toBe('Claude 3 Opus')
  })

  test('extracts model effort level', () => {
    const input = {
      session_id: 'test',
      cwd: '/project',
      effort: { level: 'high' },
    }
    const result = parseStatuslineInput(input)

    expect(result?.effort).toEqual({ level: 'high' })
  })

  test('leaves effort undefined when absent', () => {
    const result = parseStatuslineInput({ session_id: 'test', cwd: '/project' })

    expect(result?.effort).toBeUndefined()
  })

  test('extracts nested workspace fields', () => {
    const input = {
      session_id: 'test',
      cwd: '/project/subdir',
      workspace: {
        current_dir: '/project/subdir',
        project_dir: '/project',
      },
    }
    const result = parseStatuslineInput(input)

    expect(result?.workspace.current_dir).toBe('/project/subdir')
    expect(result?.workspace.project_dir).toBe('/project')
  })

  test('extracts cost metrics', () => {
    const input = {
      session_id: 'test',
      cwd: '/project',
      cost: {
        total_cost_usd: 0.42,
        total_duration_ms: 30000,
        total_api_duration_ms: 25000,
        total_lines_added: 100,
        total_lines_removed: 50,
      },
    }
    const result = parseStatuslineInput(input)

    expect(result?.cost.total_cost_usd).toBe(0.42)
    expect(result?.cost.total_duration_ms).toBe(30000)
    expect(result?.cost.total_api_duration_ms).toBe(25000)
    expect(result?.cost.total_lines_added).toBe(100)
    expect(result?.cost.total_lines_removed).toBe(50)
  })

  test('extracts context window metrics', () => {
    const input = {
      session_id: 'test',
      cwd: '/project',
      context_window: {
        total_input_tokens: 50000,
        total_output_tokens: 10000,
        context_window_size: 200000,
        current_usage: {
          input_tokens: 25000,
          output_tokens: 5000,
          cache_creation_input_tokens: 10000,
          cache_read_input_tokens: 15000,
        },
      },
    }
    const result = parseStatuslineInput(input)

    expect(result?.context_window.total_input_tokens).toBe(50000)
    expect(result?.context_window.total_output_tokens).toBe(10000)
    expect(result?.context_window.context_window_size).toBe(200000)
    expect(result?.context_window.current_usage?.input_tokens).toBe(25000)
    expect(result?.context_window.current_usage?.output_tokens).toBe(5000)
    expect(result?.context_window.current_usage?.cache_creation_input_tokens).toBe(10000)
    expect(result?.context_window.current_usage?.cache_read_input_tokens).toBe(15000)
  })

  test('preserves null current_usage (session start case)', () => {
    const input = {
      session_id: 'test',
      cwd: '/project',
      context_window: {
        total_input_tokens: 0,
        total_output_tokens: 0,
        context_window_size: 200000,
        current_usage: null,
      },
    }
    const result = parseStatuslineInput(input)

    expect(result?.context_window.current_usage).toBeNull()
  })

  test('falls back workspace fields to cwd', () => {
    const input = {
      session_id: 'test',
      cwd: '/project',
      workspace: {}, // Empty workspace
    }
    const result = parseStatuslineInput(input)

    expect(result?.workspace.current_dir).toBe('/project')
    expect(result?.workspace.project_dir).toBe('/project')
  })

  test('defaults context_window_size to 200000', () => {
    const input = {
      session_id: 'test',
      cwd: '/project',
      context_window: {
        // No context_window_size provided
      },
    }
    const result = parseStatuslineInput(input)

    expect(result?.context_window.context_window_size).toBe(200000)
  })

  test('handles non-number cost values with defaults', () => {
    const input = {
      session_id: 'test',
      cwd: '/project',
      cost: {
        total_cost_usd: 'not a number',
        total_duration_ms: null,
      },
    }
    const result = parseStatuslineInput(input)

    expect(result?.cost.total_cost_usd).toBe(0)
    expect(result?.cost.total_duration_ms).toBe(0)
  })

  test('extracts prompt_id and session_name', () => {
    const input = {
      session_id: 'test',
      cwd: '/project',
      prompt_id: 'prompt-abc',
      session_name: 'my session',
    }
    const result = parseStatuslineInput(input)

    expect(result?.prompt_id).toBe('prompt-abc')
    expect(result?.session_name).toBe('my session')
  })

  test('leaves prompt_id and session_name undefined when absent', () => {
    const result = parseStatuslineInput({ session_id: 'test', cwd: '/project' })

    expect(result?.prompt_id).toBeUndefined()
    expect(result?.session_name).toBeUndefined()
  })

  test('extracts workspace added_dirs and repo', () => {
    const input = {
      session_id: 'test',
      cwd: '/project',
      workspace: {
        current_dir: '/project',
        project_dir: '/project',
        added_dirs: ['/project/other'],
        repo: { host: 'github.com', owner: 'scotthamilton77', name: 'claude-code-sidekick' },
      },
    }
    const result = parseStatuslineInput(input)

    expect(result?.workspace.added_dirs).toEqual(['/project/other'])
    expect(result?.workspace.repo).toEqual({
      host: 'github.com',
      owner: 'scotthamilton77',
      name: 'claude-code-sidekick',
    })
  })

  test('omits workspace added_dirs and repo when absent', () => {
    const result = parseStatuslineInput({ session_id: 'test', cwd: '/project' })

    expect(result?.workspace.added_dirs).toBeUndefined()
    expect(result?.workspace.repo).toBeUndefined()
  })

  test('omits malformed workspace added_dirs and repo instead of throwing', () => {
    const input = {
      session_id: 'test',
      cwd: '/project',
      workspace: {
        added_dirs: 'not-an-array',
        repo: { host: 'github.com', owner: 42 },
      },
    }

    expect(() => parseStatuslineInput(input)).not.toThrow()
    const result = parseStatuslineInput(input)
    expect(result?.workspace.added_dirs).toBeUndefined()
    expect(result?.workspace.repo).toBeUndefined()
  })

  test('extracts context window used_percentage and remaining_percentage', () => {
    const input = {
      session_id: 'test',
      cwd: '/project',
      context_window: {
        total_input_tokens: 1000,
        used_percentage: 8,
        remaining_percentage: 92,
      },
    }
    const result = parseStatuslineInput(input)

    expect(result?.context_window.used_percentage).toBe(8)
    expect(result?.context_window.remaining_percentage).toBe(92)
  })

  test('omits context window percentages when absent', () => {
    const result = parseStatuslineInput({ session_id: 'test', cwd: '/project' })

    expect(result?.context_window.used_percentage).toBeUndefined()
    expect(result?.context_window.remaining_percentage).toBeUndefined()
  })

  test('extracts exceeds_200k_tokens and fast_mode', () => {
    const input = {
      session_id: 'test',
      cwd: '/project',
      exceeds_200k_tokens: true,
      fast_mode: true,
    }
    const result = parseStatuslineInput(input)

    expect(result?.exceeds_200k_tokens).toBe(true)
    expect(result?.fast_mode).toBe(true)
  })

  test('omits exceeds_200k_tokens and fast_mode when absent', () => {
    const result = parseStatuslineInput({ session_id: 'test', cwd: '/project' })

    expect(result?.exceeds_200k_tokens).toBeUndefined()
    expect(result?.fast_mode).toBeUndefined()
  })

  test('ignores non-boolean exceeds_200k_tokens and fast_mode', () => {
    const input = {
      session_id: 'test',
      cwd: '/project',
      exceeds_200k_tokens: 'yes',
      fast_mode: 1,
    }
    const result = parseStatuslineInput(input)

    expect(result?.exceeds_200k_tokens).toBeUndefined()
    expect(result?.fast_mode).toBeUndefined()
  })

  test('extracts thinking', () => {
    const input = {
      session_id: 'test',
      cwd: '/project',
      thinking: { enabled: true },
    }
    const result = parseStatuslineInput(input)

    expect(result?.thinking).toEqual({ enabled: true })
  })

  test('omits thinking when absent or malformed', () => {
    expect(parseStatuslineInput({ session_id: 'test', cwd: '/project' })?.thinking).toBeUndefined()
    expect(
      parseStatuslineInput({ session_id: 'test', cwd: '/project', thinking: { enabled: 'yes' } })?.thinking
    ).toBeUndefined()
  })

  test('extracts rate_limits', () => {
    const input = {
      session_id: 'test',
      cwd: '/project',
      rate_limits: {
        five_hour: { used_percentage: 13, resets_at: 1784406600 },
        seven_day: { used_percentage: 66, resets_at: 1784743200 },
      },
    }
    const result = parseStatuslineInput(input)

    expect(result?.rate_limits).toEqual({
      five_hour: { used_percentage: 13, resets_at: 1784406600 },
      seven_day: { used_percentage: 66, resets_at: 1784743200 },
    })
  })

  test('omits rate_limits when absent', () => {
    const result = parseStatuslineInput({ session_id: 'test', cwd: '/project' })

    expect(result?.rate_limits).toBeUndefined()
  })

  test('omits malformed rate_limits windows instead of throwing', () => {
    const input = {
      session_id: 'test',
      cwd: '/project',
      rate_limits: {
        five_hour: { used_percentage: 'not a number', resets_at: 1784406600 },
        seven_day: 'not an object',
      },
    }

    expect(() => parseStatuslineInput(input)).not.toThrow()
    const result = parseStatuslineInput(input)
    expect(result?.rate_limits?.five_hour).toBeUndefined()
    expect(result?.rate_limits?.seven_day).toBeUndefined()
    expect(result?.rate_limits).toEqual({})
  })

  test('round-trips the full captured Claude Code 2.1.214 payload', () => {
    const input = {
      session_id: 'sess-full',
      transcript_path: '/tmp/transcript.jsonl',
      cwd: '/home/user/project',
      prompt_id: '131bc6a8-98e6-46b4-8063-7213c2d80e3a',
      effort: { level: 'medium' },
      session_name: 'sidekick statusline extra fields',
      model: { id: 'claude-opus-4-8', display_name: 'Opus 4.8' },
      workspace: {
        current_dir: '/home/user/project',
        project_dir: '/home/user/project',
        added_dirs: [],
        repo: { host: 'github.com', owner: 'scotthamilton77', name: 'claude-code-sidekick' },
      },
      version: '2.1.214',
      output_style: { name: 'default' },
      cost: {
        total_cost_usd: 2.71,
        total_duration_ms: 7936347,
        total_api_duration_ms: 210708,
        total_lines_added: 16,
        total_lines_removed: 6,
      },
      context_window: {
        total_input_tokens: 83932,
        total_output_tokens: 238,
        context_window_size: 1000000,
        current_usage: {
          input_tokens: 2,
          output_tokens: 238,
          cache_creation_input_tokens: 404,
          cache_read_input_tokens: 83526,
        },
        used_percentage: 8,
        remaining_percentage: 92,
      },
      exceeds_200k_tokens: false,
      fast_mode: false,
      thinking: { enabled: true },
      rate_limits: {
        five_hour: { used_percentage: 13, resets_at: 1784406600 },
        seven_day: { used_percentage: 66, resets_at: 1784743200 },
      },
    }

    const result = parseStatuslineInput(input)

    expect(result?.prompt_id).toBe('131bc6a8-98e6-46b4-8063-7213c2d80e3a')
    expect(result?.session_name).toBe('sidekick statusline extra fields')
    expect(result?.workspace.added_dirs).toEqual([])
    expect(result?.workspace.repo).toEqual({
      host: 'github.com',
      owner: 'scotthamilton77',
      name: 'claude-code-sidekick',
    })
    expect(result?.context_window.used_percentage).toBe(8)
    expect(result?.context_window.remaining_percentage).toBe(92)
    expect(result?.exceeds_200k_tokens).toBe(false)
    expect(result?.fast_mode).toBe(false)
    expect(result?.thinking).toEqual({ enabled: true })
    expect(result?.rate_limits).toEqual({
      five_hour: { used_percentage: 13, resets_at: 1784406600 },
      seven_day: { used_percentage: 66, resets_at: 1784743200 },
    })
  })
})
