import { describe, expect, it } from 'vitest'

import { ReminderIds } from '../../../types.js'
import { suppressReminderForSessionType } from '../session-type-gate.js'

describe('suppressReminderForSessionType', () => {
  it('suppresses persona reminder for non-interactive when flag is off (default)', () => {
    expect(suppressReminderForSessionType(ReminderIds.REMEMBER_YOUR_PERSONA, 'non-interactive', {})).toBe(true)
  })

  it('keeps persona reminder for non-interactive when flag is on', () => {
    expect(
      suppressReminderForSessionType(ReminderIds.REMEMBER_YOUR_PERSONA, 'non-interactive', {
        injectPersonaIntoNonInteractiveSessions: true,
      })
    ).toBe(false)
  })

  it('keeps persona reminder for interactive sessions regardless of flags', () => {
    expect(suppressReminderForSessionType(ReminderIds.REMEMBER_YOUR_PERSONA, 'interactive', {})).toBe(false)
  })

  it('suppresses persona-changed reminder for non-interactive when persona flag is off', () => {
    expect(suppressReminderForSessionType(ReminderIds.PERSONA_CHANGED, 'non-interactive', {})).toBe(true)
  })

  it('suppresses caveman reminder for non-interactive when flag is off (default)', () => {
    expect(suppressReminderForSessionType(ReminderIds.CAVEMAN_MODE, 'non-interactive', {})).toBe(true)
  })

  it('keeps caveman reminder for non-interactive when flag is on', () => {
    expect(
      suppressReminderForSessionType(ReminderIds.CAVEMAN_MODE, 'non-interactive', {
        injectCavemanIntoNonInteractiveSessions: true,
      })
    ).toBe(false)
  })

  it('never suppresses behavioral reminders (pause-and-reflect)', () => {
    expect(suppressReminderForSessionType(ReminderIds.PAUSE_AND_REFLECT, 'non-interactive', {})).toBe(false)
  })

  it('keeps all reminders when sessionType is undefined (defensive)', () => {
    expect(suppressReminderForSessionType(ReminderIds.REMEMBER_YOUR_PERSONA, undefined, {})).toBe(false)
  })
})
