/**
 * Runtime validation tests for hook input Zod schemas.
 *
 * Exercises safeParse with valid and invalid payloads for every hook input type.
 *
 * @see packages/types/src/hook-input.ts
 */

import { describe, expect, it } from 'vitest'
import {
  HookInputBaseSchema,
  UserPromptSubmitInputSchema,
  PreToolUseInputSchema,
  PostToolUseInputSchema,
  StopInputSchema,
  SessionStartInputSchema,
  SessionEndInputSchema,
  PreCompactInputSchema,
  PostCompactInputSchema,
  NotificationInputSchema,
  SubagentStartInputSchema,
  SubagentStopInputSchema,
  StatuslineInputSchema,
  StatuslineModelSchema,
  StatuslineContextWindowSchema,
  StatuslineCostSchema,
  StatuslineWorkspaceSchema,
  StatuslineRepoSchema,
  StatuslineThinkingSchema,
  StatuslineRateLimitWindowSchema,
  StatuslineRateLimitsSchema,
  HookInputSchema,
} from '../hook-input.js'
import type { PostCompactInput } from '../hook-input.js'

// ============================================================================
// Shared Fixtures
// ============================================================================

const basePayload = {
  session_id: 'sess-abc-123',
  transcript_path: '/tmp/transcript.jsonl',
  hook_event_name: 'SessionStart',
}

// ============================================================================
// HookInputBaseSchema
// ============================================================================

describe('HookInputBaseSchema', () => {
  it('accepts valid base payload', () => {
    const result = HookInputBaseSchema.safeParse(basePayload)
    expect(result.success).toBe(true)
    if (result.success) {
      expect(result.data.session_id).toBe('sess-abc-123')
    }
  })

  it('accepts optional cwd and permission_mode', () => {
    const result = HookInputBaseSchema.safeParse({
      ...basePayload,
      cwd: '/home/user/project',
      permission_mode: 'default',
    })
    expect(result.success).toBe(true)
    if (result.success) {
      expect(result.data.cwd).toBe('/home/user/project')
      expect(result.data.permission_mode).toBe('default')
    }
  })

  it('rejects missing session_id', () => {
    const result = HookInputBaseSchema.safeParse({
      transcript_path: '/tmp/transcript.jsonl',
      hook_event_name: 'SessionStart',
    })
    expect(result.success).toBe(false)
  })

  it('rejects missing transcript_path', () => {
    const result = HookInputBaseSchema.safeParse({
      session_id: 'sess-123',
      hook_event_name: 'SessionStart',
    })
    expect(result.success).toBe(false)
  })

  it('rejects missing hook_event_name', () => {
    const result = HookInputBaseSchema.safeParse({
      session_id: 'sess-123',
      transcript_path: '/tmp/transcript.jsonl',
    })
    expect(result.success).toBe(false)
  })
})

// ============================================================================
// UserPromptSubmitInputSchema
// ============================================================================

describe('UserPromptSubmitInputSchema', () => {
  it('accepts valid prompt input', () => {
    const result = UserPromptSubmitInputSchema.safeParse({
      ...basePayload,
      hook_event_name: 'UserPromptSubmit',
      prompt: 'Write unit tests for the Zod schemas',
    })
    expect(result.success).toBe(true)
    if (result.success) {
      expect(result.data.prompt).toBe('Write unit tests for the Zod schemas')
    }
  })

  it('rejects missing prompt field', () => {
    const result = UserPromptSubmitInputSchema.safeParse({
      ...basePayload,
      hook_event_name: 'UserPromptSubmit',
    })
    expect(result.success).toBe(false)
  })

  it('rejects non-string prompt', () => {
    const result = UserPromptSubmitInputSchema.safeParse({
      ...basePayload,
      hook_event_name: 'UserPromptSubmit',
      prompt: 42,
    })
    expect(result.success).toBe(false)
  })
})

