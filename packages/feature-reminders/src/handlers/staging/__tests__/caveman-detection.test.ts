/**
 * Structured caveman detection tests.
 *
 * The daemon transcript-event path delivers the RAW JSONL entry (not the
 * normalized CanonicalTranscriptEntry), so a Skill tool_use surfaces with
 * `name`/`input` at the TOP LEVEL of the entry, and a `/caveman` command
 * surfaces as a `UserPrompt` event whose `payload.content` carries
 * `<command-name>/caveman</command-name>` — both confirmed by the Task 8 spike
 * against real transcript samples. These tests pin those shapes and the
 * detection → state-write → re-stage behavior.
 *
 * @see docs/plans/2026-06-13-caveman-mode.md (Phase 2, Task 9)
 */
import { describe, it, expect, beforeEach, vi } from 'vitest'
import {
  createMockDaemonContext,
  createDefaultMetrics,
  MockStagingService,
  MockLogger,
  MockHandlerRegistry,
  MockAssetResolver,
  MockStateService,
} from '@sidekick/testing-fixtures'
import type { DaemonContext, CavemanModeState, HandlerContext, TranscriptEvent } from '@sidekick/types'
import { CavemanModeStateSchema } from '@sidekick/types'
import {
  classifyCavemanSkillToolUse,
  classifyCavemanCommand,
  applyDetectedCaveman,
  registerCavemanDetection,
} from '../caveman-detection'

// Mirror the @sidekick/core mock used by the sibling staging suite: preserve all
// real exports (incl. SessionStateAccessor, sessionState) and stub the persona
// loader so persona resolution is deterministic.
vi.mock('@sidekick/core', async (importOriginal) => {
  const mod = await importOriginal<typeof import('@sidekick/core')>()
  return {
    ...mod,
    createPersonaLoader: vi.fn().mockReturnValue({ discover: () => new Map() }),
    getDefaultPersonasDir: vi.fn().mockReturnValue('/mock/personas'),
  }
})

const sessionId = 'test-session'
const PROJECT_DIR = '/tmp/claude/test-caveman-detection'

const reminderAssets = {
  'reminders/remember-your-persona.yaml': `id: remember-your-persona
blocking: false
priority: 5
persistent: false
additionalContext: "Persona: {{persona_name}}"
`,
  'reminders/caveman-mode.yaml': `id: caveman-mode
blocking: false
priority: 5
persistent: false
additionalContext: |
  {{caveman_directive}}
`,
}

function cavemanPath(stateService: MockStateService): string {
  return stateService.sessionStatePath(sessionId, 'caveman-mode.json')
}

function seedCavemanState(stateService: MockStateService, state: CavemanModeState): void {
  stateService.setStored(cavemanPath(stateService), state)
}

async function readCaveman(stateService: MockStateService): Promise<CavemanModeState | null> {
  return (await stateService.read(cavemanPath(stateService), CavemanModeStateSchema, null)).data
}

function cavemanStaged(staging: MockStagingService, hook: 'UserPromptSubmit' | 'SessionStart'): boolean {
  return staging.getRemindersForHook(hook).some((r) => r.name === 'caveman-mode')
}

