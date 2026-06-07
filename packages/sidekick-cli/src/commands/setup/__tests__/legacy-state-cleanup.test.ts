import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mkdtemp, mkdir, writeFile, rm, readdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { detectLegacyState, cleanLegacyState, isLegacyDaemonAlive } from '../legacy-state-cleanup.js'

async function seedLegacy(root: string): Promise<string> {
  const sk = join(root, '.sidekick')
  await mkdir(join(sk, 'sessions'), { recursive: true })
  await mkdir(join(sk, 'state'), { recursive: true })
  await mkdir(join(sk, 'logs'), { recursive: true })
  await writeFile(join(sk, 'core.yaml'), 'logging: {}\n') // config — must NOT be removed
  await writeFile(join(sk, 'setup-status.json'), '{}')
  return sk
}

describe('legacy-state-cleanup', () => {
  let root: string
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'sk-legacy-'))
  })
  afterEach(async () => {
    await rm(root, { recursive: true, force: true })
  })

  it('detects leftover legacy state entries (not config)', async () => {
    await seedLegacy(root)
    const found = await detectLegacyState(root)
    expect(found.sort()).toEqual(['logs', 'sessions', 'setup-status.json', 'state'].sort())
  })

  it('cleanLegacyState removes state, preserves config (gate passes: no pid)', async () => {
    const sk = await seedLegacy(root)
    const res = await cleanLegacyState(root)
    expect(res.refused).toBe(false)
    const left = await readdir(sk)
    expect(left).toContain('core.yaml')
    expect(left).not.toContain('sessions')
    expect(left).not.toContain('setup-status.json')
  })

  it('REFUSES removal when a legacy daemon is alive', async () => {
    const sk = await seedLegacy(root)
    await writeFile(join(sk, 'sidekickd.pid'), String(process.pid)) // this process IS alive
    const res = await cleanLegacyState(root)
    expect(res.refused).toBe(true)
    expect(res.reason).toMatch(/daemon/i)
    expect(await readdir(sk)).toContain('sessions') // nothing deleted
  })

  it('proceeds when legacy pid is stale (dead process)', async () => {
    const sk = await seedLegacy(root)
    await writeFile(join(sk, 'sidekickd.pid'), '999999') // not a live pid
    const res = await cleanLegacyState(root)
    expect(res.refused).toBe(false)
    expect(await readdir(sk)).not.toContain('sessions')
  })

  it('is idempotent — second run finds nothing and removes nothing', async () => {
    await seedLegacy(root)
    await cleanLegacyState(root)
    const res2 = await cleanLegacyState(root)
    expect(res2.removed).toEqual([])
    expect(res2.refused).toBe(false)
  })

  it('treats EPERM (pid owned by another user) as ALIVE', async () => {
    const sk = await seedLegacy(root)
    await writeFile(join(sk, 'sidekickd.pid'), '4242') // some other-user pid
    const eperm = Object.assign(new Error('operation not permitted'), { code: 'EPERM' })
    const killSpy = vi.spyOn(process, 'kill').mockImplementation(() => {
      throw eperm
    })
    try {
      expect(await isLegacyDaemonAlive(root)).toBe(true)
    } finally {
      killSpy.mockRestore()
    }
  })
})