// ============================================================================
// PreToolUseInputSchema
// ============================================================================

describe('PreToolUseInputSchema', () => {
  it('accepts valid pre-tool-use input', () => {
    const result = PreToolUseInputSchema.safeParse({
      ...basePayload,
      hook_event_name: 'PreToolUse',
      tool_name: 'Bash',
      tool_input: { command: 'ls -la' },
      tool_use_id: 'tool-use-xyz',
    })
    expect(result.success).toBe(true)
    if (result.success) {
      expect(result.data.tool_name).toBe('Bash')
      expect(result.data.tool_input).toEqual({ command: 'ls -la' })
    }
  })

  it('rejects missing tool_name', () => {
    const result = PreToolUseInputSchema.safeParse({
      ...basePayload,
      hook_event_name: 'PreToolUse',
      tool_input: { command: 'ls' },
      tool_use_id: 'tool-use-xyz',
    })
    expect(result.success).toBe(false)
  })

  it('rejects missing tool_use_id', () => {
    const result = PreToolUseInputSchema.safeParse({
      ...basePayload,
      hook_event_name: 'PreToolUse',
      tool_name: 'Bash',
      tool_input: {},
    })
    expect(result.success).toBe(false)
  })
})

// ============================================================================
// PostToolUseInputSchema
// ============================================================================

describe('PostToolUseInputSchema', () => {
  it('accepts valid post-tool-use input', () => {
    const result = PostToolUseInputSchema.safeParse({
      ...basePayload,
      hook_event_name: 'PostToolUse',
      tool_name: 'Read',
      tool_input: { file_path: '/src/index.ts' },
      tool_response: { content: 'file contents' },
      tool_use_id: 'tool-use-abc',
    })
    expect(result.success).toBe(true)
    if (result.success) {
      expect(result.data.tool_response).toEqual({ content: 'file contents' })
    }
  })

  it('rejects missing tool_response', () => {
    const result = PostToolUseInputSchema.safeParse({
      ...basePayload,
      hook_event_name: 'PostToolUse',
      tool_name: 'Read',
      tool_input: {},
      tool_use_id: 'tool-use-abc',
    })
    expect(result.success).toBe(false)
  })
})

// ============================================================================
// StopInputSchema
// ============================================================================

describe('StopInputSchema', () => {
  it('accepts valid stop input without optional fields', () => {
    const result = StopInputSchema.safeParse({
      ...basePayload,
      hook_event_name: 'Stop',
    })
    expect(result.success).toBe(true)
  })

  it('accepts stop_hook_active field', () => {
    const result = StopInputSchema.safeParse({
      ...basePayload,
      hook_event_name: 'Stop',
      stop_hook_active: true,
    })
    expect(result.success).toBe(true)
    if (result.success) {
      expect(result.data.stop_hook_active).toBe(true)
    }
  })
})

// ============================================================================
// SessionStartInputSchema
// ============================================================================

describe('SessionStartInputSchema', () => {
  it('accepts valid session start', () => {
    const result = SessionStartInputSchema.safeParse({
      ...basePayload,
      hook_event_name: 'SessionStart',
    })
    expect(result.success).toBe(true)
  })

  it('accepts optional source field', () => {
    const result = SessionStartInputSchema.safeParse({
      ...basePayload,
      hook_event_name: 'SessionStart',
      source: 'startup',
    })
    expect(result.success).toBe(true)
    if (result.success) {
      expect(result.data.source).toBe('startup')
    }
  })
})

// ============================================================================
// SessionEndInputSchema
// ============================================================================

describe('SessionEndInputSchema', () => {
  it('accepts valid session end', () => {
    const result = SessionEndInputSchema.safeParse({
      ...basePayload,
      hook_event_name: 'SessionEnd',
      reason: 'exit',
    })
    expect(result.success).toBe(true)
    if (result.success) {
      expect(result.data.reason).toBe('exit')
    }
  })

  it('accepts without optional reason', () => {
    const result = SessionEndInputSchema.safeParse({
      ...basePayload,
      hook_event_name: 'SessionEnd',
    })
    expect(result.success).toBe(true)
  })
})