describe('classifyCavemanSkillToolUse (raw tool_use entry, top-level name/input)', () => {
  it('detects a caveman Skill invocation and parses the positional level arg', () => {
    const entry = { type: 'tool_use', name: 'Skill', input: { skill: 'caveman', args: 'ultra' } }
    expect(classifyCavemanSkillToolUse(entry)).toEqual({ level: 'ultra', source: 'detected-tooluse' })
  })

  it('defaults to full when a caveman Skill invocation carries no args', () => {
    const entry = { type: 'tool_use', name: 'Skill', input: { skill: 'caveman' } }
    expect(classifyCavemanSkillToolUse(entry)).toEqual({ level: 'full', source: 'detected-tooluse' })
  })

  it('parses the off level from args', () => {
    const entry = { type: 'tool_use', name: 'Skill', input: { skill: 'caveman', args: 'off' } }
    expect(classifyCavemanSkillToolUse(entry)).toEqual({ level: 'off', source: 'detected-tooluse' })
  })

  it('ignores a Skill invocation for a different skill', () => {
    const entry = { type: 'tool_use', name: 'Skill', input: { skill: 'test-driven-development', args: 'x' } }
    expect(classifyCavemanSkillToolUse(entry)).toBeNull()
  })

  it('ignores a non-Skill tool_use', () => {
    const entry = { type: 'tool_use', name: 'Read', input: { file_path: '/x' } }
    expect(classifyCavemanSkillToolUse(entry)).toBeNull()
  })

  it('ignores an entry that is not a tool_use', () => {
    expect(classifyCavemanSkillToolUse({ type: 'text', name: 'Skill', input: { skill: 'caveman' } })).toBeNull()
  })

  it('ignores a malformed entry with no input', () => {
    expect(classifyCavemanSkillToolUse({ type: 'tool_use', name: 'Skill' })).toBeNull()
    expect(classifyCavemanSkillToolUse(null)).toBeNull()
    expect(classifyCavemanSkillToolUse(undefined)).toBeNull()
  })
})

describe('classifyCavemanCommand (raw /caveman command text)', () => {
  it('detects /caveman with the level in a separate command-args element', () => {
    const text = '<command-name>/caveman</command-name>\n<command-args>lite</command-args>'
    expect(classifyCavemanCommand(text)).toEqual({ level: 'lite', source: 'detected-command' })
  })

  it('defaults to full when /caveman has no command-args element', () => {
    // Real observed shape: `/caveman` invoked with no args element at all.
    const text = '<command-message>caveman</command-message>\n<command-name>/caveman</command-name>'
    expect(classifyCavemanCommand(text)).toEqual({ level: 'full', source: 'detected-command' })
  })

  it('parses the level regardless of element ordering', () => {
    const text = '<command-args>ultra</command-args>\n<command-name>/caveman</command-name>'
    expect(classifyCavemanCommand(text)).toEqual({ level: 'ultra', source: 'detected-command' })
  })

  it('parses the off level from command-args', () => {
    const text = '<command-name>/caveman</command-name><command-args>off</command-args>'
    expect(classifyCavemanCommand(text)).toEqual({ level: 'off', source: 'detected-command' })
  })

  it('is case-insensitive on the command-name tag', () => {
    const text = '<COMMAND-NAME>/caveman</COMMAND-NAME><command-args>ultra</command-args>'
    expect(classifyCavemanCommand(text)).toEqual({ level: 'ultra', source: 'detected-command' })
  })

  it('ignores a different slash command', () => {
    expect(classifyCavemanCommand('<command-name>/model</command-name><command-args>sonnet</command-args>')).toBeNull()
  })

  it('ignores prose that merely mentions caveman (no command-name element)', () => {
    expect(classifyCavemanCommand('please make caveman ultra')).toBeNull()
    expect(classifyCavemanCommand('')).toBeNull()
    expect(classifyCavemanCommand(undefined)).toBeNull()
  })
})

