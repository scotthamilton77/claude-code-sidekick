import fs from 'fs/promises'
import os from 'os'
import path from 'path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { StateService } from '@sidekick/core'
import { createSessionSummaryState, generatedSnarkyMessageExists } from '@sidekick/feature-session-summary'
import { SnarkyMessageStateSchema, ResumeMessageStateSchema } from '@sidekick/types'
import { stagePersonaTransition } from '../persona-transition.js'

/** What a read sees when nothing was ever written. */
const ABSENT_SNARKY = { message: '', timestamp: '', staged: false }

let tmpDir: string
let stateService: StateService

beforeEach(async () => {
  tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'sidekick-persona-transition-test-'))
  stateService = new StateService(tmpDir)
})

afterEach(async () => {
  await fs.rm(tmpDir, { recursive: true, force: true })
})

describe('stagePersonaTransition', () => {
  const sessionId = 'test-session-123'

  it('should overwrite existing snarky message with placeholder', async () => {
    const snarkyPath = stateService.sessionStatePath(sessionId, 'snarky-message.json')
    await fs.mkdir(path.dirname(snarkyPath), { recursive: true })
    await stateService.write(
      snarkyPath,
      { message: 'Old snarky from Dilbert', timestamp: '2026-01-01T00:00:00.000Z', staged: false },
      SnarkyMessageStateSchema
    )

    await stagePersonaTransition(stateService, sessionId)

    const result = await stateService.read(snarkyPath, SnarkyMessageStateSchema, ABSENT_SNARKY)
    expect(result.data.message).toBe('Persona changed.')
    expect(result.data.timestamp).toBeTruthy()
  })

  it('should delete existing resume message', async () => {
    const resumePath = stateService.sessionStatePath(sessionId, 'resume-message.json')
    await fs.mkdir(path.dirname(resumePath), { recursive: true })
    await stateService.write(
      resumePath,
      {
        last_task_id: null,
        session_title: 'Old session',
        snarky_comment: 'Welcome back',
        timestamp: '2026-01-01T00:00:00.000Z',
        persona_id: 'sidekick',
        persona_display_name: 'Sidekick',
      },
      ResumeMessageStateSchema
    )

    await stagePersonaTransition(stateService, sessionId)

    await expect(fs.access(resumePath)).rejects.toThrow()
  })

  it('should not throw when resume message does not exist', async () => {
    const snarkyPath = stateService.sessionStatePath(sessionId, 'snarky-message.json')
    await fs.mkdir(path.dirname(snarkyPath), { recursive: true })

    await expect(stagePersonaTransition(stateService, sessionId)).resolves.toBeUndefined()

    const result = await stateService.read(snarkyPath, SnarkyMessageStateSchema, ABSENT_SNARKY)
    expect(result.data.message).toBe('Persona changed.')
  })

  it('should not throw when neither file exists', async () => {
    await expect(stagePersonaTransition(stateService, sessionId)).resolves.toBeUndefined()

    const snarkyPath = stateService.sessionStatePath(sessionId, 'snarky-message.json')
    const result = await stateService.read(snarkyPath, SnarkyMessageStateSchema, ABSENT_SNARKY)
    expect(result.data.message).toBe('Persona changed.')
  })

  it('should overwrite corrupt snarky-message.json without throwing', async () => {
    const snarkyPath = stateService.sessionStatePath(sessionId, 'snarky-message.json')
    await fs.mkdir(path.dirname(snarkyPath), { recursive: true })
    await fs.writeFile(snarkyPath, '<<<not json at all>>>', 'utf-8')

    await expect(stagePersonaTransition(stateService, sessionId)).resolves.toBeUndefined()

    const result = await stateService.read(snarkyPath, SnarkyMessageStateSchema, ABSENT_SNARKY)
    expect(result.data.message).toBe('Persona changed.')
    expect(result.data.timestamp).toBeTruthy()
  })

  it('should delete corrupt resume-message.json without throwing', async () => {
    const resumePath = stateService.sessionStatePath(sessionId, 'resume-message.json')
    await fs.mkdir(path.dirname(resumePath), { recursive: true })
    await fs.writeFile(resumePath, '<<<not json at all>>>', 'utf-8')

    await expect(stagePersonaTransition(stateService, sessionId)).resolves.toBeUndefined()

    await expect(fs.access(resumePath)).rejects.toThrow()
  })

  it('should have placeholder on disk before returning (ordering guarantee)', async () => {
    const snarkyPath = stateService.sessionStatePath(sessionId, 'snarky-message.json')
    await fs.mkdir(path.dirname(snarkyPath), { recursive: true })

    const beforeIso = new Date().toISOString()
    await stagePersonaTransition(stateService, sessionId)

    // Read raw file immediately — placeholder must already be on disk
    const raw = await fs.readFile(snarkyPath, 'utf-8')
    const parsed = JSON.parse(raw) as { message: string; timestamp: string }

    expect(parsed.message).toBe('Persona changed.')
    expect(parsed.timestamp >= beforeIso).toBe(true)
  })

  it('marks the placeholder staged IN THE FILE, not just in memory', async () => {
    // The recovery arm in feature-session-summary reads this artifact from disk
    // on a later analysis cycle, possibly in a different daemon process: a
    // persona change is one-shot and never retried, so a marker that lived only
    // in memory would evaporate on restart and strand the session on the
    // placeholder. Asserted on the RAW JSON so a schema default applied at read
    // time cannot manufacture the answer.
    await stagePersonaTransition(stateService, sessionId)

    const snarkyPath = stateService.sessionStatePath(sessionId, 'snarky-message.json')
    const raw = await fs.readFile(snarkyPath, 'utf-8')
    const parsed = JSON.parse(raw) as { message: string; staged: boolean }

    expect(parsed.staged).toBe(true)
    // ...and it is still the message a non-gated user sees mid-transition.
    expect(parsed.message).toBe('Persona changed.')
  })
})