// ============================================================================
// PreCompactInputSchema
// ============================================================================

describe('PreCompactInputSchema', () => {
  it('accepts valid pre-compact input', () => {
    const result = PreCompactInputSchema.safeParse({
      ...basePayload,
      hook_event_name: 'PreCompact',
      trigger: 'auto',
      custom_instructions: '',
    })
    expect(result.success).toBe(true)
  })

  it('accepts without optional fields', () => {
    const result = PreCompactInputSchema.safeParse({
      ...basePayload,
      hook_event_name: 'PreCompact',
    })
    expect(result.success).toBe(true)
  })
})

// ============================================================================
// PostCompactInputSchema
// ============================================================================

describe('PostCompactInputSchema', () => {
  it('accepts valid post-compact input with compaction_trigger', () => {
    const result = PostCompactInputSchema.safeParse({
      ...basePayload,
      hook_event_name: 'PostCompact',
      compaction_trigger: 'auto',
    })
    expect(result.success).toBe(true)
    if (result.success) {
      expect(result.data.compaction_trigger).toBe('auto')
    }
  })

  it('accepts manual compaction_trigger', () => {
    const result = PostCompactInputSchema.safeParse({
      ...basePayload,
      hook_event_name: 'PostCompact',
      compaction_trigger: 'manual',
    })
    expect(result.success).toBe(true)
    if (result.success) {
      expect(result.data.compaction_trigger).toBe('manual')
    }
  })

  it('accepts without optional compaction_trigger', () => {
    const result = PostCompactInputSchema.safeParse({
      ...basePayload,
      hook_event_name: 'PostCompact',
    })
    expect(result.success).toBe(true)
  })

  it('rejects invalid compaction_trigger value', () => {
    const result = PostCompactInputSchema.safeParse({
      ...basePayload,
      hook_event_name: 'PostCompact',
      compaction_trigger: 'unknown',
    })
    expect(result.success).toBe(false)
  })
})

describe('HookInputSchema PostCompact union member', () => {
  it('accepts PostCompact hook input with compaction_trigger', () => {
    const raw = {
      hook_event_name: 'PostCompact',
      session_id: 'sess-123',
      transcript_path: '/tmp/t.jsonl',
      compaction_trigger: 'auto',
    }
    const result = HookInputSchema.safeParse(raw)
    expect(result.success).toBe(true)
  })

  it('accepts PostCompact hook input without compaction_trigger', () => {
    const raw = {
      hook_event_name: 'PostCompact',
      session_id: 'sess-123',
      transcript_path: '/tmp/t.jsonl',
    }
    const result = HookInputSchema.safeParse(raw)
    expect(result.success).toBe(true)
  })
})

// ============================================================================
// NotificationInputSchema
// ============================================================================

describe('NotificationInputSchema', () => {
  it('accepts valid notification input', () => {
    const result = NotificationInputSchema.safeParse({
      ...basePayload,
      hook_event_name: 'Notification',
      message: 'Permission requested for file write',
      notification_type: 'permission_prompt',
    })
    expect(result.success).toBe(true)
    if (result.success) {
      expect(result.data.notification_type).toBe('permission_prompt')
    }
  })

  it('rejects missing message', () => {
    const result = NotificationInputSchema.safeParse({
      ...basePayload,
      hook_event_name: 'Notification',
      notification_type: 'permission_prompt',
    })
    expect(result.success).toBe(false)
  })

  it('rejects missing notification_type', () => {
    const result = NotificationInputSchema.safeParse({
      ...basePayload,
      hook_event_name: 'Notification',
      message: 'Something happened',
    })
    expect(result.success).toBe(false)
  })
})