describe('caveman detection side effects', () => {
  let ctx: DaemonContext
  let staging: MockStagingService
  let stateService: MockStateService

  beforeEach(() => {
    vi.clearAllMocks()
    staging = new MockStagingService()
    stateService = new MockStateService(PROJECT_DIR)
    ctx = createMockDaemonContext({
      staging,
      logger: new MockLogger(),
      handlers: new MockHandlerRegistry(),
      assets: (() => {
        const a = new MockAssetResolver()
        a.registerAll(reminderAssets)
        return a
      })(),
      stateService,
      paths: {
        projectDir: PROJECT_DIR,
        userConfigDir: '/mock/user',
        projectConfigDir: '/mock/project-config',
      },
    })
  })

  describe('applyDetectedCaveman', () => {
    it('writes the detected level and stages the caveman reminder', async () => {
      await applyDetectedCaveman(ctx, sessionId, { level: 'full', source: 'detected-tooluse' })

      expect(await readCaveman(stateService)).toMatchObject({ level: 'full', source: 'detected-tooluse' })
      // Mid-session detection: UserPromptSubmit is the only delivery channel —
      // SessionStart has already fired and will not fire again for this turn.
      expect(cavemanStaged(staging, 'UserPromptSubmit')).toBe(true)
      expect(cavemanStaged(staging, 'SessionStart')).toBe(false)
    })

    it('no-ops when the per-session level already matches (no re-write, no churn)', async () => {
      seedCavemanState(stateService, { level: 'full', source: 'cli', updatedAt: 'SEED-TIMESTAMP' })

      await applyDetectedCaveman(ctx, sessionId, { level: 'full', source: 'detected-tooluse' })

      // Source and timestamp are unchanged → no write occurred.
      expect(await readCaveman(stateService)).toEqual({ level: 'full', source: 'cli', updatedAt: 'SEED-TIMESTAMP' })
      expect(cavemanStaged(staging, 'UserPromptSubmit')).toBe(false)
    })

    it('writes and re-stages when the level changes', async () => {
      seedCavemanState(stateService, { level: 'lite', source: 'cli', updatedAt: 'SEED' })

      await applyDetectedCaveman(ctx, sessionId, { level: 'ultra', source: 'detected-prose' })

      const after = await readCaveman(stateService)
      expect(after).toMatchObject({ level: 'ultra', source: 'detected-prose' })
      expect(after?.updatedAt).not.toBe('SEED')
      expect(cavemanStaged(staging, 'UserPromptSubmit')).toBe(true)
    })
  })

  describe('registerCavemanDetection handler', () => {
    function fire(event: TranscriptEvent): Promise<unknown> {
      registerCavemanDetection(ctx)
      const reg = (ctx.handlers as MockHandlerRegistry).getHandler('reminders:caveman-detect-structured')
      if (!reg) throw new Error('handler not registered')
      return reg.handler(event, ctx as unknown as HandlerContext)
    }

    function toolCallEvent(entry: Record<string, unknown>, opts?: { bulk?: boolean }): TranscriptEvent {
      return {
        kind: 'transcript',
        eventType: 'ToolCall',
        context: { sessionId, timestamp: Date.now() },
        payload: { lineNumber: 1, entry, toolName: typeof entry.name === 'string' ? entry.name : undefined },
        metadata: {
          transcriptPath: '/test/transcript.jsonl',
          metrics: createDefaultMetrics(),
          isBulkProcessing: opts?.bulk,
        },
      }
    }

    function userPromptEvent(content: string): TranscriptEvent {
      return {
        kind: 'transcript',
        eventType: 'UserPrompt',
        context: { sessionId, timestamp: Date.now() },
        payload: { lineNumber: 1, entry: { type: 'user', message: { role: 'user', content } }, content },
        metadata: { transcriptPath: '/test/transcript.jsonl', metrics: createDefaultMetrics() },
      }
    }

    it('flips caveman state when a Skill(caveman) tool_use is observed', async () => {
      await fire(toolCallEvent({ type: 'tool_use', name: 'Skill', input: { skill: 'caveman', args: 'ultra' } }))

      expect(await readCaveman(stateService)).toMatchObject({ level: 'ultra', source: 'detected-tooluse' })
      expect(cavemanStaged(staging, 'UserPromptSubmit')).toBe(true)
    })

    it('flips caveman state when a /caveman command is observed', async () => {
      await fire(userPromptEvent('<command-name>/caveman</command-name><command-args>lite</command-args>'))

      expect(await readCaveman(stateService)).toMatchObject({ level: 'lite', source: 'detected-command' })
    })

    it('ignores unrelated tool calls (no state written)', async () => {
      await fire(toolCallEvent({ type: 'tool_use', name: 'Read', input: { file_path: '/x' } }))

      expect(await readCaveman(stateService)).toBeNull()
      expect(cavemanStaged(staging, 'UserPromptSubmit')).toBe(false)
    })

    it('skips caveman signals during bulk transcript replay (daemon restart)', async () => {
      // Replayed historical entries must not re-write state or re-stage.
      await fire(
        toolCallEvent({ type: 'tool_use', name: 'Skill', input: { skill: 'caveman', args: 'ultra' } }, { bulk: true })
      )

      expect(await readCaveman(stateService)).toBeNull()
      expect(cavemanStaged(staging, 'UserPromptSubmit')).toBe(false)
    })
  })
})