// ============================================================================
// The seam between the two halves
// ============================================================================

/**
 * The daemon writes the placeholder; feature-session-summary decides whether to
 * regenerate. Pinning each half against its own fixture leaves the seam between
 * them untested — both files could stay internally consistent while production
 * stopped agreeing. These drive the real staging write, the real artifact, and
 * the real predicate.
 *
 * They are also the only exercise of that predicate against a file-backed
 * `StateService`; the recovery tests over in feature-session-summary all run on
 * the in-memory `MockStateService`.
 */
describe('the artifact stagePersonaTransition leaves behind', () => {
  const sessionId = 'test-session-seam'

  it('reads back through the recovery predicate as NO generated message', async () => {
    const summaryState = createSessionSummaryState(stateService)

    await stagePersonaTransition(stateService, sessionId)

    expect(await generatedSnarkyMessageExists(summaryState, sessionId)).toBe(false)
  })

  it('reads back as a generated message once one replaces the placeholder', async () => {
    // Without this the assertion above would also hold for a predicate that
    // always answered false — which would make recovery a per-cycle LLM charge
    // rather than a one-shot self-heal.
    const summaryState = createSessionSummaryState(stateService)
    await stagePersonaTransition(stateService, sessionId)

    await summaryState.snarkyMessage.write(sessionId, {
      message: 'Snark from the incoming persona',
      timestamp: new Date().toISOString(),
      staged: false,
    })

    expect(await generatedSnarkyMessageExists(summaryState, sessionId)).toBe(true)
  })
})

describe('snarky-message.json artifacts predating the staged flag', () => {
  const sessionId = 'test-session-legacy'

  it('reads back as a real message rather than throwing', async () => {
    // Artifacts written before `staged` existed have no such key. They must
    // parse, and they must read back as generated content — the flag defaults
    // to false — or upgrading would silently re-generate everyone's snark.
    const snarkyPath = stateService.sessionStatePath(sessionId, 'snarky-message.json')
    await fs.mkdir(path.dirname(snarkyPath), { recursive: true })
    await fs.writeFile(
      snarkyPath,
      JSON.stringify({ message: 'Legacy snark', timestamp: '2026-01-01T00:00:00.000Z' }),
      'utf-8'
    )

    const result = await stateService.read(snarkyPath, SnarkyMessageStateSchema, ABSENT_SNARKY)

    expect(result.source).toBe('fresh')
    expect(result.data.message).toBe('Legacy snark')
    expect(result.data.staged).toBe(false)
  })
})