// ============================================================================
// Statusline Schemas
// ============================================================================

describe('StatuslineModelSchema', () => {
  it('accepts valid model info', () => {
    const result = StatuslineModelSchema.safeParse({
      id: 'claude-opus-4-1',
      display_name: 'Opus',
    })
    expect(result.success).toBe(true)
  })

  it('rejects missing display_name', () => {
    const result = StatuslineModelSchema.safeParse({ id: 'claude-opus-4-1' })
    expect(result.success).toBe(false)
  })
})

describe('StatuslineContextWindowSchema', () => {
  it('accepts valid context window', () => {
    const result = StatuslineContextWindowSchema.safeParse({
      total_input_tokens: 50000,
      total_output_tokens: 10000,
      context_window_size: 200000,
    })
    expect(result.success).toBe(true)
  })

  it('accepts minimal (only required total_input_tokens)', () => {
    const result = StatuslineContextWindowSchema.safeParse({
      total_input_tokens: 50000,
    })
    expect(result.success).toBe(true)
  })

  it('accepts used_percentage and remaining_percentage', () => {
    const result = StatuslineContextWindowSchema.safeParse({
      total_input_tokens: 50000,
      used_percentage: 8,
      remaining_percentage: 92,
    })
    expect(result.success).toBe(true)
    if (result.success) {
      expect(result.data.used_percentage).toBe(8)
      expect(result.data.remaining_percentage).toBe(92)
    }
  })
})

describe('StatuslineCostSchema', () => {
  it('accepts valid cost data', () => {
    const result = StatuslineCostSchema.safeParse({
      total_cost_usd: 0.15,
      total_duration_ms: 30000,
      total_api_duration_ms: 25000,
      total_lines_added: 100,
      total_lines_removed: 50,
    })
    expect(result.success).toBe(true)
  })

  it('accepts minimal cost data', () => {
    const result = StatuslineCostSchema.safeParse({
      total_cost_usd: 0.01,
    })
    expect(result.success).toBe(true)
  })
})

describe('StatuslineWorkspaceSchema', () => {
  it('accepts valid workspace', () => {
    const result = StatuslineWorkspaceSchema.safeParse({
      current_dir: '/home/user/project',
      project_dir: '/home/user/project',
    })
    expect(result.success).toBe(true)
  })

  it('rejects missing project_dir', () => {
    const result = StatuslineWorkspaceSchema.safeParse({
      current_dir: '/home/user/project',
    })
    expect(result.success).toBe(false)
  })

  it('accepts workspace with added_dirs and repo', () => {
    const result = StatuslineWorkspaceSchema.safeParse({
      current_dir: '/home/user/project',
      project_dir: '/home/user/project',
      added_dirs: ['/home/user/other'],
      repo: { host: 'github.com', owner: 'scotthamilton77', name: 'claude-code-sidekick' },
    })
    expect(result.success).toBe(true)
  })
})

describe('StatuslineRepoSchema', () => {
  it('accepts a valid repo', () => {
    const result = StatuslineRepoSchema.safeParse({
      host: 'github.com',
      owner: 'scotthamilton77',
      name: 'claude-code-sidekick',
    })
    expect(result.success).toBe(true)
  })

  it('rejects missing owner', () => {
    const result = StatuslineRepoSchema.safeParse({
      host: 'github.com',
      name: 'claude-code-sidekick',
    })
    expect(result.success).toBe(false)
  })
})

describe('StatuslineThinkingSchema', () => {
  it('accepts a valid thinking flag', () => {
    const result = StatuslineThinkingSchema.safeParse({ enabled: true })
    expect(result.success).toBe(true)
  })

  it('rejects a non-boolean enabled', () => {
    const result = StatuslineThinkingSchema.safeParse({ enabled: 'yes' })
    expect(result.success).toBe(false)
  })
})

describe('StatuslineRateLimitWindowSchema', () => {
  it('accepts a valid rate limit window', () => {
    const result = StatuslineRateLimitWindowSchema.safeParse({
      used_percentage: 13,
      resets_at: 1784406600,
    })
    expect(result.success).toBe(true)
  })

  it('rejects missing resets_at', () => {
    const result = StatuslineRateLimitWindowSchema.safeParse({ used_percentage: 13 })
    expect(result.success).toBe(false)
  })
})

describe('StatuslineRateLimitsSchema', () => {
  it('accepts both windows', () => {
    const result = StatuslineRateLimitsSchema.safeParse({
      five_hour: { used_percentage: 13, resets_at: 1784406600 },
      seven_day: { used_percentage: 66, resets_at: 1784743200 },
    })
    expect(result.success).toBe(true)
  })

  it('accepts an empty object (both windows optional)', () => {
    const result = StatuslineRateLimitsSchema.safeParse({})
    expect(result.success).toBe(true)
  })
})

describe('StatuslineInputSchema', () => {
  it('accepts valid statusline input', () => {
    const result = StatuslineInputSchema.safeParse({
      session_id: 'sess-123',
      model: { id: 'claude-opus-4-1', display_name: 'Opus' },
    })
    expect(result.success).toBe(true)
  })

  it('accepts full statusline input with all optional fields', () => {
    const result = StatuslineInputSchema.safeParse({
      hook_event_name: 'Status',
      session_id: 'sess-123',
      transcript_path: '/tmp/transcript.jsonl',
      cwd: '/home/user/project',
      version: '1.0.0',
      model: { id: 'claude-opus-4-1', display_name: 'Opus' },
      workspace: { current_dir: '/home/user/project', project_dir: '/home/user/project' },
      cost: { total_cost_usd: 0.15 },
      context_window: { total_input_tokens: 50000 },
      output_style: { name: 'concise' },
      prompt_id: 'prompt-abc',
      session_name: 'my session',
      exceeds_200k_tokens: false,
      fast_mode: false,
      thinking: { enabled: true },
      rate_limits: {
        five_hour: { used_percentage: 13, resets_at: 1784406600 },
        seven_day: { used_percentage: 66, resets_at: 1784743200 },
      },
    })
    expect(result.success).toBe(true)
  })

  it('accepts a model effort level', () => {
    const result = StatuslineInputSchema.safeParse({
      session_id: 'sess-123',
      model: { id: 'claude-opus-4-1', display_name: 'Opus' },
      effort: { level: 'high' },
    })
    expect(result.success).toBe(true)
    if (result.success) {
      expect(result.data.effort).toEqual({ level: 'high' })
    }
  })

  it('accepts prompt_id and session_name', () => {
    const result = StatuslineInputSchema.safeParse({
      session_id: 'sess-123',
      model: { id: 'claude-opus-4-1', display_name: 'Opus' },
      prompt_id: 'prompt-abc',
      session_name: 'my session',
    })
    expect(result.success).toBe(true)
    if (result.success) {
      expect(result.data.prompt_id).toBe('prompt-abc')
      expect(result.data.session_name).toBe('my session')
    }
  })

  it('omits prompt_id and session_name when absent', () => {
    const result = StatuslineInputSchema.safeParse({
      session_id: 'sess-123',
      model: { id: 'claude-opus-4-1', display_name: 'Opus' },
    })
    expect(result.success).toBe(true)
    if (result.success) {
      expect(result.data.prompt_id).toBeUndefined()
      expect(result.data.session_name).toBeUndefined()
    }
  })

  it('accepts exceeds_200k_tokens and fast_mode booleans', () => {
    const result = StatuslineInputSchema.safeParse({
      session_id: 'sess-123',
      model: { id: 'claude-opus-4-1', display_name: 'Opus' },
      exceeds_200k_tokens: true,
      fast_mode: true,
    })
    expect(result.success).toBe(true)
    if (result.success) {
      expect(result.data.exceeds_200k_tokens).toBe(true)
      expect(result.data.fast_mode).toBe(true)
    }
  })

  it('accepts thinking and rate_limits', () => {
    const result = StatuslineInputSchema.safeParse({
      session_id: 'sess-123',
      model: { id: 'claude-opus-4-1', display_name: 'Opus' },
      thinking: { enabled: true },
      rate_limits: {
        five_hour: { used_percentage: 13, resets_at: 1784406600 },
      },
    })
    expect(result.success).toBe(true)
    if (result.success) {
      expect(result.data.thinking).toEqual({ enabled: true })
      expect(result.data.rate_limits?.five_hour).toEqual({ used_percentage: 13, resets_at: 1784406600 })
    }
  })

  it('rejects missing model', () => {
    const result = StatuslineInputSchema.safeParse({
      session_id: 'sess-123',
    })
    expect(result.success).toBe(false)
  })

  it('rejects wrong hook_event_name literal', () => {
    const result = StatuslineInputSchema.safeParse({
      hook_event_name: 'NotStatus',
      session_id: 'sess-123',
      model: { id: 'claude-opus-4-1', display_name: 'Opus' },
    })
    expect(result.success).toBe(false)
  })
})

// ============================================================================
// HookInputBaseSchema — agent_id / agent_type (Phase 1 tracer bullet)
// ============================================================================

describe('HookInputBaseSchema — agent identity fields', () => {
  it('accepts payload with agent_id and agent_type', () => {
    const result = HookInputBaseSchema.safeParse({
      ...basePayload,
      agent_id: 'agent-abc-123',
      agent_type: 'Bash',
    })
    expect(result.success).toBe(true)
    if (result.success) {
      expect(result.data.agent_id).toBe('agent-abc-123')
      expect(result.data.agent_type).toBe('Bash')
    }
  })

  it('accepts payload without agent_id and agent_type (both optional on base)', () => {
    const result = HookInputBaseSchema.safeParse(basePayload)
    expect(result.success).toBe(true)
    if (result.success) {
      expect(result.data.agent_id).toBeUndefined()
      expect(result.data.agent_type).toBeUndefined()
    }
  })
})

describe('PreToolUseInputSchema — agent identity passthrough', () => {
  it('accepts PreToolUse payload with agent_id and agent_type', () => {
    const result = PreToolUseInputSchema.safeParse({
      ...basePayload,
      hook_event_name: 'PreToolUse',
      tool_name: 'Bash',
      tool_input: { command: 'ls' },
      tool_use_id: 'tu-1',
      agent_id: 'agent-xyz',
      agent_type: 'Explore',
    })
    expect(result.success).toBe(true)
    if (result.success) {
      expect(result.data.agent_id).toBe('agent-xyz')
      expect(result.data.agent_type).toBe('Explore')
    }
  })
})

// ============================================================================
// SubagentStartInputSchema
// ============================================================================

describe('SubagentStartInputSchema', () => {
  it('accepts minimal required payload', () => {
    const result = SubagentStartInputSchema.safeParse({
      ...basePayload,
      hook_event_name: 'SubagentStart',
      agent_id: 'agent-001',
      agent_type: 'Bash',
    })
    expect(result.success).toBe(true)
    if (result.success) {
      expect(result.data.agent_id).toBe('agent-001')
      expect(result.data.agent_type).toBe('Bash')
    }
  })

  it('rejects missing agent_id', () => {
    const result = SubagentStartInputSchema.safeParse({
      ...basePayload,
      hook_event_name: 'SubagentStart',
      agent_type: 'Bash',
    })
    expect(result.success).toBe(false)
  })

  it('rejects missing agent_type', () => {
    const result = SubagentStartInputSchema.safeParse({
      ...basePayload,
      hook_event_name: 'SubagentStart',
      agent_id: 'agent-001',
    })
    expect(result.success).toBe(false)
  })
})

// ============================================================================
// SubagentStopInputSchema
// ============================================================================

describe('SubagentStopInputSchema', () => {
  it('accepts full payload with all required fields', () => {
    const result = SubagentStopInputSchema.safeParse({
      ...basePayload,
      hook_event_name: 'SubagentStop',
      permission_mode: 'default',
      agent_id: 'agent-001',
      agent_type: 'Bash',
      agent_transcript_path: '/tmp/agent-transcript.jsonl',
      last_assistant_message: 'Task complete.',
    })
    expect(result.success).toBe(true)
    if (result.success) {
      expect(result.data.agent_id).toBe('agent-001')
      expect(result.data.agent_type).toBe('Bash')
      expect(result.data.agent_transcript_path).toBe('/tmp/agent-transcript.jsonl')
      expect(result.data.last_assistant_message).toBe('Task complete.')
    }
  })

  it('accepts stop_hook_active: true', () => {
    const result = SubagentStopInputSchema.safeParse({
      ...basePayload,
      hook_event_name: 'SubagentStop',
      permission_mode: 'default',
      agent_id: 'agent-001',
      agent_type: 'Bash',
      agent_transcript_path: '/tmp/agent-transcript.jsonl',
      last_assistant_message: 'Task complete.',
      stop_hook_active: true,
    })
    expect(result.success).toBe(true)
    if (result.success) {
      expect(result.data.stop_hook_active).toBe(true)
    }
  })

  it('accepts without stop_hook_active (optional field)', () => {
    const result = SubagentStopInputSchema.safeParse({
      ...basePayload,
      hook_event_name: 'SubagentStop',
      permission_mode: 'default',
      agent_id: 'agent-001',
      agent_type: 'Bash',
      agent_transcript_path: '/tmp/agent-transcript.jsonl',
      last_assistant_message: 'Task complete.',
    })
    expect(result.success).toBe(true)
    if (result.success) {
      expect(result.data.stop_hook_active).toBeUndefined()
    }
  })

  it('rejects missing agent_transcript_path', () => {
    const result = SubagentStopInputSchema.safeParse({
      ...basePayload,
      hook_event_name: 'SubagentStop',
      permission_mode: 'default',
      agent_id: 'agent-001',
      agent_type: 'Bash',
      last_assistant_message: 'Task complete.',
    })
    expect(result.success).toBe(false)
  })

  it('rejects missing last_assistant_message', () => {
    const result = SubagentStopInputSchema.safeParse({
      ...basePayload,
      hook_event_name: 'SubagentStop',
      permission_mode: 'default',
      agent_id: 'agent-001',
      agent_type: 'Bash',
      agent_transcript_path: '/tmp/agent-transcript.jsonl',
    })
    expect(result.success).toBe(false)
  })
})

// ============================================================================
// HookInputSchema (union)
// ============================================================================

describe('HookInputSchema', () => {
  it('accepts a UserPromptSubmit payload', () => {
    const result = HookInputSchema.safeParse({
      ...basePayload,
      hook_event_name: 'UserPromptSubmit',
      prompt: 'Hello',
    })
    expect(result.success).toBe(true)
  })

  it('accepts a PreToolUse payload', () => {
    const result = HookInputSchema.safeParse({
      ...basePayload,
      hook_event_name: 'PreToolUse',
      tool_name: 'Bash',
      tool_input: { command: 'echo hi' },
      tool_use_id: 'tu-1',
    })
    expect(result.success).toBe(true)
  })

  it('accepts an unknown hook event via the fallback arm', () => {
    const result = HookInputSchema.safeParse({
      ...basePayload,
      hook_event_name: 'UnknownHookEvent',
    })
    expect(result.success).toBe(true)
  })

  it('rejects completely invalid data', () => {
    const result = HookInputSchema.safeParse({ random: 'stuff' })
    expect(result.success).toBe(false)
  })
})
